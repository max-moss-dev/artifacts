// Minimal GitHub REST client and the artifact store that lives in the user's own repository.
//
// Layout of the user's repository (default name "my-artifacts", private):
//   artifacts/<slug>/artifact.json   metadata (title, description, kind, visibility, timestamps)
//   artifacts/<slug>/index.html      the artifact itself: a self-contained HTML page
//   artifacts/<slug>/data.json       optional JSON data the page reads as window.ARTIFACT_DATA
// Every change is a single commit, so GitHub history doubles as version history.

const API = "https://api.github.com";
const UA = "artifacts-mcp";

export class GitHubError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export class GitHub {
  constructor(private token: string) {}

  async request<T = any>(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<T> {
    const res = await fetch(API + path, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept,
        "user-agent": UA,
        "x-github-api-version": "2022-11-28",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = ((await res.json()) as any).message ?? msg;
      } catch {}
      throw new GitHubError(res.status, `GitHub ${method} ${path}: ${res.status} ${msg}`);
    }
    if (res.status === 204) return undefined as T;
    return (accept.includes("raw") ? await res.text() : await res.json()) as T;
  }

  user(): Promise<{ login: string; id: number; avatar_url: string; name: string | null }> {
    return this.request("GET", "/user");
  }
}

export interface ArtifactMeta {
  slug: string;
  title: string;
  description: string;
  kind: string;
  visibility: "private" | "public";
  created_at: string;
  updated_at: string;
}

export interface Artifact {
  meta: ArtifactMeta;
  html: string;
  data: unknown | null;
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function slugify(title: string): string {
  const s = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "artifact";
}

type FileChange = string | null; // null deletes the file

export class ArtifactStore {
  private gh: GitHub;
  private branch?: string;

  constructor(token: string, public owner: string, public repo: string) {
    this.gh = new GitHub(token);
  }

  private get base() {
    return `/repos/${this.owner}/${this.repo}`;
  }

  /** Make sure the storage repository exists (created private on first use) and learn its branch. */
  async ensureRepo(): Promise<string> {
    if (this.branch) return this.branch;
    try {
      const r = await this.gh.request<{ default_branch: string; size: number }>("GET", this.base);
      this.branch = r.default_branch;
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      const r = await this.gh.request<{ default_branch: string }>("POST", "/user/repos", {
        name: this.repo,
        private: true,
        auto_init: true,
        description: "My artifacts: dashboards, mini apps and pages, managed over MCP",
      });
      this.branch = r.default_branch;
    }
    return this.branch!;
  }

