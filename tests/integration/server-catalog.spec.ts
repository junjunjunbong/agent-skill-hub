import fs from "node:fs/promises";
import path from "node:path";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { withCatalogLock } from "../../src/core/catalog/db.js";
import { CatalogService } from "../../src/core/catalog/service.js";
import {
  HOME_TARGET_ROOT_ID,
  OperationJournal,
  OperationService,
} from "../../src/core/operations/index.js";
import { HUB_MANAGED_MARKER } from "../../src/core/policy/ownership.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { buildServer } from "../../src/server/app.js";
import {
  registerCatalogRoutes,
  type CatalogRevisionResponse,
} from "../../src/server/routes/catalog.js";
import type { OperationPlanResponse } from "../../src/server/routes/operations.js";
import type {
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportResult,
  CatalogListResponse,
  CatalogSkillDetailDto,
  CatalogVerifyResult,
} from "../../src/shared/contracts/catalog.js";
import type {
  OperationExecutionResult,
  OperationPermission,
  OperationPlan,
} from "../../src/shared/contracts/operations.js";
import type { InstancesResponse } from "../../src/shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../src/shared/contracts/skills.js";
import { authenticate, authedInject, type Inject } from "../helpers/session.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const API = "/api/v1/catalog";
const UNKNOWN_ID = "11111111-2222-4333-8444-555555555555";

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

async function newHome(): Promise<string> {
  const home = await makeTmpHome();
  homes.push(home);
  return home.homeDir;
}

async function newServer(homeDir: string): Promise<FastifyInstance> {
  const app = await buildServer({ context: createAppContext({ homeDir }) });
  servers.push(app);
  return app;
}

const exists = (entryPath: string): Promise<boolean> =>
  fs.lstat(entryPath).then(
    () => true,
    () => false,
  );

/** One home with the skill `demo` and an authenticated client of its server. */
class Hub {
  private constructor(
    readonly homeDir: string,
    readonly skillDir: string,
    readonly inject: Inject,
  ) {}

  static async create(): Promise<Hub> {
    const homeDir = await newHome();
    const skillDir = await addSkill(homeDir, ".agents/skills", "demo");
    return new Hub(homeDir, skillDir, await authedInject(await newServer(homeDir)));
  }

  get context() {
    return createAppContext({ homeDir: this.homeDir });
  }

  get(url: string) {
    return this.inject({ method: "GET", url: `/api/v1/${url}` });
  }

  post(url: string, payload: object = {}) {
    return this.inject({ method: "POST", url: `/api/v1/${url}`, payload });
  }

  /** The body of a response that has to have this status. */
  async read<T>(url: string, status = 200): Promise<T> {
    const response = await this.get(url);
    expect(response.statusCode, response.body).toBe(status);
    return response.json() as T;
  }

  async send<T>(url: string, payload: object = {}, status = 200): Promise<T> {
    const response = await this.post(url, payload);
    expect(response.statusCode, response.body).toBe(status);
    return response.json() as T;
  }

  async refused(url: string, payload: object, status: number, error: string): Promise<void> {
    expect(await this.send(url, payload, status)).toMatchObject({
      error,
      message: expect.any(String),
    });
  }

  async grant(rootPath: string, ...permissions: OperationPermission[]): Promise<void> {
    await this.send("permissions/grants", { rootPath, permissions, confirm: true }, 201);
  }

  async scan(): Promise<SkillInstanceDto[]> {
    await this.send("scans", {}, 201);
    return (await this.read<InstancesResponse>("instances")).instances;
  }

  async observe(lexicalPath: string): Promise<SkillInstanceDto> {
    const found = (await this.scan()).find((entry) => entry.lexicalPath === lexicalPath);
    expect(found, `not scanned: ${lexicalPath}`).toBeDefined();
    return found!;
  }

  async import(over: object = {}): Promise<CatalogImportResult> {
    const { id } = await this.observe(this.skillDir);
    return this.send("catalog/import", { instanceId: id, confirm: true, ...over }, 201);
  }

  async plan(payload: object): Promise<OperationPlan> {
    return (await this.send<OperationPlanResponse>("operations/plan", payload, 201)).plan;
  }

