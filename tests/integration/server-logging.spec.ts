import fs from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { authedInject } from "../helpers/session.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

function collectingStream(): { stream: NodeJS.WritableStream; output: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  return { stream, output: () => Buffer.concat(chunks).toString("utf8") };
}

describe("log masking and safe error serialization", () => {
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

  it("keeps secrets and raw home paths out of the request log", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    // A corrupted store makes the server log an object carrying a file path
    // under the temp home during startup.
    const configDir = path.join(home.homeDir, ".agent-skill-hub");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, "platforms.custom.json"), "{broken", "utf8");

    const { stream, output } = collectingStream();
    const app = await buildServer({
      context: createAppContext({ homeDir: home.homeDir }),
      logger: true,
      loggerStream: stream,
    });
    servers.push(app);

    const bootstrapToken = app.sessions.bootstrapToken;
    const inject = await authedInject(app);
    await inject({ method: "GET", url: "/api/v1/platforms" });
    await app.inject({
      method: "POST",
      url: "/api/v1/session/exchange",
      payload: { token: "wrong-token-sentinel" },
    });

    const logged = output();
    expect(logged.length).toBeGreaterThan(0);
    // The startup warning carried a home path: it must be masked to ~.
    expect(logged).toContain("platforms.custom.json");
    expect(logged).not.toContain(home.homeDir);
    // No secret material — bootstrap token, session cookie, CSRF header.
    expect(logged).not.toContain(bootstrapToken);
    for (const line of logged.split("\n")) {
      expect(line).not.toMatch(/agent_skill_hub_session=[A-Za-z0-9_-]/);
    }
  });

  it("responds to unexpected route errors with an opaque 500 and logs the masked cause", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const { stream, output } = collectingStream();
    const app = await buildServer({
      context: createAppContext({ homeDir: home.homeDir }),
      logger: true,
      loggerStream: stream,
    });
    servers.push(app);
    const secretPath = path.join(home.homeDir, "very", "private", "dir");
    app.get("/api/v1/boom", () => {
      throw new Error(`exploded while reading ${secretPath}`);
    });

    const inject = await authedInject(app);
    const response = await inject({ method: "GET", url: "/api/v1/boom" });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: "internal-error",
      message: "unexpected server error; details are in the server log",
    });
    // The cause is logged for the operator, with the home path masked.
    const logged = output();
    expect(logged).toContain("exploded while reading");
    expect(logged).not.toContain(home.homeDir);
    // And the response body itself never carried the path or a stack.
    expect(response.body).not.toContain("very");
    expect(response.body).not.toContain("at ");
  });

  it("keeps expected framework 4xx errors stable and path-free", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({ context: createAppContext({ homeDir: home.homeDir }) });
    servers.push(app);
    const inject = await authedInject(app);

    const emptyBody = await inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: { "content-type": "application/json" },
    });
    expect(emptyBody.statusCode).toBe(400);
    expect(emptyBody.json().error).toMatch(/^FST_ERR_/);

    const badJson = await inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: { "content-type": "application/json" },
      payload: "{oops",
    });
    expect(badJson.statusCode).toBe(400);
    expect(String(badJson.json().message)).not.toContain(home.homeDir);
  });
});
