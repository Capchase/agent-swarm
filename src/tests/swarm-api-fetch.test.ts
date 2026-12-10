import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  CF_ACCESS_TOKEN_ENV,
  CF_ACCESS_TOKEN_HEADER,
  swarmApiFetch,
  withCfAccessToken,
} from "../utils/swarm-api-fetch";

const API = "https://swarm.example.com";

function headerOf(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

describe("withCfAccessToken", () => {
  test("adds the header and manual redirect on an API-URL request when the variable is set", () => {
    const init = withCfAccessToken(
      API,
      `${API}/api/config`,
      { headers: { Authorization: "Bearer k" } },
      { [CF_ACCESS_TOKEN_ENV]: "jwt-1" },
    );
    expect(headerOf(init, CF_ACCESS_TOKEN_HEADER)).toBe("jwt-1");
    expect(headerOf(init, "Authorization")).toBe("Bearer k");
    expect(init.redirect).toBe("manual");
  });

  test("returns the init unchanged when the variable is not set or empty", () => {
    const original = { headers: { Authorization: "Bearer k" } };
    expect(withCfAccessToken(API, `${API}/api/config`, original, {})).toBe(original);
    expect(
      withCfAccessToken(API, `${API}/api/config`, original, { [CF_ACCESS_TOKEN_ENV]: "  " }),
    ).toBe(original);
  });

  test("sends no header to a different host, scheme or port", () => {
    const env = { [CF_ACCESS_TOKEN_ENV]: "jwt-1" };
    for (const url of [
      "https://other.example.com/api/config",
      "http://swarm.example.com/api/config",
      "https://swarm.example.com:8443/api/config",
      "not a url",
    ]) {
      const original = { headers: { Authorization: "Bearer k" } };
      const init = withCfAccessToken(API, url, original, env);
      expect(init).toBe(original);
      expect(headerOf(init, CF_ACCESS_TOKEN_HEADER)).toBeNull();
    }
  });

  test("matches the origin when the API URL has a path or trailing slash", () => {
    const init = withCfAccessToken(
      `${API}/`,
      `${API}/api/keys/available`,
      {},
      {
        [CF_ACCESS_TOKEN_ENV]: "jwt-1",
      },
    );
    expect(headerOf(init, CF_ACCESS_TOKEN_HEADER)).toBe("jwt-1");
  });
});

describe("swarmApiFetch against a local server", () => {
  const seen: { path: string; token: string | null }[] = [];
  let api: ReturnType<typeof Bun.serve>;
  let other: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    other = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push({
          path: `other${new URL(req.url).pathname}`,
          token: req.headers.get("cf-access-token"),
        });
        return Response.json({ ok: true });
      },
    });
    api = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push({ path, token: req.headers.get("cf-access-token") });
        if (path === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${other.port}/landing` },
          });
        }
        return Response.json({ ok: true });
      },
    });
  });

  afterEach(() => {
    seen.length = 0;
  });

  afterAll(() => {
    api.stop(true);
    other.stop(true);
  });

  test("the API server receives the header", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(
      apiUrl,
      `${apiUrl}/api/config`,
      {},
      {
        [CF_ACCESS_TOKEN_ENV]: "jwt-1",
      },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ path: "/api/config", token: "jwt-1" }]);
  });

  test("the API server receives no header when the variable is not set", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    await swarmApiFetch(apiUrl, `${apiUrl}/api/config`, {}, {});
    expect(seen).toEqual([{ path: "/api/config", token: null }]);
  });

  test("the header does not follow a redirect to another host", async () => {
    const apiUrl = `http://127.0.0.1:${api.port}`;
    const res = await swarmApiFetch(
      apiUrl,
      `${apiUrl}/redirect`,
      {},
      {
        [CF_ACCESS_TOKEN_ENV]: "jwt-1",
      },
    );
    expect(res.status).toBe(302);
    expect(seen).toEqual([{ path: "/redirect", token: "jwt-1" }]);
  });
});
