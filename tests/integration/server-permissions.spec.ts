import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { withFileLock } from "../../src/core/storage/atomic.js";
import { buildServer } from "../../src/server/app.js";
import type {
  OperationJournalResponse,
  OperationPlanResponse,
} from "../../src/server/routes/operations.js";
import { registerPermissionRoutes } from "../../src/server/routes/permissions.js";
import type { OperationExecutionResult } from "../../src/shared/contracts/operations.js";
import type {
  PermissionGrantDto,
  PermissionGrantResponse,
  PermissionsResponse,
} from "../../src/shared/contracts/permissions.js";
import type { InstancesResponse } from "../../src/shared/contracts/scans.js";
import { authenticate, authedInject, type Inject } from "../helpers/session.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";
const GRANTS_URL = "/api/v1/permissions/grants";
const EMPTY: PermissionsResponse = {
  policyVersion: 0,
  grants: [],
  recoveredFromCorruption: false,
};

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

async function newHome() {
  const home = await makeTmpHome();
  homes.push(home);
  const { homeDir } = home;
  return {
    homeDir,
    root: await makeDir(homeDir, ".agents/skills"),
    permissionsFile: createAppContext({ homeDir }).permissionsFile,
  };
}

async function newServer(homeDir: string): Promise<FastifyInstance> {
  const app = await buildServer({ context: createAppContext({ homeDir }) });
  servers.push(app);
  return app;
}

async function exists(entryPath: string): Promise<boolean> {
  return fs.lstat(entryPath).then(
    () => true,
    () => false,
  );
}

async function list(inject: Inject): Promise<PermissionsResponse> {
  const response = await inject({ method: "GET", url: "/api/v1/permissions" });
  expect(response.statusCode).toBe(200);
  return response.json<PermissionsResponse>();
}

function postGrant(inject: Inject, payload: object) {
  return inject({ method: "POST", url: GRANTS_URL, payload });
}

function revoke(inject: Inject, grantId: string, payload: object = {}) {
  return inject({ method: "DELETE", url: `${GRANTS_URL}/${grantId}`, payload });
}

async function granted(inject: Inject, rootPath: string): Promise<PermissionGrantDto> {
  const response = await postGrant(inject, {
    rootPath,
    permissions: ["archive-owned"],
    confirm: true,
  });
  expect(response.statusCode).toBe(201);
  return response.json<PermissionGrantResponse>().grant;
}

async function modeOf(filePath: string): Promise<number> {
  return (await fs.stat(filePath)).mode & 0o777;
}