  async commit(payload: object): Promise<OperationExecutionResult> {
    const plan = await this.plan(payload);
    expect(plan.blockers).toEqual([]);
    const result = await this.send<OperationExecutionResult>("operations/apply", {
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    });
    expect(result).toMatchObject({ state: "COMMITTED", errors: [] });
    return result;
  }

  async rollback({ operationId }: OperationExecutionResult): Promise<void> {
    expect(await this.send(`operations/${operationId}/rollback`, { confirm: true })).toMatchObject({
      state: "ROLLED_BACK",
    });
  }

  detail(skillId: string): Promise<CatalogSkillDetailDto> {
    return this.read(`catalog/skills/${skillId}`);
  }

  /** Overwrites the database with something that is none. */
  async breakDatabase(): Promise<void> {
    const { catalogDbFile } = this.context;
    await fs.rm(`${catalogDbFile}-wal`, { force: true });
    await fs.rm(`${catalogDbFile}-shm`, { force: true });
    await fs.writeFile(catalogDbFile, "this is not a database", "utf8");
  }
}

describe("catalog API", () => {
  it("is behind the origin, session and CSRF guards", async () => {
    const homeDir = await newHome();
    const app = await newServer(homeDir);
    const auth = await authenticate(app);
    const routes = [
      { method: "GET", url: `${API}/health` },
      { method: "GET", url: `${API}/skills` },
      { method: "GET", url: `${API}/skills/${UNKNOWN_ID}` },
      { method: "GET", url: `${API}/revisions/${UNKNOWN_ID}` },
      { method: "POST", url: `${API}/import` },
      { method: "POST", url: `${API}/installations/verify` },
      { method: "POST", url: `${API}/installations/${UNKNOWN_ID}/forget` },
      { method: "POST", url: `${API}/installations/${UNKNOWN_ID}/accept-current` },
      { method: "POST", url: `${API}/skills/${UNKNOWN_ID}/retire` },
      { method: "POST", url: `${API}/fsck` },
    ] as const;
    for (const route of routes) {
      const label = `${route.method} ${route.url}`;
      const request = route.method === "POST" ? { ...route, payload: { confirm: true } } : route;
      const foreign = { ...auth, origin: "http://127.0.0.1:1" };
      expect((await app.inject({ ...request, headers: foreign })).statusCode, label).toBe(403);
      expect((await app.inject(request)).statusCode, label).toBe(401);
      if (route.method === "POST") {
        const withoutCsrf = await app.inject({ ...request, headers: { cookie: auth.cookie } });
        expect(withoutCsrf.statusCode, label).toBe(403);
        expect(withoutCsrf.json()).toMatchObject({ error: "invalid-csrf" });
      }
    }
    expect(await exists(createAppContext({ homeDir }).locksDir)).toBe(false);
  });

  it("imports a scanned skill, serves it, retires it and checks the store", async () => {
    const hub = await Hub.create();
    const { catalogDbFile } = hub.context;
    const empty = await hub.read<CatalogHealthDto>("catalog/health");
    expect(empty).toMatchObject({ initialized: false, suspended: false, skillCount: 0 });
    expect(await hub.read("catalog/skills")).toEqual({ health: empty, skills: [] });
    // Neither a check nor a refused change creates a catalog.
    expect(await hub.send("catalog/fsck")).toMatchObject({ ok: true, checkedRevisions: 0 });
    expect(await hub.send("catalog/installations/verify")).toMatchObject({ results: [] });
    await hub.refused(
      `catalog/skills/${UNKNOWN_ID}/retire`,
      { confirm: true },
      404,
      "skill-not-found",
    );
    expect(await exists(catalogDbFile)).toBe(false);

    const { id: instanceId } = await hub.observe(hub.skillDir);
    await hub.grant(path.dirname(hub.skillDir), "read-content");
    const importing = { instanceId, confirm: true };
    for (const body of [
      {},
      { instanceId },
      { instanceId, confirm: false },
      { instanceId, confirm: "true" },
      { confirm: true },
      { ...importing, path: hub.skillDir },
      { ...importing, sourcePath: hub.skillDir },
      { ...importing, instanceId: hub.skillDir },
      { ...importing, instanceId: ".." },
      { ...importing, skillId: "../demo" },
      { ...importing, slug: "x".repeat(81) },
      { ...importing, displayName: "x".repeat(201) },
      { ...importing, note: "x".repeat(1_001) },
      { ...importing, writeMarker: true },
    ]) {
      await hub.refused("catalog/import", body, 400, "invalid-body");
    }
    await hub.refused(
      "catalog/import",
      { ...importing, instanceId: "unknown" },
      404,
      "instance-not-found",
    );
    expect(await exists(catalogDbFile)).toBe(false);

    const imported = await hub.send<CatalogImportResult>(
      "catalog/import",
      { ...importing, slug: "my-demo", displayName: "My demo", note: "first" },
      201,
    );
    const { skill, revision, source } = imported;
    expect(imported).toMatchObject({
      skill: { slug: "my-demo", displayName: "My demo", headRevisionId: revision.revisionId },
      revision: { note: "first", fileCount: 1, entryName: "demo" },
      source: { kind: "local-unmanaged" },
      storedObjectCount: 1,
      warnings: [],
    });

    const list = await hub.read<CatalogListResponse>("catalog/skills");
    expect(list.health).toMatchObject({ initialized: true, skillCount: 1, revisionCount: 1 });
    expect(list.skills).toMatchObject([{ ...skill, headRevision: revision, revisionCount: 1 }]);
    expect(await hub.read("catalog/health")).toEqual(list.health);
    expect(await hub.detail(skill.skillId)).toEqual({
      skill,
      revisions: [revision],
      installations: [],
      sources: [source],
    });
    const { revision: served, manifest } = await hub.read<CatalogRevisionResponse>(
      `catalog/revisions/${revision.revisionId}`,
    );
    expect(served).toEqual(revision);
    expect(manifest).toMatchObject({ formatVersion: 1, treeDigest: revision.treeDigest });
    expect(manifest.entries.map((entry) => entry.path)).toEqual(["SKILL.md"]);

    const retire = `catalog/skills/${skill.skillId}/retire`;
    for (const body of [{}, { confirm: false }, { confirm: true, force: true }]) {
      await hub.refused(retire, body, 400, "invalid-body");
    }
    expect((await hub.detail(skill.skillId)).skill.lifecycleState).toBe("active");
    const retired = await hub.send(retire, { confirm: true });
    expect(retired).toMatchObject({ skillId: skill.skillId, lifecycleState: "retired" });

    const report = await hub.send<CatalogFsckReportDto>("catalog/fsck");
    expect(report).toMatchObject({ ok: true, checkedRevisions: 1, checkedObjects: 1, issues: [] });
    const verified = await hub.send<CatalogVerifyResult>("catalog/installations/verify");
    expect(verified.results).toEqual([]);
  });

  it("answers 404 for ids that are unknown or were never issued", async () => {
    const hub = await Hub.create();
    const check = async () => {
      for (const id of [UNKNOWN_ID, "a.b", "..%2Fcatalog.db", "%2Fetc%2Fpasswd"]) {
        const skill = await hub.read(`catalog/skills/${id}`, 404);
        expect(skill, id).toMatchObject({ error: "skill-not-found" });
        const revision = await hub.read(`catalog/revisions/${id}`, 404);
        expect(revision, id).toMatchObject({ error: "revision-not-found" });
        await hub.refused(`catalog/skills/${id}/retire`, { confirm: true }, 404, "skill-not-found");
        for (const action of ["forget", "accept-current"]) {
          await hub.refused(
            `catalog/installations/${id}/${action}`,
            { confirm: true },
            404,
            "installation-not-found",
          );
        }
      }
      await hub.refused(
        "catalog/installations/verify",
        { installationIds: [UNKNOWN_ID] },
        404,
        "installation-not-found",
      );
    };
    await check();
    const { id: instanceId } = await hub.observe(hub.skillDir);
    await hub.import();
    await check();
    await hub.refused(
      "catalog/import",
      { instanceId, skillId: UNKNOWN_ID, confirm: true },
      404,
      "skill-not-found",
    );
  });

  it("rejects unknown fields and paths in the bodies of both checks", async () => {
    const hub = await Hub.create();
    const bodies: [url: string, body: object][] = [
      ["fsck", { repair: true }],
      ["installations/verify", { path: hub.skillDir }],
      ["installations/verify", { installationIds: hub.skillDir }],
      ["installations/verify", { installationIds: [hub.skillDir] }],
    ];
    for (const [url, body] of bodies) {
      await hub.refused(`catalog/${url}`, body, 400, "invalid-body");
    }
  });

  it("answers 409 when the catalog or the disk is in the way", async () => {
    const hub = await Hub.create();
    const { skill } = await hub.import();
    const { id: instanceId } = await hub.observe(hub.skillDir);
    const again = { instanceId, skillId: skill.skillId, confirm: true };
    await hub.refused("catalog/import", again, 409, "duplicate-revision");

    await fs.mkdir(path.join(hub.skillDir, "node_modules"));
    await hub.refused("catalog/import", again, 409, "rejected-directory");
    await fs.rmdir(path.join(hub.skillDir, "node_modules"));

    await hub.send(`catalog/skills/${skill.skillId}/retire`, { confirm: true });
    await hub.refused("catalog/import", again, 409, "skill-retired");

    await fs.rm(hub.skillDir, { recursive: true });
    await hub.refused("catalog/import", { instanceId, confirm: true }, 409, "instance-changed");
    expect(await hub.read("catalog/health")).toMatchObject({ skillCount: 1, revisionCount: 1 });
  });

  it("answers 403 without read-content outside home, and imports with it", async () => {
    const hub = await Hub.create();
    const outside = await newHome();
    const dir = await addSkill(outside, "skills", "outside");
    await hub.send("approved-roots", { path: outside }, 201);
    const { id: instanceId } = await hub.observe(dir);
    const importing = { instanceId, confirm: true };
    await hub.refused("catalog/import", importing, 403, "permission-denied");
    expect(await exists(hub.context.catalogDbFile)).toBe(false);
    await hub.grant(outside, "read-content");
    await hub.send("catalog/import", importing, 201);
  });

  it("answers 409 catalog-busy while another process holds the lock", async () => {
    const homeDir = await newHome();
    const context = createAppContext({ homeDir });
    const app = fastify();
    servers.push(app);
    registerCatalogRoutes(app, {
      catalog: new CatalogService({
        context,
        permissions: new PermissionPolicyStore(context.permissionsFile),
        projects: { list: () => [] },
        approvedRoots: { list: () => [] },
        getSnapshot: () => null,
        lock: { timeoutMs: 50, retryIntervalMs: 5 },
      }),
    });
    await withCatalogLock(context, async () => {
      const busy = await app.inject({ method: "POST", url: `${API}/fsck`, payload: {} });
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toMatchObject({ error: "catalog-busy" });
      // Reading never waits.
      expect((await app.inject({ method: "GET", url: `${API}/health` })).statusCode).toBe(200);
    });
    // Without any body at all, too.
    expect((await app.inject({ method: "POST", url: `${API}/fsck` })).statusCode).toBe(200);
  });

  it("answers 503 when the server has no catalog", async () => {
    const app = fastify();
    servers.push(app);
    registerCatalogRoutes(app, {});
    for (const request of [
      { method: "GET", url: `${API}/health` },
      { method: "POST", url: `${API}/import`, payload: {} },
    ] as const) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: "catalog-unavailable" });
    }
  });

  it("refuses every change on a damaged database and still reports on it", async () => {
    const hub = await Hub.create();
    const { skill } = await hub.import();
    const { id: instanceId } = await hub.observe(hub.skillDir);
    await hub.breakDatabase();
    const { catalogDbFile } = hub.context;
    const damaged = await fs.readFile(catalogDbFile, "utf8");

    const health = await hub.read<CatalogHealthDto>("catalog/health");
    expect(health).toMatchObject({ suspended: true, suspendReason: expect.any(String) });
    expect(await hub.read("catalog/skills")).toEqual({ health, skills: [] });
    expect(await hub.send("catalog/fsck")).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "db-integrity-failed" })]),
    });
    const changes: [url: string, body: object][] = [
      ["import", { instanceId, confirm: true }],
      [`skills/${skill.skillId}/retire`, { confirm: true }],
      ["installations/verify", {}],
      [`installations/${UNKNOWN_ID}/forget`, { confirm: true }],
      [`installations/${UNKNOWN_ID}/accept-current`, { confirm: true }],
    ];
    for (const [url, body] of changes) {
      await hub.refused(`catalog/${url}`, body, 409, "catalog-suspended");
    }
    expect(await hub.read(`catalog/skills/${skill.skillId}`, 409)).toMatchObject({
      error: "catalog-suspended",
    });
    const plan = await hub.plan({
      kind: "deploy-managed",
      skillId: skill.skillId,
      revisionId: skill.headRevisionId,
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    });
    expect(plan.blockers).toEqual([expect.stringContaining("suspended")]);
    // Nor does any other operation take the skill for an unmanaged one.
    const archive = await hub.plan({ kind: "archive", selectedInstanceIds: [instanceId] });
    expect(archive.blockers).toEqual([expect.stringContaining("suspended")]);
    // Scans go on, and nothing touched the damaged file.
    expect(await hub.scan()).toHaveLength(1);
    expect(await fs.readFile(catalogDbFile, "utf8")).toBe(damaged);
  });
});