  private async readFile(path: string): Promise<string | null> {
    try {
      const branch = await this.ensureRepo();
      return await this.gh.request<string>(
        "GET",
        `${this.base}/contents/${path}?ref=${encodeURIComponent(branch)}`,
        undefined,
        "application/vnd.github.raw+json",
      );
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  /** Write several files in one commit. Retries once if the branch moved underneath us. */
  private async commit(files: Record<string, FileChange>, message: string, attempt = 0): Promise<string> {
    const branch = await this.ensureRepo();
    try {
      const ref = await this.gh.request<{ object: { sha: string } }>("GET", `${this.base}/git/ref/heads/${branch}`);
      const parent = ref.object.sha;
      const parentCommit = await this.gh.request<{ tree: { sha: string } }>("GET", `${this.base}/git/commits/${parent}`);
      const tree = await this.gh.request<{ sha: string }>("POST", `${this.base}/git/trees`, {
        base_tree: parentCommit.tree.sha,
        tree: Object.entries(files).map(([path, content]) =>
          content === null
            ? { path, mode: "100644", type: "blob", sha: null }
            : { path, mode: "100644", type: "blob", content },
        ),
      });
      const commit = await this.gh.request<{ sha: string }>("POST", `${this.base}/git/commits`, {
        message,
        tree: tree.sha,
        parents: [parent],
      });
      await this.gh.request("PATCH", `${this.base}/git/refs/heads/${branch}`, { sha: commit.sha });
      return commit.sha;
    } catch (e) {
      if (attempt === 0 && e instanceof GitHubError && (e.status === 422 || e.status === 409)) {
        return this.commit(files, message, 1);
      }
      throw e;
    }
  }

  async getMeta(slug: string): Promise<ArtifactMeta | null> {
    const raw = await this.readFile(`artifacts/${slug}/artifact.json`);
    if (raw === null) return null;
    try {
      return { ...JSON.parse(raw), slug } as ArtifactMeta;
    } catch {
      return null;
    }
  }

  async get(slug: string): Promise<Artifact | null> {
    const [meta, html, data] = await Promise.all([
      this.getMeta(slug),
      this.readFile(`artifacts/${slug}/index.html`),
      this.readFile(`artifacts/${slug}/data.json`),
    ]);
    if (!meta) return null;
    let parsed: unknown = null;
    if (data !== null) {
      try {
        parsed = JSON.parse(data);
      } catch {
        parsed = null;
      }
    }
    return { meta, html: html ?? "", data: parsed };
  }

  async list(): Promise<ArtifactMeta[]> {
    await this.ensureRepo();
    let entries: { name: string; type: string }[];
    try {
      entries = await this.gh.request("GET", `${this.base}/contents/artifacts?ref=${encodeURIComponent(this.branch!)}`);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return [];
      throw e;
    }
    const dirs = entries.filter((e) => e.type === "dir" && SLUG_RE.test(e.name)).slice(0, 200);
    const metas = await Promise.all(dirs.map((d) => this.getMeta(d.name)));
    return metas
      .filter((m): m is ArtifactMeta => m !== null)
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  }

  private async uniqueSlug(wanted: string): Promise<string> {
    let slug = wanted;
    for (let i = 2; await this.getMeta(slug); i++) slug = `${wanted}-${i}`;
    return slug;
  }

  async create(input: {
    title: string;
    html: string;
    description?: string;
    kind?: string;
    data?: unknown;
    slug?: string;
    visibility?: "private" | "public";
  }): Promise<ArtifactMeta> {
    const wanted = input.slug ?? slugify(input.title);
    if (!SLUG_RE.test(wanted)) throw new Error(`Invalid slug "${wanted}": use lowercase letters, digits and dashes.`);
    const slug = await this.uniqueSlug(wanted);
    const now = new Date().toISOString();
    const meta: ArtifactMeta = {
      slug,
      title: input.title,
      description: input.description ?? "",
      kind: input.kind ?? "page",
      visibility: input.visibility ?? "private",
      created_at: now,
      updated_at: now,
    };
    const files: Record<string, FileChange> = {
      [`artifacts/${slug}/artifact.json`]: metaJson(meta),
      [`artifacts/${slug}/index.html`]: input.html,
    };
    if (input.data !== undefined) files[`artifacts/${slug}/data.json`] = JSON.stringify(input.data, null, 2) + "\n";
    await this.commit(files, `Create artifact: ${input.title}`);
    return meta;
  }

  async update(
    slug: string,
    patch: {
      title?: string;
      description?: string;
      kind?: string;
      visibility?: "private" | "public";
      html?: string;
      edits?: { find: string; replace: string }[];
      data?: unknown;
    },
    message?: string,
  ): Promise<ArtifactMeta> {
    const current = await this.get(slug);
    if (!current) throw new Error(`Artifact "${slug}" not found.`);
    const files: Record<string, FileChange> = {};

    let html = patch.html ?? current.html;
    for (const { find, replace } of patch.edits ?? []) {
      const count = html.split(find).length - 1;
      if (count !== 1) {
        throw new Error(`Edit failed: the text to find occurs ${count} times in index.html (it must occur exactly once): ${find.slice(0, 80)}`);
      }
      html = html.replace(find, () => replace);
    }
    if (html !== current.html) files[`artifacts/${slug}/index.html`] = html;
    if (patch.data !== undefined) files[`artifacts/${slug}/data.json`] = JSON.stringify(patch.data, null, 2) + "\n";

    const meta: ArtifactMeta = {
      ...current.meta,
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.description !== undefined && { description: patch.description }),
      ...(patch.kind !== undefined && { kind: patch.kind }),
      ...(patch.visibility !== undefined && { visibility: patch.visibility }),
      updated_at: new Date().toISOString(),
    };
    files[`artifacts/${slug}/artifact.json`] = metaJson(meta);
    await this.commit(files, message ?? `Update artifact: ${meta.title}`);
    return meta;
  }

  /** Append records to an array inside data.json (the root, or the array at `key`). */
  async appendData(slug: string, records: unknown[], key?: string): Promise<{ meta: ArtifactMeta; length: number }> {
    const current = await this.get(slug);
    if (!current) throw new Error(`Artifact "${slug}" not found.`);
    let data: any = current.data ?? (key ? {} : []);
    let target: unknown[];
    if (key) {
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new Error(`data.json is not a JSON object, so it has no key "${key}".`);
      }
      data[key] ??= [];
      if (!Array.isArray(data[key])) throw new Error(`data.json key "${key}" is not an array.`);
      target = data[key];
    } else {
      if (!Array.isArray(data)) throw new Error(`data.json is not an array; pass "key" to name the array to append to.`);
      target = data;
    }
    target.push(...records);
    const meta = await this.update(slug, { data }, `Add ${records.length} record(s) to ${current.meta.title}`);
    return { meta, length: target.length };
  }

  async remove(slug: string): Promise<void> {
    const entries = await this.gh
      .request<{ path: string; type: string }[]>("GET", `${this.base}/contents/artifacts/${slug}?ref=${encodeURIComponent(await this.ensureRepo())}`)
      .catch((e) => {
        if (e instanceof GitHubError && e.status === 404) throw new Error(`Artifact "${slug}" not found.`);
        throw e;
      });
    const files: Record<string, FileChange> = {};
    for (const e of entries) if (e.type === "file") files[e.path] = null;
    await this.commit(files, `Delete artifact: ${slug}`);
  }

  repoUrl(): string {
    return `https://github.com/${this.owner}/${this.repo}`;
  }
}

function metaJson(meta: ArtifactMeta): string {
  const { slug: _slug, ...rest } = meta;
  return JSON.stringify(rest, null, 2) + "\n";
}
