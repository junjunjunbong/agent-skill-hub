import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { OperationJournal } from "../../src/core/operations/journal.js";
import { OperationService, OperationServiceError } from "../../src/core/operations/service.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { buildServer } from "../../src/server/app.js";
import {
  registerOperationRoutes,
  type JournalQuarantineResponse,
  type OperationJournalResponse,
  type OperationPlanResponse,
} from "../../src/server/routes/operations.js";
import type {
  OperationExecutionResult,
  OperationPermission,
  OperationPlan,
} from "../../src/shared/contracts/operations.js";
import type { InstancesResponse } from "../../src/shared/contracts/scans.js";
import { authenticate, authedInject, type Inject } from "../helpers/session.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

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

async function newHome(): Promise<{ homeDir: string; skillDir: string }> {
  const home = await makeTmpHome();
  homes.push(home);
  return {
    homeDir: home.homeDir,
    skillDir: await addSkill(home.homeDir, ".agents/skills", "demo"),
  };
}

async function grantOn(
  homeDir: string,
  rootPath: string,
  permissions: OperationPermission[] = ["unlink-owned", "archive-owned", "restore-owned"],
): Promise<void> {
  const store = new PermissionPolicyStore(createAppContext({ homeDir }).permissionsFile);
  const { policy } = await store.load();
  await store.save({
    ...policy,
    policyVersion: policy.policyVersion + 1,
    grants: [{ id: "grant-1", rootPath, realPath: rootPath, permissions, grantedAt: "2026-12-30" }],
  });
}

/** Registers the routes itself while `buildServer` does not do so yet. */
async function newServer(homeDir: string): Promise<FastifyInstance> {
  const context = createAppContext({ homeDir });
  const app = await buildServer({ context });
  servers.push(app);
  if (!app.hasRoute({ method: "POST", url: "/api/v1/operations/plan" })) {
    registerOperationRoutes(app, {
      operations: new OperationService({
        context,
        journal: new OperationJournal(context),
        permissions: new PermissionPolicyStore(context.permissionsFile),
        projects: { list: () => [] },
        approvedRoots: { list: () => [] },
        getSnapshot: () => app.scanService.getCurrent(),
      }),
    });
  }
  return app;
}

async function exists(entryPath: string): Promise<boolean> {
  return fs.lstat(entryPath).then(
    () => true,
    () => false,
  );
}

function post(inject: Inject, url: string, payload: object = {}) {
  return inject({ method: "POST", url: `/api/v1/operations/${url}`, payload });
}

async function scanFor(inject: Inject, lexicalPath: string): Promise<string> {
  await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
  const response = await inject({ method: "GET", url: "/api/v1/instances" });
  const { instances } = response.json() as InstancesResponse;
  const target = instances.find((entry) => entry.lexicalPath === lexicalPath);
  expect(target, `not scanned: ${lexicalPath}`).toBeDefined();
  return target!.id;
}