describe("managed operations over HTTP", () => {
  /** Two revisions of `demo` in the catalog and grants to install them. */
  async function hubWithRevisions() {
    const hub = await Hub.create();
    const targetRoot = await makeDir(hub.homeDir, ".claude/skills");
    await hub.grant(targetRoot, "install-managed", "update-managed");
    const first = await hub.import();
    const { skillId } = first.skill;
    await fs.appendFile(path.join(hub.skillDir, "SKILL.md"), "second version\n");
    const second = await hub.import({ skillId });
    expect(second.revision.parentRevisionIds).toEqual([first.revision.revisionId]);
    return {
      hub,
      skillId,
      targetRoot,
      revisionIds: [first.revision.revisionId, second.revision.revisionId] as const,
    };
  }

  it("deploys, updates and rolls back, and scans believe only the catalog", async () => {
    const { hub, skillId, targetRoot, revisionIds } = await hubWithRevisions();
    const dir = path.join(targetRoot, "demo");
    const fake = await addSkill(hub.homeDir, ".claude/skills", "fake");
    const readDeployed = () => fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    const installations = async () => (await hub.detail(skillId)).installations;

    const deployed = await hub.commit({
      kind: "deploy-managed",
      skillId,
      revisionId: revisionIds[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
      writeMarker: true,
    });
    expect(deployed.changedPaths).toEqual([dir]);
    expect(await readDeployed()).not.toContain("second version");
    const [installation] = await installations();
    expect(installation).toMatchObject({
      installedRevisionId: revisionIds[0],
      realPath: dir,
      deployMode: "copy",
    });
    const { installationId } = installation!;

    // A copy of a genuine marker proves as little as an invented one.
    await fs.copyFile(path.join(dir, HUB_MANAGED_MARKER), path.join(fake, HUB_MANAGED_MARKER));
    const instances = await hub.scan();
    const ownershipOf = (lexicalPath: string) =>
      instances.find((entry) => entry.lexicalPath === lexicalPath)?.ownership;
    expect(ownershipOf(dir)).toBe("hub-managed");
    expect(ownershipOf(fake)).toBe("local-unmanaged");

    const verify = { installationIds: [installationId] };
    expect(await hub.send("catalog/installations/verify", verify)).toMatchObject({
      results: [{ installationId, driftState: "current", markerStatus: "verified" }],
    });

    const updated = await hub.commit({
      kind: "update-managed",
      installationId,
      revisionId: revisionIds[1],
    });
    expect(await readDeployed()).toContain("second version");
    expect(await installations()).toMatchObject([
      { installationId, installedRevisionId: revisionIds[1] },
    ]);

    await hub.rollback(updated);
    expect(await readDeployed()).not.toContain("second version");
    expect(await installations()).toMatchObject([
      { installationId, installedRevisionId: revisionIds[0] },
    ]);
    await hub.rollback(deployed);
    expect(await exists(dir)).toBe(false);
    expect(await installations()).toEqual([]);
    expect(await hub.send("catalog/fsck")).toMatchObject({ ok: true });
  });

  it("keeps an edit as a new revision, or lets go of the installation", async () => {
    const { hub, skillId, targetRoot, revisionIds } = await hubWithRevisions();
    const dir = path.join(targetRoot, "demo");
    await hub.commit({
      kind: "deploy-managed",
      skillId,
      revisionId: revisionIds[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    });
    const { installationId } = (await hub.detail(skillId)).installations[0]!;
    const accept = `catalog/installations/${installationId}/accept-current`;
    const forget = `catalog/installations/${installationId}/forget`;
    const invalid: [url: string, body: object][] = [
      ...[
        {},
        { confirm: false },
        { confirm: "true" },
        { note: "x" },
        { confirm: true, note: "x".repeat(1_001) },
        { confirm: true, note: null },
        { confirm: true, path: dir },
        { confirm: true, installationId },
      ].map((body): [string, object] => [accept, body]),
      ...[{}, { confirm: false }, { confirm: "true" }, { confirm: true, deleteFiles: true }].map(
        (body): [string, object] => [forget, body],
      ),
    ];
    for (const [url, body] of invalid) {
      await hub.refused(url, body, 400, "invalid-body");
    }
    await hub.refused(accept, { confirm: true }, 409, "duplicate-revision");

    await fs.appendFile(path.join(dir, "SKILL.md"), "edited here\n");
    await makeDir(dir, ".venv/bin");
    const accepted = await hub.send<CatalogAcceptCurrentResult>(accept, {
      note: "mine",
      confirm: true,
    });
    expect(accepted).toMatchObject({
      revision: { note: "mine", parentRevisionIds: [revisionIds[0]] },
      source: { kind: "local-unmanaged", localOrigin: dir },
      warnings: ["skipped-runtime-dirs:.venv"],
    });
    const detail = await hub.detail(skillId);
    expect(detail.installations).toEqual([accepted.installation]);
    // The second import is newer than what was edited here.
    expect(detail.skill.headRevisionId).toBe(revisionIds[1]);
    expect(await hub.send("catalog/installations/verify")).toMatchObject({
      results: [{ installationId, driftState: "current", runtimeDirsPresent: [".venv"] }],
    });

    const forgotten = await hub.send<CatalogForgetInstallationResult>(forget, { confirm: true });
    expect(forgotten).toMatchObject({ installationId, skillId, lexicalPath: dir });
    expect((await hub.detail(skillId)).installations).toEqual([]);
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toContain("edited here");
    expect(await exists(path.join(dir, ".venv", "bin"))).toBe(true);
    await hub.refused(forget, { confirm: true }, 404, "installation-not-found");
    await hub.refused(accept, { confirm: true }, 404, "installation-not-found");
    expect((await hub.observe(dir)).ownership).toBe("local-unmanaged");
  });

  it("answers 409 operation-pending while an update of the directory is unfinished", async () => {
    const { hub, skillId, targetRoot, revisionIds } = await hubWithRevisions();
    const dir = path.join(targetRoot, "demo");
    await hub.commit({
      kind: "deploy-managed",
      skillId,
      revisionId: revisionIds[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    });
    const [installation] = (await hub.detail(skillId)).installations;
    const { installationId } = installation!;

    // Another process, which ends once the new copy is in place.
    const { context } = hub;
    const shared = {
      context,
      permissions: new PermissionPolicyStore(context.permissionsFile, { homeDir: hub.homeDir }),
      projects: { list: () => [] },
      approvedRoots: { list: () => [] },
      getSnapshot: () => null,
    };
    const interrupted = new OperationService({
      ...shared,
      journal: new OperationJournal(context),
      catalog: new CatalogService(shared),
      hooks: {
        afterState: (state, itemId) => {
          if (state === "APPLYING" && itemId !== undefined) {
            throw new Error("crashed");
          }
        },
      },
    });
    const plan = await interrupted.plan({
      kind: "update-managed",
      installationId,
      revisionId: revisionIds[1],
    });
    expect(plan.blockers).toEqual([]);
    await expect(
      interrupted.apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true }),
    ).rejects.toThrow("crashed");

    const content = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    for (const action of ["forget", "accept-current"]) {
      await hub.refused(
        `catalog/installations/${installationId}/${action}`,
        { confirm: true },
        409,
        "operation-pending",
      );
    }
    expect((await hub.detail(skillId)).installations).toEqual([installation]);
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toBe(content);
    await hub.send("operations/recover", { confirm: true });
    expect((await hub.detail(skillId)).installations).toMatchObject([
      { installationId, installedRevisionId: revisionIds[1] },
    ]);
    await hub.send(`catalog/installations/${installationId}/forget`, { confirm: true });
  });

  it("takes a target only as a root id and a path that cannot leave it", async () => {
    const { hub, skillId, targetRoot, revisionIds } = await hubWithRevisions();
    const deploy = {
      kind: "deploy-managed",
      skillId,
      revisionId: revisionIds[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    };
    const update = {
      kind: "update-managed",
      installationId: UNKNOWN_ID,
      revisionId: revisionIds[1],
    };
    for (const body of [
      // Dropped from the JSON, so missing in the request.
      { ...deploy, relativePath: undefined },
      { ...update, installationId: undefined },
      ...[
        "",
        "..",
        "../demo",
        ".claude/skills/../../x",
        targetRoot,
        "/etc/demo",
        "C:/demo",
        "C:demo",
        ".claude\\skills\\demo",
        "..\\demo",
        "demo\0",
        "x".repeat(513),
      ].map((relativePath) => ({ ...deploy, relativePath })),
      { ...deploy, targetRootId: hub.homeDir },
      { ...deploy, targetRootId: ".." },
      { ...deploy, revisionId: "../x" },
      { ...deploy, platformId: "a/b" },
      { ...deploy, writeMarker: "yes" },
      { ...deploy, destinationPath: targetRoot },
      { ...deploy, selectedInstanceIds: ["a"] },
      { ...update, installationId: targetRoot },
      { ...update, relativePath: "demo" },
    ]) {
      const response = await hub.post("operations/plan", body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json()).toMatchObject({ error: "invalid-body" });
    }

    // What is merely unportable or unknown gets an explanation instead.
    for (const [body, blocker] of [
      [{ ...deploy, relativePath: ".claude/skills/con" }, "reserved-name"],
      [{ ...deploy, targetRootId: "unknown" }, "Unknown target root"],
      [{ ...deploy, revisionId: UNKNOWN_ID }, "no such revision"],
      [update, "not a managed installation"],
    ] as const) {
      const { blockers } = await hub.plan(body);
      expect(blockers, blocker).toEqual([expect.stringContaining(blocker)]);
    }
    const readOnly = await hub.plan({ ...deploy, dryRunOnly: true });
    expect(readOnly).toMatchObject({ dryRunOnly: true, blockers: [] });
    expect(await fs.readdir(targetRoot)).toEqual([]);
  });

  it("does not report a copy being staged, but everything else named like one", async () => {
    const { hub, skillId, targetRoot, revisionIds } = await hubWithRevisions();
    const plan = await hub.plan({
      kind: "deploy-managed",
      skillId,
      revisionId: revisionIds[0],
      targetRootId: HOME_TARGET_ROOT_ID,
      relativePath: ".claude/skills/demo",
    });
    const { context } = hub;
    const shared = {
      context,
      permissions: new PermissionPolicyStore(context.permissionsFile, { homeDir: hub.homeDir }),
      projects: { list: () => [] },
      approvedRoots: { list: () => [] },
      getSnapshot: () => null,
    };
    // Another process that ends while its copy is staged and not yet in place.
    const interrupted = new OperationService({
      ...shared,
      journal: new OperationJournal(context),
      catalog: new CatalogService(shared),
      hooks: {
        afterState: (state) => {
          if (state === "BACKUP_READY") {
            throw new Error("crashed");
          }
        },
      },
    });
    await expect(
      interrupted.apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true }),
    ).rejects.toThrow("crashed");
    const [staged] = await fs.readdir(targetRoot);
    expect(staged).toMatch(/^\.hub-stage-op-/);
    expect(await exists(path.join(targetRoot, staged!, "SKILL.md"))).toBe(true);

    await addSkill(hub.homeDir, ".claude/skills", ".hub-stage-evil");
    await addSkill(hub.homeDir, ".claude/skills/group", ".hub-stage-op-1-item-1");
    const found = (await hub.scan()).map((entry) => path.relative(hub.homeDir, entry.lexicalPath));
    expect(found.map((entry) => entry.split(path.sep).join("/")).sort()).toEqual([
      ".agents/skills/demo",
      ".claude/skills/.hub-stage-evil",
      ".claude/skills/group/.hub-stage-op-1-item-1",
    ]);
  });
});
