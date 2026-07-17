import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { authenticate } from "../helpers/session.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

describe("session bootstrap and gate", () => {
  const homes: TmpHome[] = [];
  const servers: FastifyInstance[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newServer(
    security?: Parameters<typeof buildServer>[0]["security"],
  ): Promise<FastifyInstance> {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({
      context: createAppContext({ homeDir: home.homeDir }),
      ...(security === undefined ? {} : { security }),
    });
    servers.push(app);
    return app;
  }

  it("rejects every inventory/prompt/settings API without a session", async () => {
    const app = await newServer();
    for (const url of [
      "/api/v1/platforms",
      "/api/v1/skill-groups",
      "/api/v1/skill-variants",
      "/api/v1/instances",
      "/api/v1/projects",
      "/api/v1/scans",
      "/api/v1/problems",
      "/api/v1/changes",
      "/api/v1/prompt-templates",
      "/api/v1/prompts/history",
      "/api/v1/scans/current",
    ]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(401);
      expect(response.json().error, url).toBe("unauthorized");
    }
    const mutation = await app.inject({
      method: "POST",
      url: "/api/v1/scans",
      payload: {},
    });
    expect(mutation.statusCode).toBe(401);
  });

  it("keeps health and the session probe reachable without a session", async () => {
    const app = await newServer();
    const health = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(health.statusCode).toBe(200);
    const probe = await app.inject({ method: "GET", url: "/api/v1/session" });
    expect(probe.statusCode).toBe(401);
    expect(probe.json().error).toBe("unauthorized");
  });

  it("exchanges the bootstrap token once and authenticates the session cookie", async () => {
    const app = await newServer();
    const auth = await authenticate(app);

    // The cookie is HttpOnly, SameSite=Strict and unlocks the API.
    expect(auth.cookie).toMatch(/^agent_skill_hub_session=/);
    const platforms = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie: auth.cookie },
    });
    expect(platforms.statusCode).toBe(200);

    // Session status returns the CSRF token again after a refresh.
    const probe = await app.inject({
      method: "GET",
      url: "/api/v1/session",
      headers: { cookie: auth.cookie },
    });
    expect(probe.statusCode).toBe(200);
    expect(probe.json()).toEqual({
      authenticated: true,
      csrfToken: auth["x-agent-skill-hub-csrf"],
    });

    // Replaying the bootstrap token fails after the first exchange.
    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: app.sessions.bootstrapToken },
    });
    expect(replay.statusCode).toBe(403);
    expect(replay.json().error).toBe("invalid-bootstrap");
  });

  it("sets HttpOnly and SameSite=Strict on the session cookie", async () => {
    const app = await newServer();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: app.sessions.bootstrapToken },
    });
    const setCookie = String(response.headers["set-cookie"]);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
  });

  it("rejects wrong and expired bootstrap tokens", async () => {
    const app = await newServer();
    const wrong = await app.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: "not-the-token" },
    });
    expect(wrong.statusCode).toBe(403);

    const expiring = await newServer({ sessions: { bootstrapTtlMs: -1 } });
    const expired = await expiring.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: expiring.sessions.bootstrapToken },
    });
    expect(expired.statusCode).toBe(403);
    expect(expired.json().error).toBe("invalid-bootstrap");
  });

  it("rejects garbage session cookies and expired sessions", async () => {
    const app = await newServer({ sessions: { sessionTtlMs: -1 } });
    const garbage = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie: "agent_skill_hub_session=forged-session-id" },
    });
    expect(garbage.statusCode).toBe(401);

    // With a negative TTL the session created by the exchange is already
    // expired by the time it is used.
    const exchange = await app.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: app.sessions.bootstrapToken },
    });
    const cookie = String(exchange.headers["set-cookie"]).split(";", 1)[0] ?? "";
    const read = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie },
    });
    expect(read.statusCode).toBe(401);
  });

  it("enforces the exact-origin allowlist for browser requests", async () => {
    const app = await newServer({
      allowedOrigins: ["http://127.0.0.1:4317", "http://localhost:4317"],
    });
    const auth = await authenticate(app);

    const sameOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie: auth.cookie, origin: "http://127.0.0.1:4317" },
    });
    expect(sameOrigin.statusCode).toBe(200);

    // Another localhost port is another local process — no longer trusted.
    for (const origin of [
      "http://127.0.0.1:5500",
      "http://localhost:3000",
      "https://evil.example.com",
      "null",
    ]) {
      const read = await app.inject({
        method: "GET",
        url: "/api/v1/platforms",
        headers: { cookie: auth.cookie, origin },
      });
      expect(read.statusCode, `read from ${origin}`).toBe(403);
      expect(read.json().error, origin).toBe("forbidden-origin");

      const exchange = await app.inject({
        method: "POST",
        url: "/api/v1/session/exchange",
        headers: { origin },
        payload: { token: "irrelevant" },
      });
      expect(exchange.statusCode, `exchange from ${origin}`).toBe(403);
    }
  });

  it("still serves origin-less non-browser requests through the session gate", async () => {
    const app = await newServer();
    const auth = await authenticate(app);
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie: auth.cookie },
    });
    expect(response.statusCode).toBe(200);
  });
});
