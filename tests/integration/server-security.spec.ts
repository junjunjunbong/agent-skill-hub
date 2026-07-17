import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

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

  async function newServer(): Promise<FastifyInstance> {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({ context: createAppContext({ homeDir: home.homeDir }) });
    servers.push(app);
    return app;
  }

  it("accepts localhost hosts and local origins", async () => {
    const app = await newServer();
    for (const host of ["127.0.0.1:4317", "localhost:5173", "127.0.0.1"]) {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/health",
        headers: { host },
      });
      expect(response.statusCode, host).toBe(200);
    }
    const withOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:5173" },
    });
    expect(withOrigin.statusCode).toBe(200);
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

  it("rejects cross-site Origins on reads and mutations", async () => {
    const app = await newServer();
    const read = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { host: "127.0.0.1:4317", origin: "https://evil.example.com" },
    });
    expect(read.statusCode).toBe(403);
    expect(read.json().error).toBe("forbidden-origin");

    const mutation = await app.inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      headers: { host: "127.0.0.1:4317", origin: "null" },
      payload: { id: "x", displayName: "x" },
    });
    expect(mutation.statusCode).toBe(403);
  });
});
