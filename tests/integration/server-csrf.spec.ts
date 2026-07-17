import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { authenticate, type AuthedHeaders } from "../helpers/session.js";
import { installFixture } from "../helpers/skill-fixtures.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const customBody = {
  id: "csrf-agent",
  displayName: "CSRF Agent",
  globalRootCandidates: [
    { path: "$HOME/.csrf-agent/skills", os: ["darwin", "linux", "win32"], priority: 100 },
  ],
  projectRootPatterns: [".csrf-agent/skills"],
};

describe("CSRF mutation guard", () => {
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

  async function newServer(): Promise<{
    app: FastifyInstance;
    homeDir: string;
    auth: AuthedHeaders;
  }> {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({ context: createAppContext({ homeDir: home.homeDir }) });
    servers.push(app);
    return { app, homeDir: home.homeDir, auth: await authenticate(app) };
  }

  it("rejects every state-changing endpoint without the CSRF header", async () => {
    const { app, auth } = await newServer();
    const attempts: Array<{ method: "POST" | "PATCH" | "DELETE"; url: string; payload?: object }> =
      [
        { method: "POST", url: "/api/v1/scans", payload: {} },
        { method: "POST", url: "/api/v1/custom-platforms", payload: customBody },
        { method: "PATCH", url: "/api/v1/custom-platforms/whatever", payload: {} },
        { method: "DELETE", url: "/api/v1/custom-platforms/whatever", payload: {} },
        { method: "POST", url: "/api/v1/projects", payload: { path: "/tmp" } },
        { method: "DELETE", url: "/api/v1/projects/someid", payload: {} },
        { method: "POST", url: "/api/v1/prompts/preview", payload: {} },
      ];
    for (const attempt of attempts) {
      const response = await app.inject({
        method: attempt.method,
        url: attempt.url,
        headers: { cookie: auth.cookie },
        payload: attempt.payload ?? {},
      });
      expect(response.statusCode, `${attempt.method} ${attempt.url}`).toBe(403);
      expect(response.json().error, attempt.url).toBe("invalid-csrf");
    }
  });

  it("rejects wrong or foreign CSRF tokens", async () => {
    const { app, auth } = await newServer();
    // A token from a *different* server's session is exactly as useless as a
    // random string.
    const { auth: foreignAuth } = await newServer();
    for (const token of ["wrong-token", foreignAuth["x-agent-skill-hub-csrf"]]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/scans",
        headers: { cookie: auth.cookie, "x-agent-skill-hub-csrf": token },
        payload: {},
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("invalid-csrf");
    }
  });

  it("rejects form content types even with a valid CSRF token", async () => {
    const { app, auth } = await newServer();
    const form = await app.inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: {
        ...auth,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "a=1",
    });
    expect(form.statusCode).toBe(415);
    expect(form.json().error).toBe("unsupported-media-type");

    const missing = await app.inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: { cookie: auth.cookie, "x-agent-skill-hub-csrf": auth["x-agent-skill-hub-csrf"] },
    });
    expect(missing.statusCode).toBe(415);
  });

  it("accepts application/json with a charset parameter", async () => {
    const { app, auth } = await newServer();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: { ...auth, "content-type": "application/json; charset=utf-8" },
      payload: JSON.stringify({}),
    });
    expect(response.statusCode).toBe(201);
  });

  it("lets fully-authenticated mutations through on every write path", async () => {
    const { app, homeDir, auth } = await newServer();
    await installFixture(homeDir, ".claude/skills", "valid-skill");
    const projectDir = await makeDir(homeDir, "work/proj");

    const scan = await app.inject({
      method: "POST",
      url: "/api/v1/scans",
      headers: auth,
      payload: {},
    });
    expect(scan.statusCode).toBe(201);

    const platform = await app.inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      headers: auth,
      payload: customBody,
    });
    expect(platform.statusCode).toBe(201);

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/v1/custom-platforms/csrf-agent",
      headers: auth,
      payload: { displayName: "Renamed" },
    });
    expect(patched.statusCode).toBe(200);

    const project = await app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: auth,
      payload: { path: projectDir },
    });
    expect(project.statusCode).toBe(201);
    const projectId = (project.json() as { project: { id: string } }).project.id;

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/projects/${projectId}`,
      headers: auth,
      payload: {},
    });
    expect(removed.statusCode).toBe(204);

    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/prompts/preview",
      headers: auth,
      payload: {
        action: "inspect",
        targetVariantId: "unknown",
        selectedInstanceIds: [],
        mode: "safe",
        agentFlavor: "generic",
      },
    });
    // Reaching schema validation (400/404) proves the guard let it through.
    expect([400, 404]).toContain(preview.statusCode);
  });

  it("never demands CSRF for reads", async () => {
    const { app, auth } = await newServer();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/platforms",
      headers: { cookie: auth.cookie },
    });
    expect(response.statusCode).toBe(200);
  });
});
