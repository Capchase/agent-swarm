/**
 * Shared fetch path for CLI requests to the swarm API.
 *
 * When the swarm API sits behind Cloudflare Access, a laptop CLI command must
 * prove the user's identity to Access before the request reaches the API. Set
 * AGENT_SWARM_CF_ACCESS_TOKEN to a personal Access token (the output of
 * `cloudflared access token -app=<api url>`) and every swarm API request sends
 * it in the `cf-access-token` header.
 *
 * Rules:
 *   - Variable not set or empty: the request init is returned unchanged.
 *   - The header goes only to the configured API origin (scheme + host + port).
 *   - A request that carries the header uses `redirect: "manual"`, so the
 *     token never follows a 3xx response to another host.
 */

type EnvLike = Record<string, string | undefined>;

export const CF_ACCESS_TOKEN_ENV = "AGENT_SWARM_CF_ACCESS_TOKEN";
export const CF_ACCESS_TOKEN_HEADER = "cf-access-token";

export function getCfAccessToken(env: EnvLike = process.env): string {
  return env[CF_ACCESS_TOKEN_ENV]?.trim() ?? "";
}

function originOf(url: string | URL): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Return the request init for a swarm API request. Adds the Cloudflare Access
 * header only when the token is set and `url` has the same origin as `apiUrl`.
 */
export function withCfAccessToken(
  apiUrl: string,
  url: string | URL,
  init: RequestInit = {},
  env: EnvLike = process.env,
): RequestInit {
  const token = getCfAccessToken(env);
  if (!token) return init;
  const apiOrigin = originOf(apiUrl);
  if (!apiOrigin || originOf(url) !== apiOrigin) return init;
  const headers = new Headers(init.headers);
  headers.set(CF_ACCESS_TOKEN_HEADER, token);
  return { ...init, headers, redirect: "manual" };
}

/** `fetch` for a swarm API request, with the optional Cloudflare Access header. */
export function swarmApiFetch(
  apiUrl: string,
  url: string | URL,
  init: RequestInit = {},
  env: EnvLike = process.env,
): Promise<Response> {
  return fetch(url, withCfAccessToken(apiUrl, url, init, env));
}
