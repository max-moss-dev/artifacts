import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { AuthorizationError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { ArtifactStore, GitHub, GitHubError, SLUG_RE, type Artifact } from "./github";
import { decrypt, encrypt, randomId, s256 } from "./crypto";
import { baseUrl, repoName, type Env } from "./env";
import { esc, page, timeAgo } from "./html";

// `repo` is needed to create and write the private storage repository in the user's account.
const GITHUB_SCOPE = "repo read:user";
const SESSION_TTL = 60 * 60 * 24 * 30;

type C = Context<{ Bindings: Env }>;
interface Session {
  login: string;
  avatar: string;
  token: string;
}

const app = new Hono<{ Bindings: Env }>();

// ---------- GitHub OAuth (shared by site login and MCP connector login) ----------

function githubAuthorizeUrl(c: C, flow: "web" | "mcp", state: string, challenge: string): string {
  const u = new URL("https://github.com/login/oauth/authorize");
  u.searchParams.set("client_id", c.env.GITHUB_CLIENT_ID);
  u.searchParams.set("redirect_uri", `${baseUrl(c.env, c.req.raw)}/callback/${flow}`);
  u.searchParams.set("scope", GITHUB_SCOPE);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("allow_signup", "true");
  return u.toString();
}

async function exchangeCode(c: C, flow: "web" | "mcp", code: string, verifier: string) {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "artifacts-mcp" },
    body: JSON.stringify({
      client_id: c.env.GITHUB_CLIENT_ID,
      client_secret: c.env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${baseUrl(c.env, c.req.raw)}/callback/${flow}`,
      code_verifier: verifier,
    }),
  });
  const body = (await res.json()) as { access_token?: string; error_description?: string };
  if (!body.access_token) throw new Error(body.error_description || "GitHub did not return an access token");
  const user = await new GitHub(body.access_token).user();
  // Remember the latest token per user so public artifacts can be served to anyone.
  await c.env.OAUTH_KV.put(`user:${user.login.toLowerCase()}`, await encrypt(c.env.COOKIE_SECRET, body.access_token));
  return { token: body.access_token, user };
}

async function currentSession(c: C): Promise<Session | null> {
  const sid = getCookie(c, "sid");
  if (!sid) return null;
  const box = await c.env.OAUTH_KV.get(`session:${sid}`);
  if (!box) return null;
  const raw = await decrypt(c.env.COOKIE_SECRET, box);
  return raw ? (JSON.parse(raw) as Session) : null;
}

function cookieOpts(c: C) {
  return { httpOnly: true, secure: new URL(c.req.url).protocol === "https:", sameSite: "Lax" as const, path: "/" };
}

// ---------- Site login ----------

app.get("/login", async (c) => {
  const state = randomId();
  const verifier = randomId(32);
  setCookie(c, "login_state", `${state}.${verifier}`, { ...cookieOpts(c), maxAge: 600 });
  return c.redirect(githubAuthorizeUrl(c, "web", state, await s256(verifier)));
});

app.get("/callback/web", async (c) => {
  const [state, verifier] = (getCookie(c, "login_state") || "").split(".");
  deleteCookie(c, "login_state", { path: "/" });
  const code = c.req.query("code");
  if (!state || state !== c.req.query("state") || !code) {
    return page("Sign-in failed", `<main><h1>Sign-in failed</h1><p class="lead">The sign-in link expired or was opened in another browser.</p><a class="btn primary" href="/login">Try again</a></main>`);
  }
  const { token, user } = await exchangeCode(c, "web", code, verifier);
  const sid = randomId(32);
  const session: Session = { login: user.login, avatar: user.avatar_url, token };
  await c.env.OAUTH_KV.put(`session:${sid}`, await encrypt(c.env.COOKIE_SECRET, JSON.stringify(session)), { expirationTtl: SESSION_TTL });
  setCookie(c, "sid", sid, { ...cookieOpts(c), maxAge: SESSION_TTL });
  return c.redirect("/");
});

app.get("/logout", async (c) => {
  const sid = getCookie(c, "sid");
  if (sid) await c.env.OAUTH_KV.delete(`session:${sid}`);
  deleteCookie(c, "sid", { path: "/" });
  return c.redirect("/");
});

// ---------- MCP connector authorization (OAuth 2.1 for Claude, Codex, etc.) ----------

app.get("/authorize", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  let authReq;
  try {
    authReq = await oauth.parseAuthRequest(c.req.raw);
  } catch (e) {
    if (e instanceof AuthorizationError) {
      if (e.redirectTo) return c.redirect(e.redirectTo, 302);
      return page("Authorization error", `<main><h1>Can't connect</h1><p class="lead">${esc(e.description)}</p></main>`);
    }
    throw e;
  }
  const info = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  const res = page(
    "Connect to Artifacts",
    `<main style="max-width:520px"><h1>Connect ${esc(info.clientName)}?</h1>
<p class="lead"><b>${esc(info.clientName)}</b>${info.clientDomain ? ` (${esc(info.clientDomain)})` : ""} wants to create, read and change the artifacts stored in your GitHub repository <code>${esc(repoName(c.env))}</code>.</p>
<div class="box"><p style="margin-top:0">After you continue, GitHub will ask you to sign in. Access is sent to <b>${esc(info.redirectHost)}</b>.</p>
${info.redirectIsLoopback ? `<p class="warn">This goes to an app on your own computer. Only continue if you started this connection.</p>` : ""}
<form method="post" action="/authorize" class="row"><input type="hidden" name="handle" value="${esc(consent.handle)}">
<button class="btn primary" name="action" value="approve">Continue with GitHub</button>
<button class="btn" name="action" value="deny">Cancel</button></form></div></main>`,
    { bare: true },
  );
  consent.headers.forEach((v, k) => res.headers.append(k, v));
  return res;
});