describe("permissions API", () => {
  it("sits behind the origin, session and CSRF gates", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const app = await newServer(homeDir);
    const auth = await authenticate(app);
    const read: InjectOptions = { method: "GET", url: "/api/v1/permissions" };
    const writes: InjectOptions[] = [
      {
        method: "POST",
        url: GRANTS_URL,
        payload: { rootPath: root, permissions: ["archive-owned"], confirm: true },
      },
      { method: "DELETE", url: `${GRANTS_URL}/some-grant`, payload: {} },
    ];
    for (const route of [read, ...writes]) {
      const label = `${route.method} ${String(route.url)}`;
      const anonymous = await app.inject(route);
      expect(anonymous.statusCode, label).toBe(401);
      expect(anonymous.json(), label).toMatchObject({ error: "unauthorized" });
      const foreign = await app.inject({
        ...route,
        headers: { ...auth, origin: "http://127.0.0.1:1" },
      });
      expect(foreign.statusCode, label).toBe(403);
    }
    for (const route of writes) {
      for (const token of [undefined, "0".repeat(64)]) {
        const headers = {
          cookie: auth.cookie,
          ...(token === undefined ? {} : { "x-agent-skill-hub-csrf": token }),
        };
        const forged = await app.inject({ ...route, headers });
        expect(forged.statusCode, route.method).toBe(403);
        expect(forged.json(), route.method).toMatchObject({ error: "invalid-csrf" });
      }
    }
    expect(await exists(permissionsFile)).toBe(false);
  });

  it("starts out empty, without creating a file", async () => {
    const { homeDir, permissionsFile } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    expect(await list(inject)).toEqual(EMPTY);
    expect(await exists(permissionsFile)).toBe(false);
  });

  it("grants on a narrow directory and lists it", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const response = await postGrant(inject, {
      rootPath: root,
      permissions: ["restore-owned", "archive-owned", "archive-owned"],
      note: "  cleanup  ",
      confirm: true,
    });
    expect(response.statusCode).toBe(201);
    const { policyVersion, grant } = response.json<PermissionGrantResponse>();
    expect(policyVersion).toBe(1);
    expect(grant).toEqual({
      id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,128}$/),
      rootPath: root,
      realPath: root,
      liveRealPath: root,
      exists: true,
      repointed: false,
      permissions: ["archive-owned", "restore-owned"],
      grantedAt: expect.any(String),
      note: "cleanup",
    });
    expect(await list(inject)).toEqual({ ...EMPTY, policyVersion: 1, grants: [grant] });
    if (isPosix) {
      expect(await modeOf(permissionsFile)).toBe(0o600);
    }
  });

  it("refuses bodies that are unconfirmed or malformed", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const valid = { rootPath: root, permissions: ["archive-owned"], confirm: true };
    const bodies: object[] = [
      {},
      { ...valid, confirm: undefined },
      { ...valid, confirm: false },
      { ...valid, confirm: "true" },
      { ...valid, rootPath: "" },
      { ...valid, rootPath: `/${"a".repeat(1024)}` },
      { ...valid, permissions: [] },
      { ...valid, permissions: ["root"] },
      { ...valid, permissions: Array.from({ length: 17 }, () => "scan") },
      { ...valid, note: "x".repeat(257) },
      { ...valid, homeDir: "/nowhere" },
    ];
    for (const body of bodies) {
      const response = await postGrant(inject, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.json(), JSON.stringify(body)).toMatchObject({ error: "invalid-body" });
    }
    expect(await exists(permissionsFile)).toBe(false);
  });

  it("refuses roots that are too broad or unusable", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const file = path.join(homeDir, "file.txt");
    await fs.writeFile(file, "x", "utf8");
    const cases: [rootPath: string, error: string][] = [
      [homeDir, "root-too-broad"],
      [path.dirname(homeDir), "root-too-broad"],
      [path.parse(homeDir).root, "root-too-broad"],
      [path.join(homeDir, "missing"), "path-not-found"],
      [file, "not-a-directory"],
      [".agents/skills", "not-absolute"],
      [`${root}${path.sep}..`, "invalid-path"],
      [`${root}\0`, "invalid-path"],
      ["  ", "invalid-path"],
    ];
    for (const [rootPath, error] of cases) {
      const response = await postGrant(inject, {
        rootPath,
        permissions: ["archive-owned"],
        confirm: true,
      });
      expect(response.statusCode, rootPath).toBe(400);
      expect(response.json(), rootPath).toMatchObject({ error });
    }
    expect(await exists(permissionsFile)).toBe(false);
  });

  it("refuses a second grant for the same real directory", async () => {
    const { homeDir, root } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const { id } = await granted(inject, root);
    const alias = path.join(homeDir, "alias");
    await fs.symlink(root, alias, isPosix ? "dir" : "junction");
    for (const rootPath of [root, alias]) {
      const again = await postGrant(inject, { rootPath, permissions: ["scan"], confirm: true });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({
        error: "duplicate-grant",
        message: expect.stringContaining(id),
      });
    }
    expect(await list(inject)).toMatchObject({ policyVersion: 1, grants: [{ id }] });
  });

  it("answers 404 for unknown grants and 400 for a revocation with a body", async () => {
    const { homeDir, root } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const { id } = await granted(inject, root);
    for (const unknown of ["unknown", "..%2F..%2Fconfig", "some.grant", `${id}%00`]) {
      const response = await revoke(inject, unknown);
      expect(response.statusCode, unknown).toBe(404);
    }
    const withBody = await revoke(inject, id, { path: root });
    expect(withBody.statusCode).toBe(400);
    expect(withBody.json()).toMatchObject({ error: "invalid-body" });
    expect(await list(inject)).toMatchObject({ policyVersion: 1, grants: [{ id }] });
  });

  it("covers a whole operation, from the grant to its revocation", async () => {
    const { homeDir, root } = await newHome();
    const skillDir = await addSkill(homeDir, ".agents/skills", "demo");
    const inject = await authedInject(await newServer(homeDir));
    const post = (url: string, payload: object = {}) =>
      inject({ method: "POST", url: `/api/v1/${url}`, payload });
    const planArchive = async () => {
      await post("scans");
      const scanned = await inject({ method: "GET", url: "/api/v1/instances" });
      const target = scanned
        .json<InstancesResponse>()
        .instances.find((entry) => entry.lexicalPath === skillDir);
      expect(target).toBeDefined();
      const planned = await post("operations/plan", {
        kind: "archive",
        selectedInstanceIds: [target!.id],
      });
      expect(planned.statusCode).toBe(201);
      return planned.json<OperationPlanResponse>().plan;
    };
    const applying = (plan: OperationPlanResponse["plan"]) =>
      post("operations/apply", {
        planId: plan.planId,
        expectedPlanDigest: plan.planDigest,
        confirm: true,
      });
    const needsGrant = [expect.stringContaining("needs archive-owned")];
    expect((await planArchive()).blockers).toEqual(needsGrant);

    const response = await postGrant(inject, {
      rootPath: root,
      permissions: ["archive-owned", "restore-owned"],
      confirm: true,
    });
    const { grant } = response.json<PermissionGrantResponse>();
    const plan = await planArchive();
    expect(plan).toMatchObject({ blockers: [], policyVersion: 1 });
    const applied = await applying(plan);
    expect(applied.statusCode).toBe(200);
    const { operationId, journal } = applied.json<OperationExecutionResult>();
    expect(await exists(skillDir)).toBe(false);

    const rollback = `operations/${operationId}/rollback`;
    for (const body of [{}, { confirm: false }]) {
      const unconfirmed = await post(rollback, body);
      expect(unconfirmed.statusCode).toBe(400);
      expect(unconfirmed.json()).toMatchObject({ error: "invalid-body" });
    }
    expect(await exists(skillDir)).toBe(false);
    const journaled = await inject({ method: "GET", url: "/api/v1/operations/journal" });
    expect(journaled.json<OperationJournalResponse>().records).toEqual([journal]);
    const rolledBack = await post(rollback, { confirm: true });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json()).toMatchObject({ state: "ROLLED_BACK" });
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);

    // A revocation also stops what was planned while the grant still held.
    const stale = await planArchive();
    expect(stale.blockers).toEqual([]);
    const revoked = await revoke(inject, grant.id);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({ policyVersion: 2 });
    expect(await list(inject)).toEqual({ ...EMPTY, policyVersion: 2 });
    expect((await revoke(inject, grant.id)).statusCode).toBe(404);
    expect((await applying(stale)).statusCode).toBe(409);
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);
    expect((await planArchive()).blockers).toEqual(needsGrant);
  });

  it("reports a corrupted file, keeps a backup and accepts new grants", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    await granted(inject, root);
    await fs.writeFile(permissionsFile, "{ torn", "utf8");
    expect(await list(inject)).toEqual({ ...EMPTY, recoveredFromCorruption: true });
    const backups = (await fs.readdir(path.dirname(permissionsFile))).filter((name) =>
      name.startsWith("permissions.json.corrupt-"),
    );
    expect(backups).toHaveLength(1);
    const { id } = await granted(inject, root);
    expect(await list(inject)).toMatchObject({
      policyVersion: 1,
      grants: [{ id }],
      recoveredFromCorruption: false,
    });
  });

  it("reports grants whose path is gone or leads elsewhere", async () => {
    const { homeDir } = await newHome();
    const inject = await authedInject(await newServer(homeDir));
    const [first, second] = [
      await makeDir(homeDir, "store/first"),
      await makeDir(homeDir, "store/second"),
    ];
    const link = path.join(homeDir, "link");
    const linkType = isPosix ? "dir" : "junction";
    await fs.symlink(first, link, linkType);
    const grant = await granted(inject, link);
    expect(grant).toMatchObject({ rootPath: link, realPath: first, repointed: false });

    await fs.unlink(link);
    const gone = { ...grant, liveRealPath: null, exists: false };
    expect((await list(inject)).grants).toEqual([gone]);
    await fs.symlink(second, link, linkType);
    const repointed = { ...grant, liveRealPath: second, exists: true, repointed: true };
    expect((await list(inject)).grants).toEqual([repointed]);
  });

  it("answers 409 while another process changes the permissions", async () => {
    const { homeDir, root, permissionsFile } = await newHome();
    const app = fastify();
    servers.push(app);
    registerPermissionRoutes(app, {
      permissions: new PermissionPolicyStore(permissionsFile, {
        homeDir,
        lock: { timeoutMs: 20, retryIntervalMs: 5 },
      }),
    });
    await withFileLock(`${permissionsFile}.lock`, async () => {
      const busy = await postGrant((opts) => app.inject(opts), {
        rootPath: root,
        permissions: ["archive-owned"],
        confirm: true,
      });
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toMatchObject({ error: "permissions-busy" });
    });
    expect(await exists(permissionsFile)).toBe(false);
  });

  it("answers 503 when the server has no permission store", async () => {
    const app = fastify();
    servers.push(app);
    registerPermissionRoutes(app, {});
    const responses = [
      await app.inject({ method: "GET", url: "/api/v1/permissions" }),
      await app.inject({ method: "POST", url: GRANTS_URL, payload: {} }),
      await app.inject({ method: "DELETE", url: `${GRANTS_URL}/some-grant` }),
    ];
    for (const response of responses) {
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: "permissions-unavailable" });
    }
  });
});

