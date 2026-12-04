# Artifacts

A home for AI-made artifacts — dashboards, mini apps, trackers, reports — that **any AI agent can create and keep up to date over MCP**, and that are **stored in your own GitHub account**.

1. Sign in with GitHub.
2. Add the site's MCP URL (`https://<your-domain>/mcp`) as a connector in Claude, ChatGPT/Codex, Cursor, Manus, Claude Code or any other MCP client. The client signs you in through GitHub (OAuth 2.1 with dynamic client registration, as MCP clients expect).
3. Ask the agent: *"Make me a dashboard of my weekly runs and save it to my artifacts"*, *"Add today's run: 7 km"*, *"Make the chart a bar chart"*.
4. Open the site to see your artifacts; share one publicly with a click.

## How it works

```
AI agent ──MCP (Streamable HTTP, OAuth)──▶  Cloudflare Worker  ──GitHub API──▶  github.com/<you>/my-artifacts
Browser  ──GitHub sign-in──────────────▶   (site + MCP + OAuth)                 artifacts/<slug>/index.html
                                                                                artifacts/<slug>/artifact.json
                                                                                artifacts/<slug>/data.json
```

- **Storage.** On first use a private repository `my-artifacts` is created in the user's account. Each artifact is a folder with a self-contained `index.html`, its metadata and optional JSON data. Every change is one commit, so Git history is the version history.
- **Data vs. page.** The page reads its data at runtime as `window.ARTIFACT_DATA` (and `window.ARTIFACT_META`). Agents can add information with `append_data` without rewriting the HTML.
- **Viewer.** `/a/<owner>/<slug>` shows the artifact in a sandboxed iframe (`/raw/...` is served with a CSP `sandbox`, so artifact code runs in an opaque origin and can't touch the site's cookies). Private artifacts are visible only to their owner; public ones to anyone with the link.

### MCP tools

| Tool | What it does |
| --- | --- |
| `list_artifacts` | List artifacts with titles and view URLs |
| `get_artifact` | Read an artifact's HTML, data and metadata |
| `create_artifact` | Create a new artifact from an HTML document (+ optional data) |
| `update_artifact` | Replace the HTML, apply exact find/replace edits, replace data, change title/description/visibility |
| `append_data` | Append records to the data array (root or under a key) |
| `delete_artifact` | Delete an artifact (recoverable from Git history) |

## Stack

Cloudflare Workers, [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) (OAuth 2.1 server for MCP clients, GitHub as the upstream sign-in), [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) (stateless Streamable HTTP), Hono, one KV namespace. No database: all content lives in GitHub.

```
src/index.ts   OAuth provider wiring: /mcp is the protected API, everything else is the site
src/mcp.ts     MCP server and tools
src/github.ts  GitHub client and artifact store (atomic multi-file commits via the Git Data API)
src/web.ts     Site pages, GitHub sign-in, MCP consent screen, viewer
test/          Tool tests against an in-memory fake of the GitHub API
```

## Setup

1. **GitHub OAuth App** — GitHub → Settings → Developer settings → OAuth Apps → New:
   - Homepage URL: `https://<your-domain>`
   - Authorization callback URL: `https://<your-domain>/callback` (the app uses `/callback/web` and `/callback/mcp` under it)
2. **KV namespace**: `npx wrangler kv namespace create OAUTH_KV` and put the id into `wrangler.jsonc`.
3. **Secrets**:
   ```sh
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_SECRET   # 32+ random characters
   ```
4. Set `PUBLIC_URL` in `wrangler.jsonc` to your origin, then `npm run deploy`.

Local development: copy `.dev.vars.example` to `.dev.vars`, create a second OAuth App with callback `http://localhost:8787/callback`, and run `npm run dev`.

```sh
npm install
npm test          # MCP tool tests
npm run typecheck
```

## Security notes

- GitHub tokens are stored encrypted (AES-GCM, key derived from `COOKIE_SECRET`): in web sessions, in MCP grants (encrypted by the OAuth provider), and per user so public artifacts can be served.
- The OAuth App asks for the `repo` scope because it must create and write a private repository. A GitHub App with per-repository permissions would be narrower; see *Next steps*.

## Next steps

- GitHub App instead of an OAuth App (access to just the artifacts repository).
- Multi-file artifacts (separate JS/CSS/assets) and an artifact gallery with thumbnails.
- Let artifacts write their own data back (forms, trackers) through a small runtime API.
- Version history and rollback in the viewer.
