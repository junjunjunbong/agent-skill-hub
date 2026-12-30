import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  PlatformDetailResponse,
  PlatformsResponse,
} from "../../src/shared/contracts/platforms.js";
import { authedInject, type Inject } from "../helpers/session.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

describe("platform API", () => {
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
    homeDir?: string,
  ): Promise<{ app: FastifyInstance; homeDir: string; inject: Inject }> {
    let dir = homeDir;
    if (dir === undefined) {
      const home = await makeTmpHome();
      homes.push(home);
      dir = home.homeDir;
    }
    const app = await buildServer({ context: createAppContext({ homeDir: dir }) });
    servers.push(app);
    return { app, homeDir: dir, inject: await authedInject(app) };
  }

  const customBody = {
    id: "my-agent",
    displayName: "My Agent",
    globalRootCandidates: [
      { path: "$HOME/.my-agent/skills", os: ["darwin", "linux", "win32"], priority: 100 },
    ],
    projectRootPatterns: [".my-agent/skills"],
  };

  it("serves a health check", async () => {
    const { app } = await newServer();
    const response = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ok", name: "agent-skill-hub" });
  });

  it("lists all 60 builtin platforms; missing paths are statuses, not errors", async () => {
    const { inject } = await newServer();
    const response = await inject({ method: "GET", url: "/api/v1/platforms" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as PlatformsResponse;
    expect(body.platforms).toHaveLength(60);
    for (const platform of body.platforms) {
      expect(platform.globalRoots.length).toBeGreaterThan(0);
      for (const root of platform.globalRoots) {
        expect(root.status).toBe("missing");
      }
    }
    expect(body.scanRoots.length).toBeGreaterThan(0);
    expect(body.collisions).toEqual([]);
  });

  it("reports the same shared-root peers on the detail route as on the list route", async () => {
    const { homeDir, inject } = await newServer();
    await addSkill(homeDir, ".agents/skills", "demo");

    const list = (
      await inject({ method: "GET", url: "/api/v1/platforms" })
    ).json<PlatformsResponse>();
    const detail = (
      await inject({ method: "GET", url: "/api/v1/platforms/codex" })
    ).json<PlatformDetailResponse>();

    const fromList = list.platforms.find((p) => p.id === "codex");
    const sharedRoot = detail.platform.globalRoots.find(
      (root) => root.template === "$HOME/.agents/skills",
    );
    expect(sharedRoot?.sharedWithPlatformIds).toHaveLength(8);
    expect(sharedRoot?.sharedWithPlatformIds).toContain("grok");
    expect(detail.platform).toEqual(fromList);
    expect(detail.platform.evidenceLevel).toBe("directory-present");
  });

  it("reports a stored custom platform that a builtin now shadows", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const storeDir = path.join(home.homeDir, ".agent-skill-hub");
    await fs.mkdir(storeDir, { recursive: true });
    const storeFile = path.join(storeDir, "platforms.custom.json");
    const stored = JSON.stringify({
      schemaVersion: 1,
      platforms: [{ ...customBody, id: "grok", displayName: "My Grok", category: "custom" }],
    });
    await fs.writeFile(storeFile, stored, "utf8");

    const { inject } = await newServer(home.homeDir);
    const body = (
      await inject({ method: "GET", url: "/api/v1/platforms" })
    ).json<PlatformsResponse>();
    expect(body.collisions).toEqual([
      {
        id: "grok",
        customDisplayName: "My Grok",
        builtinDisplayName: "Grok Build",
        reason: "builtin-shadowed-custom",
      },
    ]);
    expect(body.platforms).toHaveLength(60);
    expect(body.platforms.find((p) => p.id === "grok")?.builtin).toBe(true);
    // Reading the registry must leave the user's file untouched.
    expect(await fs.readFile(storeFile, "utf8")).toBe(stored);
  });

  it("returns platform details and 404 for unknown platforms", async () => {
    const { inject } = await newServer();
    const found = await inject({ method: "GET", url: "/api/v1/platforms/claude-code" });
    expect(found.statusCode).toBe(200);
    expect(found.json().platform.displayName).toBe("Claude Code");

    const missing = await inject({ method: "GET", url: "/api/v1/platforms/does-not-exist" });
    expect(missing.statusCode).toBe(404);
  });

  it("creates, persists, updates and deletes a custom platform across restarts", async () => {
    const { homeDir, inject } = await newServer();

    const created = await inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      payload: customBody,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().platform.category).toBe("custom");

    const afterCreate = (await (
      await inject({ method: "GET", url: "/api/v1/platforms" })
    ).json()) as PlatformsResponse;
    expect(afterCreate.platforms).toHaveLength(61);

    // The store file lives under <home>/.agent-skill-hub (plan §15).
    const storeFile = path.join(homeDir, ".agent-skill-hub", "platforms.custom.json");
    const stored = JSON.parse(await fs.readFile(storeFile, "utf8")) as { platforms: unknown[] };
    expect(stored.platforms).toHaveLength(1);

    // "Restart": a brand-new server over the same home sees the custom platform.
    const { inject: restartedInject } = await newServer(homeDir);
    const afterRestart = (await (
      await restartedInject({ method: "GET", url: "/api/v1/platforms" })
    ).json()) as PlatformsResponse;
    expect(afterRestart.platforms).toHaveLength(61);
    expect(afterRestart.platforms.some((p) => p.id === "my-agent")).toBe(true);

    const patched = await restartedInject({
      method: "PATCH",
      url: "/api/v1/custom-platforms/my-agent",
      payload: { displayName: "Renamed Agent" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().platform.displayName).toBe("Renamed Agent");

    const deleted = await restartedInject({
      method: "DELETE",
      url: "/api/v1/custom-platforms/my-agent",
      payload: {},
    });
    expect(deleted.statusCode).toBe(204);

    // And the deletion also survives a restart.
    const { inject: thirdInject } = await newServer(homeDir);
    const afterDelete = (await (
      await thirdInject({ method: "GET", url: "/api/v1/platforms" })
    ).json()) as PlatformsResponse;
    expect(afterDelete.platforms).toHaveLength(60);
  });

  it("rejects invalid bodies with 400 and validation details", async () => {
    const { inject } = await newServer();
    const response = await inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      payload: {
        id: "Bad Id!",
        displayName: "",
        globalRootCandidates: [{ path: "/etc/passwd", os: ["linux"], priority: 100 }],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid-body");
  });

  it("rejects duplicate and builtin-colliding ids with 409", async () => {
    const { inject } = await newServer();
    await inject({ method: "POST", url: "/api/v1/custom-platforms", payload: customBody });

    const duplicate = await inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      payload: customBody,
    });
    expect(duplicate.statusCode).toBe(409);

    const builtinCollision = await inject({
      method: "POST",
      url: "/api/v1/custom-platforms",
      payload: { ...customBody, id: "claude-code" },
    });
    expect(builtinCollision.statusCode).toBe(409);
  });

  it("refuses to modify or delete builtin platforms", async () => {
    const { inject } = await newServer();
    const patched = await inject({
      method: "PATCH",
      url: "/api/v1/custom-platforms/claude-code",
      payload: { displayName: "nope" },
    });
    expect(patched.statusCode).toBe(403);

    const deleted = await inject({
      method: "DELETE",
      url: "/api/v1/custom-platforms/claude-code",
      payload: {},
    });
    expect(deleted.statusCode).toBe(403);

    const list = (await (
      await inject({ method: "GET", url: "/api/v1/platforms" })
    ).json()) as PlatformsResponse;
    expect(list.platforms).toHaveLength(60);
  });
});