// Every test has a home of its own and mostly waits for processes to start.
describe("permission commands of the CLI", { concurrent: true, timeout: 60_000 }, () => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

  /** Cleaned up by the test itself: `afterEach` would hit homes still in use. */
  async function withHome(
    run: (home: Awaited<ReturnType<typeof newHome>>) => Promise<void>,
  ): Promise<void> {
    const { homeDir, cleanup } = await makeTmpHome();
    try {
      await run({
        homeDir,
        root: await makeDir(homeDir, ".agents/skills"),
        permissionsFile: createAppContext({ homeDir }).permissionsFile,
      });
    } finally {
      await cleanup();
    }
  }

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

  it("grants, lists and revokes, on the same file as the API", async () => {
    await withHome(async ({ homeDir, root, permissionsFile }) => {
      const app = await buildServer({ context: createAppContext({ homeDir }) });
      try {
        const inject = await authedInject(app);
        const grantArgs = ["permissions", "grant", "--root", root];
        const added = await cli(
          homeDir,
          ...grantArgs,
          ...["--permission", "restore-owned", "--permission", "archive-owned"],
          ...["--note", "clean up", "--confirm"],
        );
        expect(added).toMatchObject({ code: 0, stderr: "" });
        const { policyVersion, grants } = await list(inject);
        expect(policyVersion).toBe(1);
        const [grant] = grants;
        expect(grant).toMatchObject({
          rootPath: root,
          permissions: ["archive-owned", "restore-owned"],
          note: "clean up",
        });
        for (const part of [grant!.id, root, "archive-owned, restore-owned", "policyVersion: 1"]) {
          expect(added.stdout).toContain(part);
        }
        if (isPosix) {
          expect(await modeOf(permissionsFile)).toBe(0o600);
        }

        const [listed, duplicate] = await Promise.all([
          cli(homeDir, "permissions", "list"),
          cli(homeDir, ...grantArgs, "--permission", "scan", "--confirm"),
        ]);
        expect(listed).toMatchObject({ code: 0, stderr: "" });
        for (const part of ["policyVersion: 1", grant!.id, root, "exists: yes, repointed: no"]) {
          expect(listed.stdout).toContain(part);
        }
        expect(duplicate).toMatchObject({ code: 1, stdout: "" });
        expect(duplicate.stderr).toContain(grant!.id);

        const revoked = await cli(homeDir, "permissions", "revoke", grant!.id, "--confirm");
        expect(revoked).toMatchObject({ code: 0, stderr: "" });
        expect(revoked.stdout).toContain(`revoked ${grant!.id}`);
        expect(revoked.stdout).toContain("policyVersion: 2");
        expect(await list(inject)).toEqual({ ...EMPTY, policyVersion: 2 });
      } finally {
        await app.close();
      }
    });
  });

  it("changes nothing without --confirm or with unusable arguments", async () => {
    await withHome(async ({ homeDir, root, permissionsFile }) => {
      const grant = ["permissions", "grant"];
      const onRoot = ["--root", root];
      const archive = ["--permission", "archive-owned"];
      const cases: [args: string[], message: string][] = [
        [[...grant, ...onRoot, ...archive], "--confirm"],
        [[...grant, ...archive, "--confirm"], "--root"],
        [[...grant, ...onRoot, "--confirm"], "--permission"],
        [[...grant, ...onRoot, "--permission", "root", "--confirm"], "must be one of"],
        [[...grant, ...onRoot, ...archive, "--note", "x".repeat(257), "--confirm"], "--note"],
        [[...grant, "--root", homeDir, ...archive, "--confirm"], "narrower directory"],
        [["permissions", "revoke", "some-grant"], "--confirm"],
        [["permissions", "revoke", "--confirm"], "exactly one grant id"],
        [["permissions", "revoke", "some-grant", "--confirm"], "no such permission grant"],
        [["permissions", "delete"], "list, grant, revoke"],
        [["rollback", "op-unknown"], "--confirm"],
      ];
      const results = await Promise.all(cases.map(([args]) => cli(homeDir, ...args)));
      for (const [index, [args, message]] of cases.entries()) {
        const label = args.join(" ");
        expect(results[index], label).toMatchObject({ code: 1, stdout: "" });
        expect(results[index]!.stderr, label).toContain(message);
        // One line for the user, not a stack trace.
        expect(results[index]!.stderr.trim().split("\n"), label).toHaveLength(1);
      }
      expect(await exists(permissionsFile)).toBe(false);
      expect(await exists(createAppContext({ homeDir }).journalDir)).toBe(false);
    });
  });

  it("keeps a grant when its revocation is not confirmed", async () => {
    await withHome(async ({ homeDir, root, permissionsFile }) => {
      const store = new PermissionPolicyStore(permissionsFile, { homeDir });
      const { grant } = await store.grant({ rootPath: root, permissions: ["archive-owned"] });
      const refused = await cli(homeDir, "permissions", "revoke", grant.id);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toContain("--confirm");
      expect((await store.load()).policy).toMatchObject({ policyVersion: 1, grants: [grant] });
    });
  });

  it("warns about a corrupted file", async () => {
    await withHome(async ({ homeDir, permissionsFile }) => {
      await makeDir(homeDir, ".agent-skill-hub");
      await fs.writeFile(permissionsFile, "{ torn", "utf8");
      const listed = await cli(homeDir, "permissions", "list");
      expect(listed.code).toBe(0);
      expect(listed.stderr).toContain("permissions.json was corrupted");
      expect(listed.stdout).toContain("policyVersion: 0");
      expect(listed.stdout).toContain("no permissions are granted");
    });
  });

  it.skipIf(!isPosix)("shows repointed roots and escapes control characters", async () => {
    await withHome(async ({ homeDir }) => {
      const name = "a\npolicyVersion: 99\u001b[2K\u202eb";
      const escaped = "a\\u000apolicyVersion: 99\\u001b[2K\\u202eb";
      const [first, second] = [
        await makeDir(homeDir, `store/${name}`),
        await makeDir(homeDir, "store/second"),
      ];
      const link = path.join(homeDir, "link");
      await fs.symlink(first, link);
      const added = await cli(
        homeDir,
        ...["permissions", "grant", "--root", link, "--permission", "archive-owned"],
        ...["--note", name, "--confirm"],
      );
      expect(added).toMatchObject({ code: 0, stderr: "" });
      await fs.unlink(link);
      await fs.symlink(second, link);
      const listed = await cli(homeDir, "permissions", "list");
      expect(listed).toMatchObject({ code: 0, stderr: "" });
      expect(listed.stdout).toContain("exists: yes, repointed: yes");
      expect(listed.stdout).toContain(second);
      for (const { stdout } of [added, listed]) {
        expect(stdout).toContain(`real path: ${path.join(homeDir, "store", escaped)}`);
        expect(stdout).toContain(`note: ${escaped}`);
        // eslint-disable-next-line no-control-regex
        expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
        expect(stdout).not.toMatch(/^policyVersion: 99/m);
      }
    });
  });
});