app.post("/authorize", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  const form = await c.req.formData();
  const handle = String(form.get("handle") || "");
  try {
    if (form.get("action") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      denied.headers.set("location", denied.redirectTo);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(c.req.raw, handle);
    const verifier = randomId(32);
    const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
    headers.set("location", githubAuthorizeUrl(c, "mcp", state, await s256(verifier)));
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      return page("Authorization error", `<main><h1>Can't connect</h1><p class="lead">${esc(e.description)}. Start the connection again from your AI app.</p></main>`, { bare: true });
    }
    throw e;
  }
});

app.get("/callback/mcp", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  let resumed;
  try {
    resumed = await oauth.finishUpstream<{ verifier: string }>(c.req.raw);
  } catch (e) {
    if (e instanceof AuthorizationError) {
      return page("Authorization error", `<main><h1>Can't connect</h1><p class="lead">${esc(e.description)}. Start the connection again from your AI app.</p></main>`, { bare: true });
    }
    throw e;
  }
  const { request: original, data, headers } = resumed;
  const code = c.req.query("code");
  if (c.req.query("error") || !code) {
    headers.set("location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const { token, user } = await exchangeCode(c, "mcp", code, data.verifier);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: String(user.id),
    metadata: { login: user.login },
    scope: original.scope,
    props: { login: user.login, githubToken: token },
  });
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
});

// ---------- Pages ----------

app.get("/", async (c) => {
  const s = await currentSession(c);
  const mcpUrl = `${baseUrl(c.env, c.req.raw)}/mcp`;
  const connect = `<h2>Connect your AI agent</h2><div class="box"><p style="margin-top:0">Add this as a remote MCP server (custom connector) in Claude, ChatGPT/Codex, Cursor, Manus or any MCP client:</p>
<p><code>${esc(mcpUrl)}</code></p>
<ol class="steps"><li><b>Claude:</b> Settings → Connectors → Add custom connector → paste the URL → Connect.</li>
<li><b>Codex CLI:</b> <code>codex mcp add artifacts --url ${esc(mcpUrl)}</code>, then <code>codex mcp login artifacts</code>.</li>
<li><b>Claude Code:</b> <code>claude mcp add --transport http artifacts ${esc(mcpUrl)}</code></li>
<li>Then just ask: <i>"Make me a dashboard of my weekly runs and save it to my artifacts."</i></li></ol></div>`;

  if (!s) {
    return page(
      "Artifacts",
      `<main><h1>Your AI-made artifacts, in your GitHub.</h1>
<p class="lead">Dashboards, mini apps, trackers and pages that any AI agent can create and keep up to date over MCP. Every artifact is a file in a private repository in your own GitHub account.</p>
<a class="btn primary" href="/login">Sign in with GitHub</a>${connect}</main>`,
    );
  }

  const store = new ArtifactStore(s.token, s.login, repoName(c.env));
  let list = "";
  try {
    const items = await store.list();
    list = items.length
      ? `<div class="grid">${items
          .map(
            (m) => `<a class="card" href="/a/${esc(s.login)}/${esc(m.slug)}"><div class="t">${esc(m.title)}</div>${m.description ? `<div class="d">${esc(m.description)}</div>` : ""}
<div class="meta"><span class="pill">${esc(m.kind)}</span>${m.visibility === "public" ? `<span class="pill">public</span>` : ""}<span>${esc(timeAgo(m.updated_at))}</span></div></a>`,
          )
          .join("")}</div>`
      : `<div class="empty">No artifacts yet. Connect an AI agent below and ask it to make one.</div>`;
  } catch (e) {
    list = `<div class="empty">Couldn't read your repository: ${esc(e instanceof Error ? e.message : e)}</div>`;
  }
  return page(
    "My artifacts",
    `<main><div class="row" style="justify-content:space-between"><h1>My artifacts</h1><a class="btn small" href="${esc(store.repoUrl())}" target="_blank" rel="noopener">Open repository ↗</a></div>${list}${connect}</main>`,
    { user: s },
  );
});

