import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { loopbackOrigins } from "../../src/server/security/local-only.js";
import type { InstancesResponse } from "../../src/shared/contracts/scans.js";
import { authedInject, authenticate } from "../helpers/session.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

describe("local-only request guard", () => {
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

  async function newServer(allowedOrigins?: readonly string[]): Promise<FastifyInstance> {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({
      context: createAppContext({ homeDir: home.homeDir }),
      security: { allowedOrigins: allowedOrigins ?? loopbackOrigins(4317) },
    });
    servers.push(app);
    return app;
  }

  it("accepts localhost hosts and the configured origins only", async () => {
    const app = await newServer();
    const auth = await authenticate(app);
    for (const host of ["127.0.0.1:4317", "localhost:5173", "127.0.0.1"]) {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/health",
        headers: { host },
      });
      expect(response.statusCode, host).toBe(200);
    }
    for (const origin of ["http://127.0.0.1:4317", "http://localhost:4317"]) {
      const withOrigin = await app.inject({
        method: "GET",
        url: "/api/v1/platforms",
        headers: { ...auth, host: "127.0.0.1:4317", origin },
      });
      expect(withOrigin.statusCode, origin).toBe(200);
    }
  });

  it("rejects non-local Host headers (DNS rebinding guard)", async () => {
    const app = await newServer();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { host: "evil.example.com" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden-host");
  });

  it("rejects other localhost ports: local origins are no longer implicitly trusted", async () => {
    const app = await newServer(loopbackOrigins(4317));
    const auth = await authenticate(app);
    const otherLocalPort = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { ...auth, host: "127.0.0.1:4317", origin: "http://127.0.0.1:5173" },
    });
    expect(otherLocalPort.statusCode).toBe(403);
    expect(otherLocalPort.json().error).toBe("forbidden-origin");
  });

  it("rejects cross-site Origins on reads and mutations", async () => {
    const app = await newServer();
    const auth = await authenticate(app);
    const read = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { ...auth, host: "127.0.0.1:4317", origin: "https://evil.example.com" },
    });
    expect(read.statusCode).toBe(403);
    expect(read.json().error).toBe("forbidden-origin");

    const mutation = await app.inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      headers: { ...auth, host: "127.0.0.1:4317", origin: "null" },
      payload: { id: "x", displayName: "x" },
    });
    expect(mutation.statusCode).toBe(403);
  });

  it("guards the origin before the session: foreign pages get no auth oracle", async () => {
    const app = await newServer();
    // No session at all — a foreign origin must still see forbidden-origin,
    // not unauthorized, so it cannot probe whether a session exists.
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:9999" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("forbidden-origin");
  });

  it("sends the security headers on successes, refusals and errors alike", async () => {
    const app = await newServer();
    const auth = await authenticate(app);
    const requests: Array<[number, InjectOptions]> = [
      [200, { method: "GET", url: "/api/v1/health" }],
      [200, { method: "GET", url: "/api/v1/platforms", headers: auth }],
      [401, { method: "GET", url: "/api/v1/platforms" }],
      [403, { method: "GET", url: "/api/v1/health", headers: { host: "evil.example.com" } }],
      [404, { method: "GET", url: "/no-such-page" }],
      [
        400,
        {
          method: "POST",
          url: "/api/v1/projects",
          headers: { ...auth, "content-type": "application/json" },
          payload: "{not json",
        },
      ],
    ];
    for (const [status, request] of requests) {
      const response = await app.inject(request);
      const label = `${status} ${String(request.url)}`;
      expect(response.statusCode, label).toBe(status);
      expect(response.headers, label).toMatchObject({
        "content-security-policy":
          "default-src 'self'; img-src 'self' data:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      });
    }
  });

  it("answers 404, not 403, when a scanned project was deleted from disk", async () => {
    const app = await newServer();
    const inject = await authedInject(app);
    // Outside home, so deleting it also removes the boundary authorizing it.
    const project = await makeTmpHome("agent-skill-hub-project-");
    homes.push(project);
    await addSkill(project.homeDir, ".claude/skills", "demo");
    await inject({ method: "POST", url: "/api/v1/projects", payload: { path: project.homeDir } });
    await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    const { instances } = (
      await inject({ method: "GET", url: "/api/v1/instances" })
    ).json() as InstancesResponse;
    const instance = instances.find((i) => i.lexicalPath.endsWith("demo"));
    const url = `/api/v1/instances/${instance?.id}/skill-md`;
    expect((await inject({ method: "GET", url })).statusCode).toBe(200);

    // A directory in place of the file is "gone" too, not a server error.
    const skillMd = path.join(project.homeDir, ".claude", "skills", "demo", "SKILL.md");
    await fs.rm(skillMd);
    await fs.mkdir(skillMd);
    expect((await inject({ method: "GET", url })).statusCode).toBe(404);

    await fs.rm(project.homeDir, { recursive: true });
    const gone = await inject({ method: "GET", url });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error).toBe("not-found");
  });
});