async function planArchive(inject: Inject, instanceId: string): Promise<OperationPlan> {
  const response = await post(inject, "plan", {
    kind: "archive",
    selectedInstanceIds: [instanceId],
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as OperationPlanResponse).plan;
}

describe("operations API", () => {
  it("plans, applies, lists and rolls back over HTTP", async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const app = await newServer(homeDir);
    const auth = await authenticate(app);
    const inject: Inject = (opts) => app.inject({ ...opts, headers: auth });

    const plan = await planArchive(inject, await scanFor(inject, skillDir));
    expect(plan.blockers).toEqual([]);
    const stored = await inject({ method: "GET", url: `/api/v1/operations/plans/${plan.planId}` });
    expect(stored.json()).toEqual({ plan });

    const apply = { method: "POST", url: "/api/v1/operations/apply" } as const;
    const payload = { planId: plan.planId, expectedPlanDigest: plan.planDigest, confirm: true };
    expect((await app.inject({ ...apply, payload })).statusCode).toBe(401);
    const withoutCsrf = await app.inject({ ...apply, payload, headers: { cookie: auth.cookie } });
    expect(withoutCsrf.statusCode).toBe(403);
    const foreign = await app.inject({
      ...apply,
      payload,
      headers: { ...auth, origin: "http://127.0.0.1:1" },
    });
    expect(foreign.statusCode).toBe(403);
    for (const confirm of [undefined, false, "true"]) {
      const response = await inject({ ...apply, payload: { ...payload, confirm } });
      expect(response.statusCode).toBe(400);
    }
    const wrongDigest = await inject({
      ...apply,
      payload: { ...payload, expectedPlanDigest: "0".repeat(64) },
    });
    expect(wrongDigest.statusCode).toBe(409);
    expect(wrongDigest.json()).toMatchObject({
      error: "digest-mismatch",
      result: { state: "FAILED" },
    });
    expect(await exists(skillDir)).toBe(true);

    const applied = await inject({ ...apply, payload });
    expect(applied.statusCode).toBe(200);
    const result = applied.json() as OperationExecutionResult;
    expect(result).toMatchObject({ state: "COMMITTED", changedPaths: [skillDir], errors: [] });
    expect(await exists(skillDir)).toBe(false);
    expect(await exists(plan.items[0]!.backupPath!)).toBe(true);

    const replayed = await inject({ ...apply, payload });
    expect(replayed.statusCode).toBe(409);
    expect(replayed.json()).toMatchObject({ error: "target-missing" });

    const journal = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    const { health, records } = journal.json() as OperationJournalResponse;
    expect(health).toEqual({ suspended: false, corruptedFiles: [], pendingOperations: [] });
    expect(records).toEqual([result.journal]);

    const rollback = `${result.operationId}/rollback`;
    for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: true, force: 1 }]) {
      const unconfirmed = await post(inject, rollback, body);
      expect(unconfirmed.statusCode, JSON.stringify(body)).toBe(400);
      expect(unconfirmed.json()).toMatchObject({ error: "invalid-body" });
    }
    expect(await exists(skillDir)).toBe(false);
    const untouched = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    expect((untouched.json() as OperationJournalResponse).records).toEqual([result.journal]);

    const rolledBack = await post(inject, rollback, { confirm: true });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json()).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [skillDir] });
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);
    const again = await post(inject, rollback, { confirm: true });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: "illegal-transition" });
  });

  it("restores by operation id", async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const inject = await authedInject(await newServer(homeDir));
    const archive = await planArchive(inject, await scanFor(inject, skillDir));
    const confirmed = (plan: OperationPlan) => ({
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    });
    const archived = await post(inject, "apply", confirmed(archive));
    const { operationId } = archived.json() as OperationExecutionResult;

    const planned = await post(inject, "plan", {
      kind: "restore",
      restoreOperationId: operationId,
    });
    const { plan } = planned.json() as OperationPlanResponse;
    expect(plan.blockers).toEqual([]);
    expect((await post(inject, "apply", confirmed(plan))).statusCode).toBe(200);
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);
  });

  it("never accepts a raw path or an unknown field", async () => {
    const { homeDir, skillDir } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const id = "a".repeat(64);
    const digest = "0".repeat(64);
    const bodies: [url: string, body: object][] = [
      ["plan", {}],
      ["plan", { kind: "archive" }],
      ["plan", { kind: "archive", selectedInstanceIds: [] }],
      ["plan", { kind: "archive", selectedInstanceIds: [skillDir] }],
      ["plan", { kind: "archive", selectedInstanceIds: [".."] }],
      ["plan", { kind: "archive", selectedInstanceIds: [id], path: skillDir }],
      ["plan", { kind: "archive", selectedInstanceIds: [id], archiveDir: homeDir }],
      ["plan", { kind: "archive", restoreOperationId: "op-1" }],
      ["plan", { kind: "restore", restoreOperationId: "../op-1" }],
      ["plan", { kind: "restore", restoreOperationId: "op-1", selectedInstanceIds: [id] }],
      ["plan", { kind: "delete", selectedInstanceIds: [id] }],
      ["apply", { planId: "plan-1", expectedPlanDigest: digest }],
      ["apply", { planId: skillDir, expectedPlanDigest: digest, confirm: true }],
      ["apply", { plan: {}, expectedPlanDigest: digest, confirm: true }],
      ["apply", { planId: "p", expectedPlanDigest: digest, confirm: true, path: skillDir }],
      ["op-1/rollback", {}],
      ["op-1/rollback", { confirm: false }],
      ["op-1/rollback", { confirm: true, force: true }],
      ["recover", {}],
      ["recover", { confirm: false }],
      ["recover", { confirm: "true" }],
      ["recover", { confirm: true, path: skillDir }],
    ];
    for (const [url, body] of bodies) {
      const response = await post(inject, url, body);
      expect(response.statusCode, JSON.stringify([url, body])).toBe(400);
    }
  });

  it("answers 404 for unknown ids", async () => {
    const { homeDir } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const confirmation = { expectedPlanDigest: "0".repeat(64), confirm: true };
    const responses = [
      await inject({ method: "GET", url: "/api/v1/operations/plans/plan-unknown" }),
      await post(inject, "apply", { planId: "plan-unknown", ...confirmation }),
      await post(inject, "op-unknown/rollback", { confirm: true }),
      await post(inject, "..%2Fop/rollback", { confirm: true }),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404, 404, 404]);
  });

  it("answers 409 for a blocked plan and for one whose target changed", async () => {
    const { homeDir, skillDir } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const instanceId = await scanFor(inject, skillDir);
    const applying = async (plan: OperationPlan) =>
      post(inject, "apply", {
        planId: plan.planId,
        expectedPlanDigest: plan.planDigest,
        confirm: true,
      });

    const ungranted = await planArchive(inject, instanceId);
    expect(ungranted.blockers).toEqual([expect.stringContaining("needs archive-owned")]);
    const blocked = await applying(ungranted);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: "plan-has-blockers" });

    await grantOn(homeDir, path.dirname(skillDir));
    const plan = await planArchive(inject, instanceId);
    await fs.appendFile(path.join(skillDir, "SKILL.md"), "edited\n");
    const stale = await applying(plan);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: "content-changed" });
    expect(await exists(skillDir)).toBe(true);
  });

  it("reports a corrupted journal and refuses every change until it is resolved", async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const inject = await authedInject(await newServer(homeDir));
    const plan = await planArchive(inject, await scanFor(inject, skillDir));
    const recordsDir = path.join(createAppContext({ homeDir }).journalDir, "records");
    await fs.mkdir(recordsDir, { recursive: true });
    await fs.writeFile(path.join(recordsDir, "op-bad.json"), "{", "utf8");

    const refused = await post(inject, "apply", {
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "journal-suspended" });
    expect((await post(inject, "op-1/rollback", { confirm: true })).statusCode).toBe(409);
    const recovery = await post(inject, "recover", { confirm: true });
    expect(recovery.statusCode).toBe(200);
    expect(recovery.json()).toMatchObject({
      suspended: true,
      corruptedFiles: ["op-bad.json"],
      actions: [],
    });
    const journal = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    expect(journal.json()).toMatchObject({ health: { suspended: true }, records: [] });
    expect(await exists(skillDir)).toBe(true);
  });

  it("moves aside only a corrupted record, and only when that is confirmed", async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const app = await newServer(homeDir);
    const inject = await authedInject(app);
    const plan = await planArchive(inject, await scanFor(inject, skillDir));
    const confirmation = {
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    };
    const applied = await post(inject, "apply", confirmation);
    const { operationId } = applied.json() as OperationExecutionResult;
    const recordsDir = path.join(createAppContext({ homeDir }).journalDir, "records");
    await fs.writeFile(path.join(recordsDir, "op-bad.json"), "{ torn", "utf8");
    const url = "journal/quarantine";
    const fileName = "op-bad.json";

    const anonymous = await app.inject({
      method: "POST",
      url: `/api/v1/operations/${url}`,
      payload: { fileName, confirm: true },
    });
    expect(anonymous.statusCode).toBe(401);
    for (const body of [
      {},
      { fileName },
      { fileName, confirm: false },
      { fileName: "", confirm: true },
      { fileName, confirm: true, path: recordsDir },
    ]) {
      expect((await post(inject, url, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    for (const name of [`${operationId}.json`, "missing.json", "../../permissions.json"]) {
      const response = await post(inject, url, { fileName: name, confirm: true });
      expect(response.statusCode, name).toBe(404);
      expect(response.json()).toMatchObject({ error: "not-a-corrupt-file" });
    }
    expect((await fs.readdir(recordsDir)).sort()).toEqual([fileName, `${operationId}.json`].sort());

    const moved = await post(inject, url, { fileName, confirm: true });
    expect(moved.statusCode).toBe(200);
    const { quarantinedPath } = moved.json() as JournalQuarantineResponse;
    expect(path.dirname(quarantinedPath)).toBe(recordsDir);
    expect(await fs.readFile(quarantinedPath, "utf8")).toBe("{ torn");
    expect((await post(inject, url, { fileName, confirm: true })).statusCode).toBe(404);
    expect((await post(inject, `${operationId}/rollback`, { confirm: true })).statusCode).toBe(200);
  });

  it("refuses a rollback without a grant and allows it once there is one", async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const inject = await authedInject(await newServer(homeDir));
    const plan = await planArchive(inject, await scanFor(inject, skillDir));
    const applied = await post(inject, "apply", {
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    });
    const { operationId } = applied.json() as OperationExecutionResult;
    await grantOn(homeDir, path.dirname(skillDir), ["archive-owned"]);
    const refused = await post(inject, `${operationId}/rollback`, { confirm: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: "permission-denied",
      result: { state: "COMMITTED", changedPaths: [] },
    });
    expect(await exists(skillDir)).toBe(false);
    await grantOn(homeDir, path.dirname(skillDir), ["restore-owned"]);
    expect((await post(inject, `${operationId}/rollback`, { confirm: true })).statusCode).toBe(200);
  });

  it("answers 503 when the server has no operation service", async () => {
    const app = fastify();
    servers.push(app);
    registerOperationRoutes(app, {});
    const response = await app.inject({ method: "GET", url: "/api/v1/operations/journal" });
    expect(response.statusCode).toBe(503);
  });

  it("uses the status codes of the catalog API when the catalog is in the way", async () => {
    for (const [code, status] of [
      ["catalog-unavailable", 503],
      ["catalog-suspended", 409],
      ["catalog-busy", 409],
    ] as const) {
      const operations: Pick<OperationService, "plan" | "rollback"> = {
        plan: () => Promise.reject(new OperationServiceError("catalog-unavailable", "injected")),
        rollback: async () =>
          ({
            state: "COMMITTED",
            errors: [{ code, message: "injected" }],
          }) as unknown as OperationExecutionResult,
      };
      const app = fastify();
      servers.push(app);
      registerOperationRoutes(app, { operations: operations as OperationService });
      const planned = await app.inject({
        method: "POST",
        url: "/api/v1/operations/plan",
        payload: { kind: "archive", selectedInstanceIds: ["a"] },
      });
      expect(planned.statusCode).toBe(503);
      expect(planned.json()).toMatchObject({ error: "catalog-unavailable" });
      const refused = await app.inject({
        method: "POST",
        url: "/api/v1/operations/op-1/rollback",
        payload: { confirm: true },
      });
      expect(refused.statusCode, code).toBe(status);
      expect(refused.json()).toMatchObject({ error: code, result: { state: "COMMITTED" } });
    }
  });
});