/** Load an artifact for a viewer: the owner via their session, anyone else only if it is public. */
async function loadForViewer(c: C, owner: string, slug: string): Promise<{ artifact: Artifact; isOwner: boolean; store: ArtifactStore } | null> {
  if (!SLUG_RE.test(slug) || !/^[A-Za-z0-9-]{1,39}$/.test(owner)) return null;
  const s = await currentSession(c);
  const isOwner = !!s && s.login.toLowerCase() === owner.toLowerCase();
  let token = isOwner ? s!.token : null;
  if (!token) {
    const box = await c.env.OAUTH_KV.get(`user:${owner.toLowerCase()}`);
    token = box ? await decrypt(c.env.COOKIE_SECRET, box) : null;
  }
  if (!token) return null;
  const store = new ArtifactStore(token, owner, repoName(c.env));
  try {
    const artifact = await store.get(slug);
    if (!artifact) return null;
    if (!isOwner && artifact.meta.visibility !== "public") return null;
    return { artifact, isOwner, store };
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 401 || e.status === 403 || e.status === 404)) return null;
    throw e;
  }
}

function notFound(c: C) {
  return page("Not found", `<main><h1>Artifact not found</h1><p class="lead">It doesn't exist, or it's private. If it's yours, sign in first.</p><a class="btn primary" href="/login">Sign in with GitHub</a></main>`);
}

app.get("/a/:owner/:slug", async (c) => {
  const { owner, slug } = c.req.param();
  const found = await loadForViewer(c, owner, slug);
  if (!found) return notFound(c);
  const { artifact, isOwner, store } = found;
  const m = artifact.meta;
  const actions = isOwner
    ? `<form method="post" action="/a/${esc(owner)}/${esc(slug)}/visibility" style="margin:0"><button class="btn small" name="v" value="${m.visibility === "public" ? "private" : "public"}">${m.visibility === "public" ? "Public · make private" : "Private · share publicly"}</button></form>
<a class="btn small" href="${esc(store.repoUrl())}/tree/HEAD/artifacts/${esc(slug)}" target="_blank" rel="noopener">Source ↗</a>`
    : "";
  return page(
    m.title,
    `<div class="viewer"><header class="top"><a class="brand" href="/">◆</a><b>${esc(m.title)}</b><span class="meta" style="margin:0">${esc(timeAgo(m.updated_at))}</span><span class="sp"></span>${actions}</header>
<iframe src="/raw/${esc(owner)}/${esc(slug)}" sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" title="${esc(m.title)}"></iframe></div>`,
    { bare: true },
  );
});

app.post("/a/:owner/:slug/visibility", async (c) => {
  const { owner, slug } = c.req.param();
  const s = await currentSession(c);
  if (!s || s.login.toLowerCase() !== owner.toLowerCase() || !SLUG_RE.test(slug)) return notFound(c);
  const v = (await c.req.formData()).get("v") === "public" ? "public" : "private";
  await new ArtifactStore(s.token, s.login, repoName(c.env)).update(slug, { visibility: v }, `Make ${slug} ${v}`);
  return c.redirect(`/a/${owner}/${slug}`);
});

/** The artifact's own HTML, served with a CSP sandbox so it runs in an opaque origin (no access to site cookies). */
app.get("/raw/:owner/:slug", async (c) => {
  const { owner, slug } = c.req.param();
  const found = await loadForViewer(c, owner, slug);
  if (!found) return c.text("Not found", 404);
  const { artifact } = found;
  const safe = (v: unknown) => JSON.stringify(v ?? null).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const inject = `<script>window.ARTIFACT_DATA=${safe(artifact.data)};window.ARTIFACT_META=${safe(artifact.meta)};</script>`;
  const html = /<head[^>]*>/i.test(artifact.html) ? artifact.html.replace(/<head[^>]*>/i, (h) => h + inject) : inject + artifact.html;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'self'",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

app.onError((e, c) => {
  console.error(e);
  return page("Error", `<main><h1>Something went wrong</h1><p class="lead">${esc(e.message)}</p><a class="btn" href="/">Home</a></main>`);
});

export const webHandler = app;
