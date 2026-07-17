import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  ChangesResponse,
  ScanHistoryResponse,
  SnapshotDiffResponse,
} from "../../src/shared/contracts/changes.js";
import type { ScanResponse } from "../../src/shared/contracts/scans.js";
import { authedInject, type Inject } from "../helpers/session.js";
import { installFixture, makeBrokenSymlink } from "../helpers/skill-fixtures.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";

describe("snapshot history + changes APIs", () => {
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

  async function setup(): Promise<{ app: FastifyInstance; homeDir: string; inject: Inject }> {
    const home = await makeTmpHome();
    homes.push(home);
    const app = await buildServer({ context: createAppContext({ homeDir: home.homeDir }) });
    servers.push(app);
    return { app, homeDir: home.homeDir, inject: await authedInject(app) };
  }

  async function scan(inject: Inject): Promise<string> {
    const response = await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    expect(response.statusCode).toBe(201);
    return (response.json() as ScanResponse).summary.scanId;
  }

  it("serves an empty history and no default comparison before two scans", async () => {
    const { inject } = await setup();
    const history = (await (
      await inject({ method: "GET", url: "/api/v1/scans" })
    ).json()) as ScanHistoryResponse;
    expect(history).toEqual({ currentScanId: null, scans: [] });

    const changes = (await (
      await inject({ method: "GET", url: "/api/v1/changes" })
    ).json()) as ChangesResponse;
    expect(changes.diff).toBeNull();
    expect((await inject({ method: "GET", url: "/api/v1/changes?from=only" })).statusCode).toBe(
      400,
    );
    expect(
      (
        await inject({
          method: "GET",
          url: "/api/v1/scans/20260717T000000000Z-aaaaaa/diff/20260717T000000000Z-bbbbbb",
        })
      ).statusCode,
    ).toBe(404);
  });

  it("lists history and reports modified plus high-confidence moved instances", async () => {
    const { homeDir, inject } = await setup();
    const modifyDir = await installFixture(homeDir, ".claude/skills", "valid-skill", "modify-me");
    const moveDir = await installFixture(homeDir, ".claude/skills", "valid-skill", "move-me");
    const firstId = await scan(inject);

    await fs.appendFile(path.join(modifyDir, "SKILL.md"), "\nModified body.\n", "utf8");
    await fs.rename(moveDir, path.join(path.dirname(moveDir), "moved-skill"));
    const secondId = await scan(inject);

    const history = (await (
      await inject({ method: "GET", url: "/api/v1/scans" })
    ).json()) as ScanHistoryResponse;
    expect(history.currentScanId).toBe(secondId);
    expect(history.scans.map((entry) => entry.scanId)).toEqual([secondId, firstId]);
    expect(history.scans.map((entry) => entry.isCurrent)).toEqual([true, false]);

    const explicit = await inject({
      method: "GET",
      url: `/api/v1/scans/${firstId}/diff/${secondId}`,
    });
    expect(explicit.statusCode).toBe(200);
    const diff = (explicit.json() as SnapshotDiffResponse).diff;
    expect(diff.base.scanId).toBe(firstId);
    expect(diff.target.scanId).toBe(secondId);
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0]?.after.path).toBe(modifyDir);
    expect(diff.modified[0]?.fields).toContain("skill-md");
    expect(diff.moved).toHaveLength(1);
    expect(diff.moved[0]).toEqual(
      expect.objectContaining({
        confidence: "high",
        contentModified: false,
        before: expect.objectContaining({ path: moveDir }),
        after: expect.objectContaining({ path: path.join(path.dirname(moveDir), "moved-skill") }),
      }),
    );
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);

    const latest = (await (
      await inject({ method: "GET", url: "/api/v1/changes" })
    ).json()) as ChangesResponse;
    expect(latest.diff?.base.scanId).toBe(firstId);
    expect(latest.diff?.target.scanId).toBe(secondId);

    const selected = (await (
      await inject({
        method: "GET",
        url: `/api/v1/changes?from=${firstId}&to=${secondId}`,
      })
    ).json()) as ChangesResponse;
    expect(selected.diff).toEqual(diff);
  });

  it.skipIf(!isPosix)(
    "shows a new broken link problem and later shows it as resolved",
    async () => {
      const { homeDir, inject } = await setup();
      const cleanId = await scan(inject);
      const brokenPath = await makeBrokenSymlink(homeDir, ".claude/skills", "broken-added");
      const brokenId = await scan(inject);

      const introduced = (
        (
          await inject({
            method: "GET",
            url: `/api/v1/scans/${cleanId}/diff/${brokenId}`,
          })
        ).json() as SnapshotDiffResponse
      ).diff;
      expect(introduced.linksAdded).toEqual([
        expect.objectContaining({ instance: expect.objectContaining({ path: brokenPath }) }),
      ]);
      expect(introduced.newProblems).toEqual([
        expect.objectContaining({
          ruleId: "H001",
          target: expect.objectContaining({ path: brokenPath }),
        }),
      ]);

      await fs.rm(brokenPath);
      const fixedId = await scan(inject);
      const resolved = (
        (
          await inject({
            method: "GET",
            url: `/api/v1/scans/${brokenId}/diff/${fixedId}`,
          })
        ).json() as SnapshotDiffResponse
      ).diff;
      expect(resolved.linksRemoved).toHaveLength(1);
      expect(resolved.resolvedProblems).toEqual([
        expect.objectContaining({
          ruleId: "H001",
          target: expect.objectContaining({ path: brokenPath }),
        }),
      ]);
    },
  );
});
