// End-to-end test of the MCP tools against an in-memory fake of the GitHub REST API.
// Run: npm test  (bundles with esbuild, then runs with node:test)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ArtifactStore } from "../src/github";
import { buildServer } from "../src/mcp";

// ---- fake GitHub: commits are full snapshots {path: content} ----
function fakeGitHub() {
  const repos = new Map<string, { branch: string; head: string }>();
  const commits = new Map<string, Record<string, string>>(); // commit sha -> files
  const trees = new Map<string, Record<string, string>>(); // tree sha -> files
  const commitTree = new Map<string, string>();
  let n = 0;
  const sha = () => `sha${++n}`;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const raw = String((init?.headers as any)?.accept ?? "").includes("raw");
    let m: RegExpMatchArray | null;
    const p = url.pathname;
    if (method === "POST" && p === "/user/repos") {
      const t = sha(); trees.set(t, { "README.md": "# hi" });
      const c = sha(); commits.set(c, trees.get(t)!); commitTree.set(c, t);
      repos.set(`alice/${body.name}`, { branch: "main", head: c });
      return json({ default_branch: "main" }, 201);
    }
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/))) {
      const repo = repos.get(m[1]);
      const rest = m[2] ?? "";
      if (!repo) return json({ message: "Not Found" }, 404);
      const files = commits.get(repo.head)!;
      if (rest === "") return json({ default_branch: repo.branch });
      if (rest.startsWith("/contents/")) {
        const path = decodeURIComponent(rest.slice("/contents/".length));
        if (path in files) return raw ? new Response(files[path]) : json({ type: "file", path });
        const kids = new Map<string, string>();
        for (const f of Object.keys(files)) if (f.startsWith(path + "/")) {
          const [name, ...more] = f.slice(path.length + 1).split("/");
          kids.set(name, more.length ? "dir" : "file");
        }
        if (!kids.size) return json({ message: "Not Found" }, 404);
        return json([...kids].map(([name, type]) => ({ name, type, path: `${path}/${name}` })));
      }
      if (rest === `/git/ref/heads/${repo.branch}`) return json({ object: { sha: repo.head } });
      if ((m = rest.match(/^\/git\/commits\/(.+)$/))) return json({ tree: { sha: commitTree.get(m[1]) } });
      if (rest === "/git/trees" && method === "POST") {
        const t = { ...trees.get(body.base_tree)! };
        for (const e of body.tree) e.sha === null ? delete t[e.path] : (t[e.path] = e.content);
        const s = sha(); trees.set(s, t); return json({ sha: s }, 201);
      }
      if (rest === "/git/commits" && method === "POST") {
        const s = sha(); commits.set(s, trees.get(body.tree)!); commitTree.set(s, body.tree); return json({ sha: s }, 201);
      }
      if (rest === `/git/refs/heads/${repo.branch}` && method === "PATCH") { repo.head = body.sha; return json({}); }
    }
    return json({ message: `fake: unhandled ${method} ${p}` }, 500);
  };
}

async function connect() {
  globalThis.fetch = fakeGitHub() as typeof fetch;
  const store = new ArtifactStore("tok", "alice", "my-artifacts");
  const server = buildServer(store, "https://artifacts.test");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  return { client, call };
}

test("tools are listed", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["append_data", "create_artifact", "delete_artifact", "get_artifact", "list_artifacts", "update_artifact"]);
});

test("create, list, read, edit, append, delete", async () => {
  const { call } = await connect();
  assert.deepEqual((await call("list_artifacts")).artifacts, []);

  const a = await call("create_artifact", {
    title: "Weekly Runs",
    kind: "dashboard",
    html: "<!doctype html><html><head><title>x</title></head><body><h1>Runs</h1></body></html>",
    data: { rows: [{ km: 5 }] },
  });
  assert.equal(a.slug, "weekly-runs");
  assert.equal(a.url, "https://artifacts.test/a/alice/weekly-runs");
  const dup = await call("create_artifact", { title: "Weekly Runs", html: "<p>2</p>" });
  assert.equal(dup.slug, "weekly-runs-2");

  const list = await call("list_artifacts");
  assert.equal(list.artifacts.length, 2);

  await call("update_artifact", { slug: "weekly-runs", edits: [{ find: "<h1>Runs</h1>", replace: "<h1>My runs</h1>" }], description: "km per run" });
  const r1 = await call("append_data", { slug: "weekly-runs", key: "rows", records: [{ km: 7 }, { km: 10 }] });
  assert.equal(r1.total, 3);

  const got = await call("get_artifact", { slug: "weekly-runs" });
  assert.match(got.html, /<h1>My runs<\/h1>/);
  assert.equal(got.description, "km per run");
  assert.deepEqual(got.data, { rows: [{ km: 5 }, { km: 7 }, { km: 10 }] });

  await assert.rejects(call("update_artifact", { slug: "weekly-runs", edits: [{ find: "nope", replace: "x" }] }), /occurs 0 times/);
  await assert.rejects(call("append_data", { slug: "weekly-runs", records: [1] }), /not an array/);

  await call("delete_artifact", { slug: "weekly-runs-2" });
  assert.deepEqual((await call("list_artifacts")).artifacts.map((x: any) => x.slug), ["weekly-runs"]);
  await assert.rejects(call("get_artifact", { slug: "weekly-runs-2" }), /not found/);
});

test("HTTP endpoint answers initialize and tools/call statelessly", async () => {
  globalThis.fetch = fakeGitHub() as typeof fetch;
  const { mcpApiHandler } = await import("../src/mcp");
  const env: any = { ARTIFACTS_REPO: "my-artifacts", PUBLIC_URL: "https://artifacts.test" };
  const ctx: any = { props: { login: "alice", githubToken: "tok" } };
  const post = (body: unknown) =>
    mcpApiHandler.fetch(
      new Request("https://artifacts.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(init.status, 200);
  assert.equal(((await init.json()) as any).result.serverInfo.name, "artifacts");
  const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_artifact", arguments: { title: "Hello", html: "<p>hi</p>" } } });
  const out = (await res.json()) as any;
  assert.equal(JSON.parse(out.result.content[0].text).url, "https://artifacts.test/a/alice/hello");
});
