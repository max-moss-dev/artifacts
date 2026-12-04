// Tiny HTML helpers for the site's own pages (artifacts themselves are user HTML, served sandboxed).

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const CSS = `
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--accent:#c2410c;--accent-fg:#fff;--code:#f5f5f4}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#f5f5f4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--accent:#fb923c;--accent-fg:#1c1917;--code:#292524}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:inherit}
header.top{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--line)}
header.top .brand{font-weight:700;text-decoration:none;letter-spacing:-.01em}
header.top .sp{flex:1}
header.top img{width:26px;height:26px;border-radius:50%}
main{max-width:920px;margin:0 auto;padding:28px 16px 60px}
h1{font-size:28px;letter-spacing:-.02em;margin:0 0 8px}
h2{font-size:18px;margin:32px 0 12px}
p.lead{color:var(--muted);font-size:17px;margin:0 0 24px}
.btn{display:inline-flex;align-items:center;gap:8px;padding:9px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
.btn.small{padding:4px 10px;font-size:13px;font-weight:500}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;text-decoration:none;display:block}
.card:hover{border-color:var(--accent)}
.card .t{font-weight:650}
.card .d{color:var(--muted);font-size:14px;margin-top:4px}
.meta{color:var(--muted);font-size:12px;margin-top:10px;display:flex;gap:8px;flex-wrap:wrap}
.pill{border:1px solid var(--line);border-radius:999px;padding:0 8px}
code,.code{background:var(--code);border-radius:6px;padding:2px 6px;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.box{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px}
.steps li{margin:6px 0}
.empty{color:var(--muted);padding:28px;text-align:center;border:1px dashed var(--line);border-radius:12px}
.viewer{position:fixed;inset:0;display:flex;flex-direction:column}
.viewer header.top{padding:10px 16px}
.viewer iframe{flex:1;border:0;width:100%;background:#fff}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.warn{color:var(--accent);font-weight:600}
`;

export function page(title: string, body: string, opts: { user?: { login: string; avatar?: string } | null; bare?: boolean } = {}): Response {
  const header = opts.bare
    ? ""
    : `<header class="top"><a class="brand" href="/">◆ Artifacts</a><span class="sp"></span>${
        opts.user
          ? `<span>${esc(opts.user.login)}</span><a class="btn small" href="/logout">Log out</a>`
          : `<a class="btn small primary" href="/login">Sign in with GitHub</a>`
      }</header>`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body>${header}${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" } },
  );
}

export function timeAgo(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toISOString().slice(0, 10);
}
