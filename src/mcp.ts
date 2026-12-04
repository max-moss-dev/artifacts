import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { ArtifactStore, type ArtifactMeta } from "./github";
import { baseUrl, repoName, type Env, type McpProps } from "./env";

const INSTRUCTIONS = `Artifacts is the user's personal shelf of web artifacts: dashboards, mini apps, trackers, reports, pages.
Each artifact is ONE self-contained HTML document (inline CSS/JS; external scripts only from public CDNs) plus optional JSON data.
The page can read its data at runtime as window.ARTIFACT_DATA (and window.ARTIFACT_META), so prefer keeping changing numbers/records in data and rendering them with JS: then new info is added with append_data or update_artifact(data) without rewriting the HTML.
Everything is stored as commits in the user's own GitHub repository. Before changing an artifact, call get_artifact to see its current HTML and data.
After creating or changing an artifact, give the user its view URL.`;

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).describe("Artifact id (lowercase, digits, dashes), as returned by list_artifacts / create_artifact");

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(e: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
}

export function buildServer(store: ArtifactStore, site: string): McpServer {
  const server = new McpServer({ name: "artifacts", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  const view = (m: ArtifactMeta) => ({ ...m, url: `${site}/a/${store.owner}/${m.slug}` });
  const run = <A>(fn: (args: A) => Promise<unknown>) => async (args: A) => {
    try {
      return json(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };

  server.registerTool(
    "list_artifacts",
    {
      title: "List artifacts",
      description: "List the user's artifacts (newest first) with title, description, kind and view URL.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    run(async () => ({ repository: store.repoUrl(), artifacts: (await store.list()).map(view) })),
  );

  server.registerTool(
    "get_artifact",
    {
      title: "Read an artifact",
      description: "Read one artifact: its metadata, full HTML source and JSON data. Call this before updating it.",
      inputSchema: { slug },
      annotations: { readOnlyHint: true },
    },
    run(async ({ slug }: { slug: string }) => {
      const a = await store.get(slug);
      if (!a) throw new Error(`Artifact "${slug}" not found.`);
      return { ...view(a.meta), html: a.html, data: a.data };
    }),
  );

  server.registerTool(
    "create_artifact",
    {
      title: "Create an artifact",
      description:
        "Create a new artifact from a complete, self-contained HTML document. Optionally give it JSON data the page reads as window.ARTIFACT_DATA. Returns its view URL.",
      inputSchema: {
        title: z.string().min(1).max(120),
        html: z.string().min(1).describe("Complete HTML document (<!doctype html>…). Inline CSS and JS."),
        description: z.string().max(500).optional(),
        kind: z.string().max(40).optional().describe("Free-form type, e.g. dashboard, app, tracker, report, page"),
        data: z.any().optional().describe("Initial JSON data (object or array) exposed to the page as window.ARTIFACT_DATA"),
        slug: slug.optional().describe("Preferred id; derived from the title when omitted"),
        visibility: z.enum(["private", "public"]).optional().describe("public = anyone with the link can view. Default private."),
      },
    },
    run(async (args: any) => view(await store.create(args))),
  );

  server.registerTool(
    "update_artifact",
    {
      title: "Update an artifact",
      description:
        "Change an existing artifact. Pass `html` to replace the whole page, or `edits` (exact find/replace pairs, each `find` occurring once) for small changes. `data` replaces data.json. Metadata fields are optional. Each call is one commit in the user's GitHub repository.",
      inputSchema: {
        slug,
        html: z.string().optional(),
        edits: z.array(z.object({ find: z.string().min(1), replace: z.string() })).optional(),
        data: z.any().optional().describe("Replaces the whole data.json"),
        title: z.string().min(1).max(120).optional(),
        description: z.string().max(500).optional(),
        kind: z.string().max(40).optional(),
        visibility: z.enum(["private", "public"]).optional(),
        message: z.string().max(200).optional().describe("Commit message"),
      },
    },
    run(async ({ slug, message, ...patch }: any) => {
      if (patch.html !== undefined && patch.edits?.length) throw new Error("Pass either html or edits, not both.");
      return view(await store.update(slug, patch, message));
    }),
  );

  server.registerTool(
    "append_data",
    {
      title: "Add records to an artifact",
      description:
        "Add new information to an existing artifact without touching its HTML: appends records to the array in data.json (the root array, or the array under `key`). Use it to log entries, add rows to a tracker, new data points to a dashboard, etc.",
      inputSchema: {
        slug,
        records: z.array(z.any()).min(1).describe("Items to append"),
        key: z.string().optional().describe("Name of the array inside data.json when the data is an object, e.g. \"rows\""),
      },
    },
    run(async ({ slug, records, key }: { slug: string; records: unknown[]; key?: string }) => {
      const { meta, length } = await store.appendData(slug, records, key);
      return { ...view(meta), appended: records.length, total: length };
    }),
  );

  server.registerTool(
    "delete_artifact",
    {
      title: "Delete an artifact",
      description: "Delete an artifact (one commit; it can be restored from the repository's Git history).",
      inputSchema: { slug },
      annotations: { destructiveHint: true },
    },
    run(async ({ slug }: { slug: string }) => {
      await store.remove(slug);
      return { deleted: slug };
    }),
  );

  return server;
}

/** Stateless Streamable HTTP endpoint: a fresh server per request, authenticated by the OAuth provider. */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props: McpProps }): Promise<Response> {
    const { login, githubToken } = ctx.props;
    const store = new ArtifactStore(githubToken, login, repoName(env));
    const server = buildServer(store, baseUrl(env, request));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
