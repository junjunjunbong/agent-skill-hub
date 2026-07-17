import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type { ApprovedRootsResponse } from "../../src/shared/contracts/approved-roots.js";
import type { InstancesResponse, ScanResponse } from "../../src/shared/contracts/scans.js";
import { authedInject, type Inject } from "../helpers/session.js";
import { installFixture } from "../helpers/skill-fixtures.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";

describe("approved roots API and filesystem boundary", () => {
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

  /** Directory outside the temp home (a tracked sibling in the tmpdir). */
  async function externalDir(homeDir: string, name: string): Promise<string> {
    const dir = path.join(path.dirname(homeDir), `${path.basename(homeDir)}-${name}`);
    await fs.mkdir(dir, { recursive: true });
    homes.push({ homeDir: dir, cleanup: async () => fs.rm(dir, { recursive: true, force: true }) });
    return dir;
  }

  async function scan(inject: Inject): Promise<ScanResponse> {
    const response = await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    expect(response.statusCode).toBe(201);
    return response.json() as ScanResponse;
  }

  async function instancesOf(inject: Inject): Promise<InstancesResponse> {
    return (await (
      await inject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
  }

  it("requires session and CSRF before any approved-roots access", async () => {
    const { app } = await newServer();
    const unauthedRead = await app.inject({ method: "GET", url: "/api/v1/approved-roots" });
    expect(unauthedRead.statusCode).toBe(401);
    const unauthedWrite = await app.inject({
      method: "POST",
      url: "/api/v1/approved-roots",
      payload: { path: "/tmp" },
    });
    expect(unauthedWrite.statusCode).toBe(401);
  });

  it("validates approval inputs: traversal, NUL, breadth, duplicates", async () => {
    const { inject, homeDir } = await newServer();
    const cases: Array<{ path: string; status: number; error: string }> = [
      { path: "relative/skills", status: 400, error: "not-absolute" },
      { path: "../../../etc", status: 400, error: "not-absolute" },
      { path: `${homeDir}/missing-dir`, status: 400, error: "path-not-found" },
      { path: "/", status: 400, error: "root-too-broad" },
      { path: homeDir, status: 400, error: "root-too-broad" },
      { path: path.dirname(homeDir), status: 400, error: "root-too-broad" },
      // Upward-traversing absolute input resolving to an ancestor of home.
      { path: path.join(homeDir, "sub", "..", ".."), status: 400, error: "root-too-broad" },
      { path: "/tmp/\0evil", status: 400, error: "invalid-path" },
    ];
    for (const testCase of cases) {
      const response = await inject({
        method: "POST",
        url: "/api/v1/approved-roots",
        payload: { path: testCase.path },
      });
      expect(response.statusCode, testCase.path).toBe(testCase.status);
      expect(response.json().error, testCase.path).toBe(testCase.error);
    }

    const external = await externalDir(homeDir, "dup");
    expect(
      (
        await inject({
          method: "POST",
          url: "/api/v1/approved-roots",
          payload: { path: external },
        })
      ).statusCode,
    ).toBe(201);
    const duplicate = await inject({
      method: "POST",
      url: "/api/v1/approved-roots",
      payload: { path: external },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error).toBe("duplicate");
  });

  it.skipIf(!isPosix)(
    "keeps external symlink targets unread until approved, then scans them",
    async () => {
      const { inject, homeDir } = await newServer();
      // A shared skills directory outside the home, reached by a symlink from
      // a platform root (plan §14.2's approval flow).
      const shared = await externalDir(homeDir, "shared");
      await installFixture(shared, ".", "valid-skill", "shared-skill");
      await fs.mkdir(path.join(homeDir, ".claude", "skills"), { recursive: true });
      await fs.symlink(
        path.join(shared, "shared-skill"),
        path.join(homeDir, ".claude", "skills", "shared-skill"),
      );

      // Before approval: the link is reported, its content is never read.
      await scan(inject);
      const before = await instancesOf(inject);
      const linkInstance = before.instances.find((i) => i.lexicalPath.endsWith("shared-skill"));
      expect(linkInstance).toBeDefined();
      expect(linkInstance?.issues.some((issue) => issue.code === "external-symlink-target")).toBe(
        true,
      );
      expect(linkInstance?.skillMdPath).toBeNull();

      // Approve the external directory, rescan: the symlinked skill is now
      // read through the platform root, and the approved root is scanned as
      // its own custom-scope root.
      const approved = await inject({
        method: "POST",
        url: "/api/v1/approved-roots",
        payload: { path: shared },
      });
      expect(approved.statusCode).toBe(201);
      const summary = await scan(inject);
      const customRoot = summary.summary.roots.find((root) => root.scope === "custom");
      expect(customRoot?.path).toBe(shared);
      expect(customRoot?.scanned).toBe(true);

      const after = await instancesOf(inject);
      const viaLink = after.instances.find(
        (i) => i.lexicalPath === path.join(homeDir, ".claude", "skills", "shared-skill"),
      );
      expect(viaLink?.skillMdPath).not.toBeNull();
      expect(viaLink?.issues.some((issue) => issue.code === "external-symlink-target")).toBe(false);
      const direct = after.instances.find(
        (i) => i.lexicalPath === path.join(shared, "shared-skill"),
      );
      expect(direct?.scope).toBe("custom");

      // Content is served for both; the direct instance has no platform
      // observations (no platform reads the approved root natively).
      const skillMd = await inject({
        method: "GET",
        url: `/api/v1/instances/${direct?.id}/skill-md`,
      });
      expect(skillMd.statusCode).toBe(200);
      expect(after.observations.filter((obs) => obs.instanceId === direct?.id)).toHaveLength(0);
    },
  );

  it.skipIf(!isPosix)("removing an approved root blocks reads immediately", async () => {
    const { inject, homeDir } = await newServer();
    const shared = await externalDir(homeDir, "revoked");
    await installFixture(shared, ".", "valid-skill", "revoked-skill");
    const approved = await inject({
      method: "POST",
      url: "/api/v1/approved-roots",
      payload: { path: shared },
    });
    const rootId = (approved.json() as { root: { id: string } }).root.id;
    await scan(inject);
    const instance = (await instancesOf(inject)).instances.find((i) =>
      i.lexicalPath.endsWith("revoked-skill"),
    );
    expect(
      (await inject({ method: "GET", url: `/api/v1/instances/${instance?.id}/skill-md` }))
        .statusCode,
    ).toBe(200);

    const removed = await inject({
      method: "DELETE",
      url: `/api/v1/approved-roots/${rootId}`,
      payload: {},
    });
    expect(removed.statusCode).toBe(204);

    // Fail closed before any rescan: the snapshot still lists the instance,
    // but content reads are refused right away.
    const blocked = await inject({
      method: "GET",
      url: `/api/v1/instances/${instance?.id}/skill-md`,
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error).toBe("outside-approved-roots");

    // And the next scan drops the root's instances.
    await scan(inject);
    const after = await instancesOf(inject);
    expect(after.instances.some((i) => i.lexicalPath.endsWith("revoked-skill"))).toBe(false);
  });

  it.skipIf(!isPosix)("refuses symlink-swapped content under an approved root", async () => {
    const { inject, homeDir } = await newServer();
    const shared = await externalDir(homeDir, "swap");
    const skillDir = await installFixture(shared, ".", "valid-skill", "swap-skill");
    await inject({ method: "POST", url: "/api/v1/approved-roots", payload: { path: shared } });
    await scan(inject);
    const instance = (await instancesOf(inject)).instances.find((i) =>
      i.lexicalPath.endsWith("swap-skill"),
    );

    // TOCTOU: swap the scanned SKILL.md for a link escaping every boundary.
    const skillMdPath = path.join(skillDir, "SKILL.md");
    await fs.rm(skillMdPath);
    await fs.symlink("/etc/hosts", skillMdPath);
    const response = await inject({
      method: "GET",
      url: `/api/v1/instances/${instance?.id}/skill-md`,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("outside-approved-roots");
  });

  it("persists approvals across restarts and keeps ids stable", async () => {
    const { inject, homeDir } = await newServer();
    const shared = await externalDir(homeDir, "persist");
    const created = await inject({
      method: "POST",
      url: "/api/v1/approved-roots",
      payload: { path: shared },
    });
    const rootId = (created.json() as { root: { id: string } }).root.id;

    const { inject: restartedInject } = await newServer(homeDir);
    const listed = (await (
      await restartedInject({ method: "GET", url: "/api/v1/approved-roots" })
    ).json()) as ApprovedRootsResponse;
    expect(listed.roots.map((root) => root.id)).toEqual([rootId]);
  });

  it("rejects encoded traversal in id-based content lookups", async () => {
    const { inject } = await newServer();
    await scan(inject);
    for (const evil of [
      "..%2F..%2F..%2Fetc%2Fpasswd",
      "..%5C..%5Cwindows%5Csystem32",
      "%2e%2e%2f%2e%2e",
    ]) {
      const response = await inject({
        method: "GET",
        url: `/api/v1/instances/${evil}/skill-md`,
      });
      expect(response.statusCode, evil).toBe(404);
      expect(response.json().error, evil).toBe("not-found");
    }
  });

  it.skipIf(isPosix)("follows the same approval flow with Windows junctions", async () => {
    const { inject, homeDir } = await newServer();
    const shared = await externalDir(homeDir, "junction");
    await installFixture(shared, ".", "valid-skill", "junction-skill");
    await fs.mkdir(path.join(homeDir, ".claude", "skills"), { recursive: true });
    // Junctions need no special privilege on Windows.
    await fs.symlink(
      path.join(shared, "junction-skill"),
      path.join(homeDir, ".claude", "skills", "junction-skill"),
      "junction",
    );

    await scan(inject);
    const before = await instancesOf(inject);
    const link = before.instances.find((i) => i.lexicalPath.endsWith("junction-skill"));
    expect(link?.issues.some((issue) => issue.code === "external-symlink-target")).toBe(true);

    await inject({ method: "POST", url: "/api/v1/approved-roots", payload: { path: shared } });
    await scan(inject);
    const after = await instancesOf(inject);
    const viaLink = after.instances.find(
      (i) => i.lexicalPath === path.join(homeDir, ".claude", "skills", "junction-skill"),
    );
    expect(viaLink?.skillMdPath).not.toBeNull();
  });
});
