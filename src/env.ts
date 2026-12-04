import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  COOKIE_SECRET: string;
  PUBLIC_URL?: string;
  ARTIFACTS_REPO?: string;
}

/** What an MCP access token carries (encrypted by the OAuth provider, handed to the MCP handler). */
export interface McpProps {
  login: string;
  githubToken: string;
}

export function baseUrl(env: Env, request: Request): string {
  return (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/$/, "");
}

export function repoName(env: Env): string {
  return env.ARTIFACTS_REPO || "my-artifacts";
}
