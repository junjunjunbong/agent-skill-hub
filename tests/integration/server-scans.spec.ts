import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  InstanceDetailResponse,
  InstanceSkillMdResponse,
  InstanceTreeResponse,
  InstancesResponse,
  ProjectsResponse,
  ScanResponse,
  SkillGroupsResponse,
  SkillVariantsResponse,
} from "../../src/shared/contracts/scans.js";
import type { ProblemsResponse } from "../../src/shared/contracts/problems.js";
import { authedInject, type Inject } from "../helpers/session.js";
import { installFixture } from "../helpers/skill-fixtures.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";

describe("scan + inventory + project APIs", () => {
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

  it("serves empty inventory and 404 current scan before the first run", async () => {
    const { inject } = await newServer();

    const current = await inject({ method: "GET", url: "/api/v1/scans/current" });
    expect(current.statusCode).toBe(404);
    expect(current.json().error).toBe("no-scan");

    const groups = (await (
      await inject({ method: "GET", url: "/api/v1/skill-groups" })
    ).json()) as SkillGroupsResponse;
    expect(groups.scanId).toBeNull();
    expect(groups.groups).toEqual([]);

    const problems = (await (
      await inject({ method: "GET", url: "/api/v1/problems" })
    ).json()) as ProblemsResponse;
    expect(problems.scanId).toBeNull();
    expect(problems.summary.total).toBe(0);
    expect(problems.problems).toEqual([]);
  });

  it("runs a scan and serves groups, variants, instances and details", async () => {
    const { homeDir, inject } = await newServer();
    await installFixture(homeDir, ".claude/skills", "valid-skill");
    await installFixture(homeDir, ".claude/skills", "invalid-frontmatter");
    await installFixture(homeDir, ".cursor/skills", "duplicate-copy/first/dup-skill");
    await installFixture(homeDir, ".claude/skills", "duplicate-copy/second/dup-skill");

    const scanned = await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    expect(scanned.statusCode).toBe(201);
    const { summary } = scanned.json() as ScanResponse;
    expect(summary.stats.instanceCount).toBe(4);
    expect(summary.stats.rootsScanned).toBeGreaterThanOrEqual(2);

    const current = await inject({ method: "GET", url: "/api/v1/scans/current" });
    expect(current.statusCode).toBe(200);
    expect((current.json() as ScanResponse).summary.scanId).toBe(summary.scanId);

    const byId = await inject({ method: "GET", url: `/api/v1/scans/${summary.scanId}` });
    expect(byId.statusCode).toBe(200);
    const unknownScan = await inject({
      method: "GET",
      url: "/api/v1/scans/20260101T000000000Z-abcdef",
    });
    expect(unknownScan.statusCode).toBe(404);

    const groups = (await (
      await inject({ method: "GET", url: "/api/v1/skill-groups" })
    ).json()) as SkillGroupsResponse;
    expect(groups.scanId).toBe(summary.scanId);
    expect(groups.groups.map((group) => group.normalizedName).sort()).toEqual([
      "dup-skill",
      "invalid-frontmatter",
      "valid-skill",
    ]);

    const variants = (await (
      await inject({ method: "GET", url: "/api/v1/skill-variants" })
    ).json()) as SkillVariantsResponse;
    expect(variants.variants).toHaveLength(3);
    const dupVariant = variants.variants.find((variant) => variant.name === "dup-skill");
    expect(dupVariant?.instanceIds).toHaveLength(2);

    const variantDetail = await inject({
      method: "GET",
      url: `/api/v1/skill-variants/${dupVariant?.id}`,
    });
    expect(variantDetail.statusCode).toBe(200);
    expect(variantDetail.json().instances).toHaveLength(2);
    expect((await inject({ method: "GET", url: "/api/v1/skill-variants/nope" })).statusCode).toBe(404);

    const instances = (await (
      await inject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
    expect(instances.instances).toHaveLength(4);

    const problems = (await (
      await inject({ method: "GET", url: "/api/v1/problems" })
    ).json()) as ProblemsResponse;
    expect(problems.scanId).toBe(summary.scanId);
    expect(problems.summary.total).toBe(3);
    expect(problems.problems.filter((problem) => problem.ruleId === "H005")).toHaveLength(2);
    expect(problems.problems).toContainEqual(
      expect.objectContaining({
        ruleId: "H003",
        code: "invalid-frontmatter",
        severity: "warning",
        target: expect.objectContaining({ kind: "instance" }),
      }),
    );

    const validInstance = instances.instances.find((instance) =>
      instance.lexicalPath.endsWith("valid-skill"),
    );
    const detail = await inject({
      method: "GET",
      url: `/api/v1/instances/${validInstance?.id}`,
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as InstanceDetailResponse;
    expect(detailBody.variant?.name).toBe("valid-skill");
    expect(detailBody.observations.map((obs) => obs.platformId)).toEqual(["claude-code"]);

    const skillMd = await inject({
      method: "GET",
      url: `/api/v1/instances/${validInstance?.id}/skill-md`,
    });
    expect(skillMd.statusCode).toBe(200);
    const skillMdBody = skillMd.json() as InstanceSkillMdResponse;
    expect(skillMdBody.content).toContain("name: valid-skill");
    expect(skillMdBody.truncated).toBe(false);

    const tree = await inject({
      method: "GET",
      url: `/api/v1/instances/${validInstance?.id}/tree`,
    });
    expect(tree.statusCode).toBe(200);
    const treeBody = tree.json() as InstanceTreeResponse;
    expect(treeBody.entries.map((entry) => entry.path)).toContain("scripts/run.sh");

    expect(
      (await inject({ method: "GET", url: "/api/v1/instances/nope" })).statusCode,
    ).toBe(404);
  });

  it("restores the last snapshot after a restart without rescanning", async () => {
    const { homeDir, inject } = await newServer();
    await installFixture(homeDir, ".claude/skills", "valid-skill");
    const scanned = await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    const { summary } = scanned.json() as ScanResponse;

    const { inject: restartedInject } = await newServer(homeDir);
    const current = await restartedInject({ method: "GET", url: "/api/v1/scans/current" });
    expect(current.statusCode).toBe(200);
    expect((current.json() as ScanResponse).summary.scanId).toBe(summary.scanId);

    const instances = (await (
      await restartedInject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
    expect(instances.instances).toHaveLength(1);
  });

  it("manages projects over the API and scans them", async () => {
    const { homeDir, inject } = await newServer();
    const projectDir = await makeDir(homeDir, "work/acme");
    await installFixture(homeDir, "work/acme/.claude/skills", "valid-skill", "proj-skill");

    // Validation errors first.
    expect(
      (
        await inject({ method: "POST", url: "/api/v1/projects", payload: { path: "rel" } })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await inject({
          method: "POST",
          url: "/api/v1/projects",
          payload: { path: path.join(homeDir, "does-not-exist") },
        })
      ).statusCode,
    ).toBe(400);

    const created = await inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { path: projectDir },
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().project.id as string;

    const duplicate = await inject({
      method: "POST",
      url: "/api/v1/projects",
      payload: { path: projectDir },
    });
    expect(duplicate.statusCode).toBe(409);

    const listed = (await (
      await inject({ method: "GET", url: "/api/v1/projects" })
    ).json()) as ProjectsResponse;
    expect(listed.projects).toHaveLength(1);
    expect(listed.projects[0]?.exists).toBe(true);

    // Scan picks the project up; instances carry the project id.
    await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    const instances = (await (
      await inject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
    const projInstance = instances.instances.find((i) => i.lexicalPath.endsWith("proj-skill"));
    expect(projInstance?.scope).toBe("project");
    expect(projInstance?.projectId).toBe(projectId);

    // Projects persist across restarts.
    const { inject: restartedInject } = await newServer(homeDir);
    const relisted = (await (
      await restartedInject({ method: "GET", url: "/api/v1/projects" })
    ).json()) as ProjectsResponse;
    expect(relisted.projects).toHaveLength(1);

    // Removing the project drops its instances on the next scan.
    const deleted = await restartedInject({
      method: "DELETE",
      url: `/api/v1/projects/${projectId}`,
      payload: {},
    });
    expect(deleted.statusCode).toBe(204);
    expect(
      (await restartedInject({ method: "DELETE", url: `/api/v1/projects/${projectId}`, payload: {} }))
        .statusCode,
    ).toBe(404);
    await restartedInject({ method: "POST", url: "/api/v1/scans", payload: {} });
    const afterRemove = (await (
      await restartedInject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
    expect(afterRemove.instances.some((i) => i.lexicalPath.endsWith("proj-skill"))).toBe(false);
  });

  it.skipIf(!isPosix)(
    "refuses to serve SKILL.md whose real path escaped the approved roots",
    async () => {
      const { homeDir, inject } = await newServer();
      const skillDir = await installFixture(homeDir, ".claude/skills", "valid-skill");
      await inject({ method: "POST", url: "/api/v1/scans", payload: {} });

      const instances = (await (
        await inject({ method: "GET", url: "/api/v1/instances" })
      ).json()) as InstancesResponse;
      const instanceId = instances.instances[0]?.id;

      // Swap the scanned file for a symlink escaping the home directory
      // AFTER the scan: the read-time boundary check must refuse it.
      const skillMdPath = path.join(skillDir, "SKILL.md");
      await fs.rm(skillMdPath);
      await fs.symlink("/etc/hosts", skillMdPath);

      const response = await inject({
        method: "GET",
        url: `/api/v1/instances/${instanceId}/skill-md`,
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("outside-approved-roots");

      // A deleted file is reported as gone, not as an error.
      await fs.rm(skillMdPath);
      const missing = await inject({
        method: "GET",
        url: `/api/v1/instances/${instanceId}/skill-md`,
      });
      expect(missing.statusCode).toBe(404);
    },
  );
});
