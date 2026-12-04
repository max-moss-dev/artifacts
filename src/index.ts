import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { baseUrl, type Env } from "./env";
import { mcpApiHandler } from "./mcp";
import { webHandler } from "./web";

// One Worker is both the OAuth authorization server for MCP clients (Claude, Codex, …)
// and the MCP resource at /mcp. Sign-in itself is delegated to GitHub.
let provider: OAuthProvider<Env> | undefined;
let providerOrigin = "";

function getProvider(origin: string): OAuthProvider<Env> {
  if (!provider || providerOrigin !== origin) {
    providerOrigin = origin;
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler as any,
      defaultHandler: webHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: ["artifacts"],
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Artifacts" },
      accessTokenTTL: 60 * 60,
      clientIdMetadataDocumentEnabled: true,
    });
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return getProvider(baseUrl(env, request)).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