describe("operation commands of the CLI", () => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

  /** Runs the real command in its own process. */
  async function cli(homeDir: string, ...args: string[]) {
    const argv = ["--import", "tsx", "src/cli/index.ts", ...args, "--home", homeDir];
    try {
      const output = await promisify(execFile)(process.execPath, argv, { cwd: repoRoot });
      return { code: 0, ...output };
    } catch (error) {
      const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  }

  it("shares plans, journal and rules with the API", { timeout: 60_000 }, async () => {
    const { homeDir, skillDir } = await newHome();
    await grantOn(homeDir, path.dirname(skillDir));
    const inject = await authedInject(await newServer(homeDir));
    const instanceId = await scanFor(inject, skillDir);
    const planFile = path.join(homeDir, "plan.json");

    const planned = await cli(
      homeDir,
      ...["plan", "--kind", "archive", "--instance", instanceId, "--out", planFile],
    );
    expect(planned).toMatchObject({ code: 0, stderr: "" });
    const plan = JSON.parse(await fs.readFile(planFile, "utf8")) as OperationPlan;
    expect(planned.stdout).toContain(`digest: ${plan.planDigest}`);
    expect(await exists(skillDir)).toBe(true);

    const apply = ["apply", "--plan", planFile, "--digest"];
    const [unconfirmed, mismatched] = await Promise.all([
      cli(homeDir, ...apply, plan.planDigest),
      cli(homeDir, ...apply, "0".repeat(64), "--confirm"),
    ]);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain("--confirm");
    expect(mismatched.code).toBe(1);
    expect(mismatched.stderr).toContain("digest-mismatch");
    expect(await exists(skillDir)).toBe(true);

    const applied = await cli(homeDir, ...apply, plan.planDigest, "--confirm");
    expect(applied).toMatchObject({ code: 0, stderr: "" });
    expect(await exists(skillDir)).toBe(false);

    // The server sees what the CLI did, and the CLI can undo it.
    const journal = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    const [record] = (journal.json() as OperationJournalResponse).records;
    expect(record).toMatchObject({ planId: plan.planId, state: "COMMITTED" });
    const unconfirmedRollback = await cli(homeDir, "rollback", record!.operationId);
    expect(unconfirmedRollback).toMatchObject({ code: 1, stdout: "" });
    expect(unconfirmedRollback.stderr).toContain("--confirm");
    expect(await exists(skillDir)).toBe(false);
    const unchanged = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    expect((unchanged.json() as OperationJournalResponse).records).toEqual([record]);
    const rolledBack = await cli(homeDir, "rollback", record!.operationId, "--confirm");
    expect(rolledBack.code).toBe(0);
    expect(rolledBack.stdout).toContain("ROLLED_BACK");
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);
  });
});
