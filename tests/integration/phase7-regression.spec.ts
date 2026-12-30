import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { diffSnapshots } from "../../src/core/diff/snapshots.js";
import { computeTreeDigest } from "../../src/core/identity/tree-digest.js";
import {
  computePlanDigest,
  OperationJournal,
  OperationService,
  preflightPlan,
  type OperationServiceDeps,
  type PreflightResult,
} from "../../src/core/operations/index.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PermissionPolicyStore } from "../../src/core/policy/permissions.js";
import { generatePrompt } from "../../src/core/prompt-engine/generate.js";
import { DEFAULT_MAX_TREE_ENTRIES } from "../../src/core/scanner/collect.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { ApprovedRootStore } from "../../src/core/storage/approved-roots.js";
import { FileLockTimeoutError } from "../../src/core/storage/atomic.js";
import { ConfigStore } from "../../src/core/storage/config-store.js";
import { ProjectsManager } from "../../src/core/storage/projects.js";
import { buildServer } from "../../src/server/app.js";
import {
  registerOperationRoutes,
  type OperationJournalResponse,
  type OperationPlanResponse,
} from "../../src/server/routes/operations.js";
import type { ApprovedRootResponse } from "../../src/shared/contracts/approved-roots.js";
import type {
  OperationExecutionResult,
  OperationKind,
  OperationPermission,
  OperationPlan,
} from "../../src/shared/contracts/operations.js";
import type {
  PlatformDetailResponse,
  PlatformsResponse,
} from "../../src/shared/contracts/platforms.js";
import type {
  GeneratedPrompt,
  PromptAction,
  PromptHistoryResponse,
} from "../../src/shared/contracts/prompts.js";
import type {
  InstancesResponse,
  ProjectsResponse,
  ScanSnapshot,
  SkillVariantsResponse,
} from "../../src/shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../src/shared/contracts/skills.js";
import { authenticate, type AuthedHeaders, type Inject } from "../helpers/session.js";
import { addSkill, makeDir, makeTmpHome } from "../helpers/tmp-home.js";

/**
 * End-to-end regression matrix for Phase 7 (Astra §4.3). Every test runs the
 * real scanner, stores, planner, preflight, executor or server on throwaway
 * home directories. The numbers follow the scenario list of the W8 brief.
 */

const isPosix = process.platform !== "win32";
/** Mode bits do not restrict root, so permission tests prove nothing there. */
const honorsModeBits = isPosix && process.getuid?.() !== 0;

const MUTATIONS: OperationPermission[] = ["unlink-owned", "archive-owned", "restore-owned"];

/**
 * Every test has a home of its own and mostly waits for the disk, so they run
 * side by side. Only the tests that mock the shared `fs` module must not.
 */
const PARALLEL = { concurrent: true, timeout: 20_000 };

const cleanups: (() => unknown)[] = [];

// Not after each test: others may still be running on their homes. In reverse,
// so a server is closed before its home is removed.
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
});

async function newDir(): Promise<string> {
  const home = await makeTmpHome("agent-skill-hub-phase7-");
  cleanups.push(home.cleanup);
  return home.homeDir;
}

/** The core stack on one home, with every store reading its real file. */
interface Hub {
  homeDir: string;
  context: AppContext;
  projects: ProjectsManager;
  approvedRoots: ApprovedRootStore;
  journal: OperationJournal;
  scan: () => Promise<ScanSnapshot>;
  /** Replaces all grants. */
  grant: (permissions: OperationPermission[], ...rootPaths: string[]) => Promise<void>;
  service: (over?: Partial<OperationServiceDeps>) => OperationService;
  /** Scans, then plans for the instances at these paths. The plan may be blocked. */
  plan: (kind: OperationKind, ...lexicalPaths: string[]) => Promise<OperationPlan>;
  planRestore: (operationId: string) => Promise<OperationPlan>;
  preflight: (plan: OperationPlan) => Promise<PreflightResult>;
  /** Applies with the plan's own digest, as a user who confirmed it would. */
  apply: (
    plan: OperationPlan,
    over?: Partial<OperationServiceDeps>,
  ) => Promise<OperationExecutionResult>;
}

async function newHub(existingHome?: string): Promise<Hub> {
  const homeDir = existingHome ?? (await newDir());
  const context = createAppContext({ homeDir });
  const configStore = new ConfigStore(context.configFile);
  const projects = new ProjectsManager(configStore, (await configStore.load()).config, context.os);
  const approvedRoots = new ApprovedRootStore(context.approvedRootsFile, homeDir, context.os);
  await approvedRoots.load();
  const permissions = new PermissionPolicyStore(context.permissionsFile);
  const journal = new OperationJournal(context);
  // Kept across scans, since a stale cache must never hide a change.
  const cache = new SkillMdCache(null);

  let snapshot: ScanSnapshot | null = null;
  const scan = async (): Promise<ScanSnapshot> => {
    snapshot = await runScan({
      context,
      platformDefs: loadBuiltinPlatforms(),
      projects: projects.list(),
      approvedRoots: approvedRoots.list(),
      cache,
    });
    return snapshot;
  };
  const service: Hub["service"] = (over = {}) =>
    new OperationService({
      context,
      journal,
      permissions,
      projects,
      approvedRoots,
      getSnapshot: () => snapshot,
      ...over,
    });
  return {
    homeDir,
    context,
    projects,
    approvedRoots,
    journal,
    scan,
    grant: async (granted, ...rootPaths) => {
      const { policy } = await permissions.load();
      await permissions.save({
        schemaVersion: 1,
        policyVersion: policy.policyVersion + 1,
        grants: rootPaths.map((rootPath) => ({
          id: rootPath,
          rootPath,
          realPath: rootPath,
          permissions: granted,
          grantedAt: "2026-12-30T00:00:00.000Z",
        })),
      });
    },
    service,
    plan: async (kind, ...lexicalPaths) => {
      const scanned = await scan();
      return service().plan({
        kind,
        selectedInstanceIds: lexicalPaths.map((entry) => instanceAt(scanned, entry).id),
      });
    },
    planRestore: async (operationId) => {
      await scan();
      return service().plan({ kind: "restore", restoreOperationId: operationId });
    },
    preflight: async (plan) =>
      preflightPlan({
        plan,
        expectedPlanDigest: plan.planDigest,
        policy: (await permissions.load()).policy,
        homeDir,
        projectPaths: projects.list().map((project) => project.path),
        approvedRootPaths: approvedRoots.list().map((root) => root.path),
        projects: projects.list(),
        approvedRoots: approvedRoots.list(),
        archiveDir: context.archiveDir,
      }),
    apply: (plan, over) =>
      service(over).apply({ plan, expectedPlanDigest: plan.planDigest, confirm: true }),
  };
}

interface TestServer {
  app: FastifyInstance;
  auth: AuthedHeaders;
  /** Sends a request as the authenticated browser session. */
  inject: Inject;
  get: <T>(url: string) => Promise<T>;
  post: (url: string, payload?: object) => ReturnType<Inject>;
  /** Scans, then returns what `GET /api/v1/instances` lists. */
  scan: () => Promise<InstancesResponse>;
}

async function newServer(homeDir: string): Promise<TestServer> {
  const app = await buildServer({ context: createAppContext({ homeDir }) });
  cleanups.push(() => app.close());
  const auth = await authenticate(app);
  const inject: Inject = (opts) => app.inject({ ...opts, headers: auth });
  const post: TestServer["post"] = (url, payload = {}) => inject({ method: "POST", url, payload });
  const get = async <T>(url: string): Promise<T> => {
    const response = await inject({ method: "GET", url });
    expect(response.statusCode, `GET ${url}`).toBe(200);
    return response.json<T>();
  };
  return {
    app,
    auth,
    inject,
    get,
    post,
    scan: async () => {
      expect((await post("/api/v1/scans")).statusCode).toBe(201);
      return get<InstancesResponse>("/api/v1/instances");
    },
  };
}

function instanceAt(
  { instances }: { instances: readonly SkillInstanceDto[] },
  lexicalPath: string,
): SkillInstanceDto {
  const instance = instances.find((entry) => entry.lexicalPath === lexicalPath);
  expect(instance, `not scanned: ${lexicalPath}`).toBeDefined();
  return instance!;
}

function ruleIds(instance: SkillInstanceDto): (string | undefined)[] {
  return instance.issues.map((issue) => issue.ruleId);
}

function errorCodes(result: OperationExecutionResult): string[] {
  return result.errors.map((error) => error.code);
}

async function write(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function exists(entryPath: string): Promise<boolean> {
  return fs.lstat(entryPath).then(
    () => true,
    () => false,
  );
}

/**
 * Every entry below `dir` with its content or link target. Unlike a tree
 * digest it leaves nothing out, so it also proves that ignored files survive.
 */
async function contentsOf(dir: string): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    const entryPath = path.join(entry.parentPath, entry.name);
    contents[path.relative(dir, entryPath)] = entry.isSymbolicLink()
      ? `-> ${await fs.readlink(entryPath)}`
      : entry.isDirectory()
        ? "<dir>"
        : await fs.readFile(entryPath, "utf8");
  }
  return contents;
}

const FIXED_TIME = new Date("2026-01-02T03:04:05.000Z");

/** Writes a file whose mtime never reveals when, or whether, it was changed. */
async function writeAtFixedTime(filePath: string, content: string): Promise<void> {
  await write(filePath, content);
  await fs.utimes(filePath, FIXED_TIME, FIXED_TIME);
}

/** Drops all blockers and signs the plan again, as anyone who can edit a plan file could. */
function forge(plan: OperationPlan, change: Partial<OperationPlan> = {}): OperationPlan {
  const altered = { ...plan, blockers: [], ...change };
  return { ...altered, planDigest: computePlanDigest(altered) };
}

function promptFor(
  hub: Hub,
  snapshot: ScanSnapshot,
  lexicalPath: string,
  action: PromptAction,
): GeneratedPrompt {
  const instance = instanceAt(snapshot, lexicalPath);
  return generatePrompt({
    snapshot,
    request: {
      action,
      targetVariantId: instance.variantId,
      selectedInstanceIds: [instance.id],
      selectedPlatformIds: [],
      mode: "safe",
      agentFlavor: "generic",
      saveHistory: false,
    },
    configDir: hub.context.configDir,
    platforms: loadBuiltinPlatforms(),
  });
}

describe("content changes the fast fingerprint cannot see", PARALLEL, () => {
  it("1: tells an equal-size script with a preserved mtime apart", async () => {
    const hub = await newHub();
    const copies = [
      await addSkill(hub.homeDir, ".claude/skills", "demo"),
      await addSkill(hub.homeDir, ".codex/skills", "demo"),
    ] as const;
    for (const copy of copies) {
      await writeAtFixedTime(path.join(copy, "run.sh"), "echo one\n");
    }
    const [changed, untouched] = copies;
    const before = await hub.scan();
    expect(instanceAt(before, changed).treeDigest).toEqual(expect.any(String));
    expect(instanceAt(before, changed).treeDigest).toBe(instanceAt(before, untouched).treeDigest);
    for (const copy of copies) {
      expect(ruleIds(instanceAt(before, copy))).toContain("H005");
      expect(ruleIds(instanceAt(before, copy))).not.toContain("H006");
    }

    const script = path.join(changed, "run.sh");
    const statsBefore = await fs.stat(script);
    await writeAtFixedTime(script, "echo two\n");
    const statsAfter = await fs.stat(script);
    expect([statsAfter.size, statsAfter.mtimeMs]).toEqual([statsBefore.size, statsBefore.mtimeMs]);

    const after = await hub.scan();
    // The variant id covers paths and sizes only, which is what makes this case hard.
    expect(instanceAt(after, changed).variantId).toBe(instanceAt(before, changed).variantId);
    expect(instanceAt(after, changed).treeDigest).toEqual(expect.any(String));
    expect(instanceAt(after, changed).treeDigest).not.toBe(instanceAt(before, changed).treeDigest);
    expect(instanceAt(after, untouched).treeDigest).toBe(instanceAt(before, untouched).treeDigest);
    for (const copy of copies) {
      expect(ruleIds(instanceAt(after, copy))).toContain("H006");
      expect(ruleIds(instanceAt(after, copy))).not.toContain("H005");
    }
    const diff = diffSnapshots(before, after);
    expect(diff.modified.map(({ after: ref, fields }) => [ref.path, fields])).toEqual([
      [changed, ["files"]],
    ]);
  });

  it.each([
    ["content", "B"],
    ["size", "longer"],
  ])(
    "2: notices a changed %s of file #515, beyond the listing cap",
    async (_label, replacement) => {
      const hub = await newHub();
      const skillDir = await addSkill(hub.homeDir, ".claude/skills", "big");
      const names = Array.from(
        { length: 520 },
        (_, index) => `file-${String(index + 1).padStart(4, "0")}`,
      );
      await Promise.all(names.map((name) => writeAtFixedTime(path.join(skillDir, name), "A")));
      await hub.grant(MUTATIONS, path.dirname(skillDir));

      const plan = await hub.plan("archive", skillDir);
      expect(plan.blockers).toEqual([]);
      const before = await hub.scan();
      const target = "file-0515";
      const listed = before.trees[instanceAt(before, skillDir).id]!.map((entry) => entry.path);
      expect(listed).toHaveLength(DEFAULT_MAX_TREE_ENTRIES);
      expect(listed).not.toContain(target);
      expect(instanceAt(before, skillDir)).toMatchObject({
        treeTruncated: true,
        contentComplete: true,
        treeDigest: (await computeTreeDigest(skillDir)).digest,
      });

      await writeAtFixedTime(path.join(skillDir, target), replacement);
      const after = await hub.scan();
      expect(instanceAt(after, skillDir).variantId).toBe(instanceAt(before, skillDir).variantId);
      expect(instanceAt(after, skillDir)).toMatchObject({
        contentComplete: true,
        treeDigest: (await computeTreeDigest(skillDir)).digest,
      });
      expect(instanceAt(after, skillDir).treeDigest).not.toBe(
        instanceAt(before, skillDir).treeDigest,
      );
      expect(diffSnapshots(before, after).modified.map(({ fields }) => fields)).toEqual([
        ["files"],
      ]);

      // A plan confirmed before the change must not archive the new content.
      expect(errorCodes(await hub.apply(plan))).toEqual(["content-changed"]);
      expect(await exists(path.join(skillDir, target))).toBe(true);
    },
  );
});

describe.skipIf(!isPosix)("3: reverse symlink dependencies", PARALLEL, () => {
  it("reports the link's platform when only the real directory is selected", async () => {
    const hub = await newHub();
    const demo = await addSkill(hub.homeDir, ".agents/skills", "demo");
    const linkPath = path.join(await makeDir(hub.homeDir, ".claude/skills"), "demo");
    await fs.symlink(demo, linkPath);
    await hub.grant(MUTATIONS, path.dirname(demo), path.dirname(linkPath));

    const plan = await hub.plan("archive", demo);
    const snapshot = await hub.scan();
    const linkId = instanceAt(snapshot, linkPath).id;
    expect(plan.blockers).toEqual([]);
    expect(plan.riskLevel).toBe("high");
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.affectedPlatformIds).toContain("claude-code");
    expect(plan.items[0]?.affectedInstanceIds).toContain(linkId);
    expect(plan.warnings.join("\n")).toContain(linkPath);

    const prompt = promptFor(hub, snapshot, demo, "archive");
    expect(prompt.riskLevel).toBe("high");
    expect(prompt.affectedPlatforms).toContain("claude-code");
    expect(prompt.affectedPaths).toContain(linkPath);
    expect(prompt.indirectAffectedInstanceIds).toEqual([linkId]);
    expect(prompt.prompt).toContain(linkPath);
  });

  it("raises the risk because of the link alone", async () => {
    // `.codex/skills` belongs to one platform, so no shared root masks the cause.
    const hub = await newHub();
    const solo = await addSkill(hub.homeDir, ".codex/skills", "solo");
    const claudeRoot = await makeDir(hub.homeDir, ".claude/skills");
    await hub.grant(MUTATIONS, path.dirname(solo));
    expect((await hub.plan("archive", solo)).riskLevel).toBe("medium");
    expect(promptFor(hub, await hub.scan(), solo, "archive").riskLevel).toBe("medium");

    await fs.symlink(solo, path.join(claudeRoot, "solo"));
    const plan = await hub.plan("archive", solo);
    expect(plan.riskLevel).toBe("high");
    expect(plan.items[0]?.affectedPlatformIds).toEqual(["claude-code", "codex"]);
    const prompt = promptFor(hub, await hub.scan(), solo, "archive");
    expect(prompt.riskLevel).toBe("high");
    expect(prompt.affectedPlatforms).toEqual(["claude-code", "codex"]);
  });

  it("unlinks the link without touching the real directory", async () => {
    const hub = await newHub();
    const demo = await addSkill(hub.homeDir, ".agents/skills", "demo");
    const linkPath = path.join(await makeDir(hub.homeDir, ".claude/skills"), "demo");
    await fs.symlink(demo, linkPath);
    await hub.grant(["unlink-owned"], path.dirname(linkPath));
    const [contents, stats] = [await contentsOf(demo), await fs.stat(demo)];

    const plan = await hub.plan("unlink-symlink", linkPath);
    expect(plan.blockers).toEqual([]);
    const result = await hub.apply(plan);
    expect(result).toMatchObject({ state: "COMMITTED", changedPaths: [linkPath] });
    expect(await exists(linkPath)).toBe(false);
    expect(await contentsOf(demo)).toEqual(contents);
    const { ino, mtimeMs, ctimeMs } = await fs.stat(demo);
    expect({ ino, mtimeMs, ctimeMs }).toEqual({
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
    });
  });
});

describe("4: ownership and permission gates", PARALLEL, () => {
  it.each([
    ["a plugin directory", ".claude/skills/plugins/pack", "plugin-managed"],
    ["Codex's bundled skills", ".codex/skills/.system", "vendor-managed"],
  ])("never archives %s, whatever is granted", async (_label, rootRel, ownership) => {
    const hub = await newHub();
    const managed = await addSkill(hub.homeDir, rootRel, "managed");
    const skillsRoot = path.join(hub.homeDir, ...rootRel.split("/").slice(0, 2));
    await hub.grant(MUTATIONS, skillsRoot, path.dirname(managed), managed);
    const contents = await contentsOf(managed);

    const plan = await hub.plan("archive", managed);
    expect(plan.items[0]?.target).toMatchObject({ ownership, writeAuthority: "protected" });
    expect(plan.blockers).toEqual([expect.stringContaining("managed by a plugin, vendor")]);
    expect(errorCodes(await hub.apply(plan))).toEqual(["plan-has-blockers"]);

    // Neither an honest nor a false claim about ownership gets past the live checks.
    const [item] = plan.items;
    const claims = [
      {},
      { ownership: "local-unmanaged", writeAuthority: "writable" } as const,
      { ownership: "hub-managed", writeAuthority: "writable" } as const,
    ];
    for (const claim of claims) {
      const forged = forge(plan, {
        items: [{ ...item!, target: { ...item!.target, ...claim } }],
      });
      const result = await hub.apply(forged);
      expect(result.state).toBe("FAILED");
      expect(errorCodes(result), JSON.stringify(claim)).toEqual(["ownership-changed"]);
    }
    expect(await contentsOf(managed)).toEqual(contents);
    expect(await hub.journal.list()).toEqual([]);
  });

  it.runIf(honorsModeBits)("never archives a read-only directory", async () => {
    const hub = await newHub();
    const locked = await addSkill(hub.homeDir, ".claude/skills", "locked");
    await hub.grant(MUTATIONS, path.dirname(locked));
    cleanups.push(() => fs.chmod(locked, 0o755));

    // Read-only only after planning: the live probe has to notice.
    const stale = await hub.plan("archive", locked);
    expect(stale.blockers).toEqual([]);
    await fs.chmod(locked, 0o555);
    expect(errorCodes(await hub.apply(stale))).toEqual(["ownership-changed"]);

    const plan = await hub.plan("archive", locked);
    expect(plan.items[0]?.target.writeAuthority).toBe("read-only");
    expect(plan.blockers).toEqual([expect.stringContaining("read-only")]);
    expect(errorCodes(await hub.apply(plan))).toEqual(["plan-has-blockers"]);
    expect(errorCodes(await hub.apply(forge(plan)))).toEqual(["ownership-changed"]);
    expect(await exists(path.join(locked, "SKILL.md"))).toBe(true);
    expect(await hub.journal.list()).toEqual([]);
  });

  it.skipIf(!isPosix).each<[string, OperationPermission[]]>([
    ["a read grant on the home directory", ["scan", "read-content"]],
    ["an over-broad mutation grant on the home directory", MUTATIONS],
  ])("never derives a mutation from %s", async (_label, homePermissions) => {
    const hub = await newHub();
    const demo = await addSkill(hub.homeDir, ".agents/skills", "demo");
    const gone = await addSkill(hub.homeDir, ".agents/skills", "gone");
    const linkPath = path.join(await makeDir(hub.homeDir, ".claude/skills"), "demo");
    await fs.symlink(demo, linkPath);
    await hub.grant(MUTATIONS, path.dirname(gone));
    const archived = await hub.apply(await hub.plan("archive", gone));
    expect(archived.state).toBe("COMMITTED");

    await hub.grant(homePermissions, hub.homeDir);
    const before = await contentsOf(hub.homeDir);
    const plans: [OperationPermission, OperationPlan][] = [
      ["archive-owned", await hub.plan("archive", demo)],
      ["unlink-owned", await hub.plan("unlink-symlink", linkPath)],
      ["restore-owned", await hub.planRestore(archived.operationId)],
    ];
    for (const [permission, plan] of plans) {
      expect(plan.blockers).toEqual([expect.stringContaining(`needs ${permission}`)]);
      expect(errorCodes(await hub.apply(plan))).toEqual(["plan-has-blockers"]);
      expect(errorCodes(await hub.apply(forge(plan))), permission).toEqual(["permission-denied"]);
    }
    expect(await contentsOf(hub.homeDir)).toEqual(before);
  });
});

describe("5: a user's own directory below one named plugins", PARALLEL, () => {
  type Approval = "project" | "approved root";
  const APPROVALS: Approval[] = ["project", "approved root"];

  /** Approves `<home>/dev/<container>/my-app`, optionally through a link to it. */
  async function approvedApp(approval: Approval, container: string, throughLink = false) {
    const hub = await newHub();
    // Outside the home, since an approved root inside it would add nothing.
    const base = approval === "project" ? hub.homeDir : await newDir();
    const app = await makeDir(base, `dev/${container}/my-app`);
    const real = await addSkill(app, ".claude/skills", "deploy");
    let approvedPath = app;
    if (throughLink) {
      approvedPath = path.join(base, "my-app");
      await fs.symlink(app, approvedPath);
    }
    await (approval === "project" ? hub.projects : hub.approvedRoots).add(approvedPath);
    await hub.grant(MUTATIONS, path.dirname(real));
    return { hub, app, deploy: path.join(approvedPath, ".claude", "skills", "deploy") };
  }

  it.each(APPROVALS)("can be archived and rolled back end to end (%s)", async (approval) => {
    const { hub, deploy } = await approvedApp(approval, "plugins");
    const contents = await contentsOf(deploy);
    const plan = await hub.plan("archive", deploy);
    expect(plan.blockers).toEqual([]);
    expect(plan.items[0]?.target).toMatchObject({
      ownership: "local-unmanaged",
      writeAuthority: "writable",
    });
    expect(await hub.preflight(plan)).toMatchObject({ ok: true, failures: [] });

    const archived = await hub.apply(plan);
    expect(archived).toMatchObject({ state: "COMMITTED", changedPaths: [deploy], errors: [] });
    expect(await exists(deploy)).toBe(false);
    expect((await hub.service().rollback(archived.operationId)).state).toBe("ROLLED_BACK");
    expect(await contentsOf(deploy)).toEqual(contents);
  });

  it.each(APPROVALS)("still protects a plugin directory inside it (%s)", async (approval) => {
    const { hub, app } = await approvedApp(approval, "plugins");
    const nested = await addSkill(app, ".claude/skills/plugins/pack", "vendored");
    const plan = await hub.plan("archive", nested);
    expect(plan.blockers).toEqual([expect.stringContaining("managed by a plugin")]);
  });

  async function archiveAndRestore(approval: Approval, container: string): Promise<void> {
    const { hub, deploy } = await approvedApp(approval, container);
    const archived = await hub.apply(await hub.plan("archive", deploy));
    const plan = await hub.planRestore(archived.operationId);
    expect(plan.blockers).toEqual([]);
    expect((await hub.apply(plan)).state).toBe("COMMITTED");
  }

  async function preflightThroughLink(approval: Approval, container: string): Promise<void> {
    const { hub, deploy } = await approvedApp(approval, container, true);
    const plan = await hub.plan("archive", deploy);
    expect(plan.blockers).toEqual([]);
    expect((await hub.preflight(plan)).failures).toEqual([]);
  }

  // The controls: the same steps work where no parent is named `plugins`, so
  // the expected failures below cannot come from anything else.
  it.each(APPROVALS)("restores elsewhere (%s)", (approval) => archiveAndRestore(approval, "apps"));
  it.skipIf(!isPosix).each(APPROVALS)(
    "passes preflight through a link elsewhere (%s)",
    (approval) => preflightThroughLink(approval, "apps"),
  );

  // BUG (src/core/operations/planner.ts, draftRestore): classifyOwnership is
  // called without approvedRootPath/approvedRootRealPath, so the `plugins`
  // segment above the project makes the restore "plugin-managed". What the Hub
  // archived itself can then only come back through a rollback. Drop `.fails`
  // once fixed.
  it.fails.each(APPROVALS)("can be restored from the archive (%s)", (approval) =>
    archiveAndRestore(approval, "plugins"),
  );

  // BUG (src/core/operations/preflight.ts, ownershipScopeFor): only the path as
  // approved is passed on, not where it really leads. The scan passes both, so
  // an unblocked plan is refused with `ownership-changed`. Drop `.fails` once
  // fixed.
  it.skipIf(!isPosix).fails.each(APPROVALS)(
    "can be archived when it was approved through a link (%s)",
    (approval) => preflightThroughLink(approval, "plugins"),
  );
});

describe("6: files that tools regenerate next to a skill", PARALLEL, () => {
  it("do not block an archive, are moved along and come back", async () => {
    const hub = await newHub();
    const skillDir = await addSkill(hub.homeDir, ".claude/skills", "python-skill");
    await write(path.join(skillDir, "scripts", "run.py"), "print('hi')\n");
    await write(path.join(skillDir, "scripts", "__pycache__", "run.cpython-313.pyc"), "one");
    await write(path.join(skillDir, ".DS_Store"), "finder");
    await hub.grant(MUTATIONS, path.dirname(skillDir));

    const plan = await hub.plan("archive", skillDir);
    expect(plan.blockers).toEqual([]);
    expect(plan.items[0]?.target.treeDigest).toEqual(expect.any(String));
    // Running the script or opening the folder must not make the plan stale.
    await write(path.join(skillDir, "scripts", "__pycache__", "run.cpython-313.pyc"), "changed");
    await write(path.join(skillDir, "scripts", ".DS_Store"), "finder again");
    const contents = await contentsOf(skillDir);
    expect(await hub.preflight(plan)).toMatchObject({ ok: true, failures: [], warnings: [] });

    const archived = await hub.apply(plan);
    expect(archived).toMatchObject({ state: "COMMITTED", errors: [] });
    expect(await exists(skillDir)).toBe(false);
    expect(await contentsOf(plan.items[0]!.backupPath!)).toEqual(contents);

    const restore = await hub.planRestore(archived.operationId);
    expect(restore.blockers).toEqual([]);
    expect((await hub.apply(restore)).state).toBe("COMMITTED");
    expect(await contentsOf(skillDir)).toEqual(contents);
  });
});

describe.skipIf(!isPosix)(
  "7: a global root and a project root sharing one directory",
  PARALLEL,
  () => {
    it.each([
      ["global root links into the project", "project"],
      ["project root links into the home", "global"],
    ])("%s", async (_label, realSide) => {
      const hub = await newHub();
      const project = await makeDir(hub.homeDir, "work/app");
      const globalRoot = path.join(hub.homeDir, ".agents", "skills");
      const projectRoot = path.join(project, ".agents", "skills");
      const [real, alias] =
        realSide === "project" ? [projectRoot, globalRoot] : [globalRoot, projectRoot];
      const demo = await addSkill(real, ".", "demo");
      await fs.mkdir(path.dirname(alias), { recursive: true });
      await fs.symlink(real, alias);
      const { id: projectId } = await hub.projects.add(project);

      const snapshot = await hub.scan();
      expect(snapshot.instances.map((instance) => instance.lexicalPath)).toEqual([demo]);
      const roots = snapshot.roots.filter((root) => root.realPath === real);
      expect(roots.map((root) => [root.scope, root.scanned, root.projectId]).sort()).toEqual([
        ["global", true, null],
        ["project", true, projectId],
      ]);
      const seen = snapshot.observations.filter((entry) => entry.platformId === "codex");
      expect(
        seen.map((entry) => [entry.effectiveScope, entry.rootLexicalPath, entry.instanceId]).sort(),
      ).toEqual([
        ["global", globalRoot, instanceAt(snapshot, demo).id],
        ["project", projectRoot, instanceAt(snapshot, demo).id],
      ]);
      expect(new Set(seen.map((entry) => entry.id)).size).toBe(2);
      expect(ruleIds(instanceAt(snapshot, demo))).not.toContain("H012");
      expect(snapshot.variants.map((variant) => variant.health.errorCount)).toEqual([0]);

      const prompt = promptFor(hub, snapshot, demo, "archive");
      expect(prompt.impacts[0]?.sharedRoot).toBe(true);
      expect(prompt.riskLevel).toBe("high");
    });

    it("counts platforms that share the directory only through the two scopes", async () => {
      // `.codex/skills` has one global observer and `.claude/skills` one project
      // observer: neither root is shared by itself, only the directory is.
      const hub = await newHub();
      const project = await makeDir(hub.homeDir, "work/app");
      const demo = await addSkill(project, ".claude/skills", "demo");
      await makeDir(hub.homeDir, ".codex");
      await fs.symlink(path.dirname(demo), path.join(hub.homeDir, ".codex", "skills"));
      await hub.projects.add(project);

      const snapshot = await hub.scan();
      const roots = snapshot.roots.filter((root) => root.realPath === path.dirname(demo));
      expect(roots.map((root) => [root.scope, root.platformIds]).sort()).toEqual([
        ["global", ["codex"]],
        ["project", ["claude-code"]],
      ]);
      expect(ruleIds(instanceAt(snapshot, demo))).not.toContain("H012");
      const prompt = promptFor(hub, snapshot, demo, "archive");
      expect(prompt.impacts[0]?.sharedRoot).toBe(true);
      expect(prompt.riskLevel).toBe("high");
    });
  },
);

describe.skipIf(!isPosix)("8: an approved root reached through a link", PARALLEL, () => {
  /** `current` leads to `v1`; `v2` holds a skill of the same name nobody approved. */
  async function versionedRoot() {
    const homeDir = await newDir();
    const external = await newDir();
    const v1 = path.dirname(await addSkill(external, "v1", "demo"));
    const v2 = path.dirname(await addSkill(external, "v2", "demo"));
    await write(path.join(v2, "demo", "SKILL.md"), "---\nname: demo\n---\nunapproved\n");
    const current = path.join(external, "current");
    await fs.symlink(v1, current);
    const repoint = async () => {
      await fs.unlink(current);
      await fs.symlink(v2, current);
    };
    const server = await newServer(homeDir);
    const approve = async () => {
      const response = await server.post("/api/v1/approved-roots", { path: current });
      expect(response.statusCode).toBe(201);
      expect(response.json<ApprovedRootResponse>().root.realPath).toBe(v1);
    };
    return { homeDir, v1, v2, current, repoint, approve, server };
  }

  it("is scannable as a whole platform root, on both the scan and the platform route", async () => {
    const { homeDir, v1, current, approve, server } = await versionedRoot();
    await makeDir(homeDir, ".claude");
    const platformRoot = path.join(homeDir, ".claude", "skills");
    await fs.symlink(current, platformRoot);
    const claude = async () => {
      const { platforms, scanRoots } = await server.get<PlatformsResponse>("/api/v1/platforms");
      const platform = platforms.find((entry) => entry.id === "claude-code")!;
      return {
        detection: platform.detection,
        rootStatus: platform.globalRoots[0]?.status,
        rootEvidence: platform.evidence?.find((entry) => entry.kind === "candidate-root")?.exists,
        scannable: scanRoots.find((root) => root.path === platformRoot)?.scannable,
      };
    };
    expect(await claude()).toMatchObject({ rootStatus: "external-symlink", scannable: false });
    expect((await server.scan()).instances).toEqual([]);

    await approve();
    expect(await claude()).toEqual({
      detection: "detected",
      rootStatus: "exists-with-skills",
      rootEvidence: true,
      scannable: true,
    });
    const scanned = await server.scan();
    expect(instanceAt(scanned, path.join(platformRoot, "demo"))).toMatchObject({
      resolvedPath: path.join(v1, "demo"),
      treeDigest: expect.any(String),
    });
    expect(scanned.observations.map((entry) => entry.platformId)).toEqual(["claude-code"]);
  });

  it.each(["through a platform root", "directly"])(
    "authorizes nothing once repointed (reached %s)",
    async (route) => {
      const { homeDir, v1, v2, current, repoint, approve, server } = await versionedRoot();
      let root = current;
      if (route !== "directly") {
        await makeDir(homeDir, ".claude");
        root = path.join(homeDir, ".claude", "skills");
        await fs.symlink(current, root);
      }
      await approve();
      const hub = await newHub(homeDir);
      await hub.grant(MUTATIONS, v1, v2);
      const instance = instanceAt(await server.scan(), path.join(root, "demo"));
      const skillMdUrl = `/api/v1/instances/${instance.id}/skill-md`;
      expect((await server.inject({ method: "GET", url: skillMdUrl })).statusCode).toBe(200);
      const planned = await server.post("/api/v1/operations/plan", {
        kind: "archive",
        selectedInstanceIds: [instance.id],
      });
      const { plan } = planned.json<OperationPlanResponse>();
      expect(plan.blockers).toEqual([]);
      expect((await hub.preflight(plan)).failures).toEqual([]);

      await repoint();
      const [first, second] = [await contentsOf(v1), await contentsOf(v2)];
      const refused = await server.inject({ method: "GET", url: skillMdUrl });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ error: "outside-approved-roots" });
      expect(refused.body).not.toContain("unapproved");
      expect((await hub.preflight(plan)).failures).toEqual([
        expect.objectContaining({ code: "outside-boundary", path: instance.lexicalPath }),
      ]);
      const applied = await server.post("/api/v1/operations/apply", {
        planId: plan.planId,
        expectedPlanDigest: plan.planDigest,
        confirm: true,
      });
      expect(applied.statusCode).toBe(409);
      expect(applied.json()).toMatchObject({ error: "outside-boundary" });
      expect([await contentsOf(v1), await contentsOf(v2)]).toEqual([first, second]);
    },
  );
});

describe("platform routes", PARALLEL, () => {
  const otherAgent = {
    id: "other-agent",
    displayName: "Other Agent",
    globalRootCandidates: [
      { path: "$HOME/.agents/skills", os: ["darwin", "linux", "win32"], priority: 100 },
    ],
    projectRootPatterns: [".other/skills"],
    enabledByDefault: true,
  };

  it("9: keeps a custom platform that a built-in now shadows", async () => {
    const homeDir = await newDir();
    const { customPlatformsFile } = createAppContext({ homeDir });
    const grok = {
      ...otherAgent,
      id: "grok",
      displayName: "My Grok",
      category: "custom",
      detectionSignals: [],
      projectRootPatterns: [".my-grok/skills"],
    };
    await write(customPlatformsFile, JSON.stringify({ schemaVersion: 1, platforms: [grok] }));

    const server = await newServer(homeDir);
    const expectSafe = async (step: string, on: TestServer, ...active: string[]) => {
      const { platforms } = JSON.parse(await fs.readFile(customPlatformsFile, "utf8")) as {
        platforms: { id: string }[];
      };
      expect(
        platforms.find((entry) => entry.id === "grok"),
        step,
      ).toEqual(grok);
      expect(platforms.map((entry) => entry.id).sort(), step).toEqual(["grok", ...active]);
      const listed = await on.get<PlatformsResponse>("/api/v1/platforms");
      expect(listed.collisions, step).toEqual([
        {
          id: "grok",
          customDisplayName: "My Grok",
          builtinDisplayName: "Grok Build",
          reason: "builtin-shadowed-custom",
        },
      ]);
      expect(
        listed.platforms.filter((entry) => !entry.builtin).map((entry) => entry.id),
        step,
      ).toEqual(active);
    };
    await expectSafe("start", server);

    expect((await server.post("/api/v1/custom-platforms", otherAgent)).statusCode).toBe(201);
    await expectSafe("create", server, "other-agent");
    await expectSafe("restart", await newServer(homeDir), "other-agent");

    const url = "/api/v1/custom-platforms/other-agent";
    const payload = { displayName: "Renamed" };
    expect((await server.inject({ method: "PATCH", url, payload })).statusCode).toBe(200);
    await expectSafe("update", server, "other-agent");

    expect((await server.inject({ method: "DELETE", url, payload: {} })).statusCode).toBe(204);
    await expectSafe("delete", server);

    // The shadowed definition cannot be changed by its id either.
    const shadowed = "/api/v1/custom-platforms/grok";
    for (const method of ["PATCH", "DELETE"] as const) {
      expect((await server.inject({ method, url: shadowed, payload })).statusCode).toBe(403);
    }
    await expectSafe("refused changes", server);
  });

  it("10: reports the same peers for one platform as for all", async () => {
    const homeDir = await newDir();
    await addSkill(homeDir, ".agents/skills", "demo");
    if (isPosix) {
      // Peers can also come from a real path that only a link reveals.
      await makeDir(homeDir, ".claude");
      await fs.symlink(
        path.join(homeDir, ".agents", "skills"),
        path.join(homeDir, ".claude", "skills"),
      );
    }
    const server = await newServer(homeDir);
    expect((await server.post("/api/v1/custom-platforms", otherAgent)).statusCode).toBe(201);
    const { platforms } = await server.get<PlatformsResponse>("/api/v1/platforms");
    const peersOf = ({ platform }: Pick<PlatformDetailResponse, "platform">) =>
      platform.globalRoots.map((root) => [root.template, root.sharedWithPlatformIds]);

    for (const id of ["codex", "claude-code", "grok", "cursor", "other-agent"]) {
      const detail = await server.get<PlatformDetailResponse>(`/api/v1/platforms/${id}`);
      const listed = platforms.find((entry) => entry.id === id)!;
      expect(peersOf(detail), id).toEqual(peersOf({ platform: listed }));
      expect(detail.platform, id).toEqual(listed);
    }
    const codex = platforms.find((entry) => entry.id === "codex")!;
    const shared = codex.globalRoots.find((root) => root.template === "$HOME/.agents/skills");
    expect(shared?.sharedWithPlatformIds).toEqual(
      expect.arrayContaining(["grok", "other-agent", ...(isPosix ? ["claude-code"] : [])]),
    );
  });
});

describe("11: a failed save leaves the running server unchanged", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  interface StoreCase {
    file: keyof AppContext;
    /** Seeds the store and returns the changes to attempt and the view to compare. */
    prepare: (
      server: TestServer,
      homeDir: string,
    ) => Promise<{ changes: InjectOptions[]; read: () => Promise<unknown> }>;
  }

  const directoryStore = (
    url: string,
    file: keyof AppContext,
    list: (server: TestServer) => Promise<unknown>,
  ): StoreCase => ({
    file,
    prepare: async (server) => {
      const seeded = await server.post(url, { path: await newDir() });
      expect(seeded.statusCode).toBe(201);
      const [record] = Object.values(seeded.json<Record<string, { id: string }>>());
      return {
        changes: [
          { method: "POST", url, payload: { path: await newDir() } },
          { method: "DELETE", url: `${url}/${record!.id}`, payload: {} },
        ],
        read: () => list(server),
      };
    },
  });

  const cases: Record<string, StoreCase> = {
    "approved roots": directoryStore("/api/v1/approved-roots", "approvedRootsFile", (server) =>
      server.get("/api/v1/approved-roots"),
    ),
    projects: directoryStore("/api/v1/projects", "configFile", (server) =>
      server.get<ProjectsResponse>("/api/v1/projects"),
    ),
    "custom platforms": {
      file: "customPlatformsFile",
      prepare: async (server) => {
        const url = "/api/v1/custom-platforms";
        const seeded = await server.post(url, { id: "kept", displayName: "Kept" });
        expect(seeded.statusCode).toBe(201);
        return {
          changes: [
            { method: "POST", url, payload: { id: "lost", displayName: "Lost" } },
            { method: "PATCH", url: `${url}/kept`, payload: { displayName: "Renamed" } },
            { method: "DELETE", url: `${url}/kept`, payload: {} },
          ],
          read: async () => {
            const { platforms } = await server.get<PlatformsResponse>("/api/v1/platforms");
            return platforms.filter((platform) => !platform.builtin);
          },
        };
      },
    },
    "prompt history": {
      file: "promptHistoryFile",
      prepare: async (server, homeDir) => {
        const skillDir = await addSkill(homeDir, ".claude/skills", "demo");
        const instance = instanceAt(await server.scan(), skillDir);
        const url = "/api/v1/prompts/preview";
        const payload = {
          action: "inspect",
          targetVariantId: instance.variantId,
          selectedInstanceIds: [instance.id],
          mode: "safe",
          agentFlavor: "generic",
          saveHistory: true,
        };
        expect((await server.post(url, payload)).statusCode).toBe(200);
        return {
          changes: [{ method: "POST", url, payload }],
          read: () => server.get<PromptHistoryResponse>("/api/v1/prompts/history"),
        };
      },
    },
  };

  it.each(Object.keys(cases))("%s", async (name) => {
    const { file, prepare } = cases[name]!;
    const homeDir = await newDir();
    const server = await newServer(homeDir);
    const { changes, read } = await prepare(server, homeDir);
    const filePath = createAppContext({ homeDir })[file];
    const [memory, disk] = [await read(), await fs.readFile(filePath, "utf8")];

    // The disk fills up at the last step, when the new file should be published.
    const rename = fs.rename;
    let failures = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to) === filePath) {
        failures += 1;
        throw Object.assign(new Error(`ENOSPC: ${filePath}`), { code: "ENOSPC" });
      }
      await rename(from, to);
    });
    for (const [index, change] of changes.entries()) {
      const label = `${change.method} ${String(change.url)}`;
      const response = await server.inject(change);
      expect(response.statusCode, label).toBe(500);
      expect(response.json(), label).toMatchObject({ error: "internal-error" });
      expect(response.body, label).not.toContain(homeDir);
      expect(failures, label).toBe(index + 1);
      expect(await read(), label).toEqual(memory);
      expect(await fs.readFile(filePath, "utf8"), label).toBe(disk);
    }
    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.filter((entry) => /\.(?:tmp-|lock)/.test(entry))).toEqual([]);

    // Not sticky: the same changes succeed once the disk has room again.
    vi.restoreAllMocks();
    for (const change of changes) {
      expect((await server.inject(change)).statusCode).toBeLessThan(300);
    }
    expect(await read()).not.toEqual(memory);
  });
});

describe.skipIf(!isPosix)("changes between confirmation and application", PARALLEL, () => {
  it.each<[OperationKind, string]>([
    ["unlink-symlink", "the link itself"],
    ["unlink-symlink", "a hop behind the link"],
    ["archive", "the link itself"],
    ["archive", "a hop behind the link"],
  ])("12: refuses to %s when %s was swapped", async (kind, swapped) => {
    const hub = await newHub();
    const demo = await addSkill(hub.homeDir, ".agents/skills", "demo");
    const other = await addSkill(hub.homeDir, ".agents/skills", "other");
    const hop = path.join(await makeDir(hub.homeDir, "hops"), "hop");
    await fs.symlink(demo, hop);
    const linkPath = path.join(await makeDir(hub.homeDir, ".claude/skills"), "demo");
    await fs.symlink(hop, linkPath);
    await hub.grant(MUTATIONS, path.dirname(linkPath));
    const plan = await hub.plan(kind, linkPath);
    expect(plan.blockers).toEqual([]);
    expect((await hub.preflight(plan)).ok).toBe(true);

    const victim = swapped === "the link itself" ? linkPath : hop;
    await fs.unlink(victim);
    await fs.symlink(other, victim);
    const before = await contentsOf(path.join(hub.homeDir, ".agents"));
    const result = await hub.apply(plan);
    expect(result).toMatchObject({ state: "FAILED", changedPaths: [] });
    expect(errorCodes(result)).toEqual(["symlink-target-changed"]);
    expect(await fs.readlink(victim)).toBe(other);
    expect(await fs.realpath(linkPath)).toBe(other);
    expect(await contentsOf(path.join(hub.homeDir, ".agents"))).toEqual(before);
    expect(await hub.journal.list()).toEqual([]);
    expect(await exists(hub.context.archiveDir)).toBe(false);
  });

  it("12: refuses to archive through a platform root that was swapped", async () => {
    const hub = await newHub();
    // Equal content on both sides: only the location tells them apart.
    const [first, second] = [
      await addSkill(hub.homeDir, "store/first", "demo"),
      await addSkill(hub.homeDir, "store/second", "demo"),
    ];
    await makeDir(hub.homeDir, ".claude");
    const root = path.join(hub.homeDir, ".claude", "skills");
    await fs.symlink(path.dirname(first), root);
    await hub.grant(MUTATIONS, path.join(hub.homeDir, "store"));
    const plan = await hub.plan("archive", path.join(root, "demo"));
    expect(plan.blockers).toEqual([]);

    await fs.unlink(root);
    await fs.symlink(path.dirname(second), root);
    expect(errorCodes(await hub.apply(plan))).toEqual(["symlink-target-changed"]);
    expect(await exists(path.join(first, "SKILL.md"))).toBe(true);
    expect(await exists(path.join(second, "SKILL.md"))).toBe(true);
  });
});

it.each(["approved root", "project"])(
  "13: refuses a plan whose %s was removed meanwhile",
  PARALLEL,
  async (type) => {
    const hub = await newHub();
    const external = await newDir();
    const skillDir = await addSkill(external, ".claude/skills", "demo");
    const store = type === "project" ? hub.projects : hub.approvedRoots;
    const { id } = await store.add(external);
    await hub.grant(MUTATIONS, external);
    const plan = await hub.plan("archive", skillDir);
    expect(plan.blockers).toEqual([]);
    expect((await hub.preflight(plan)).ok).toBe(true);
    const contents = await contentsOf(external);

    await store.remove(id);
    const result = await hub.apply(plan);
    expect(result).toMatchObject({ state: "FAILED", changedPaths: [] });
    expect(errorCodes(result)).toEqual(["outside-boundary"]);
    expect(await contentsOf(external)).toEqual(contents);
    expect(await hub.journal.list()).toEqual([]);
  },
);

describe("server security surface", PARALLEL, () => {
  it("14: runs the whole operation cycle over the routes buildServer registers", async () => {
    const homeDir = await newDir();
    const skillDir = await addSkill(homeDir, ".agents/skills", "demo");
    await (await newHub(homeDir)).grant(MUTATIONS, path.dirname(skillDir));
    const contents = await contentsOf(skillDir);
    const server = await newServer(homeDir);
    const { app, auth, post } = server;

    // Every operation route sits behind the session gate, then the CSRF gate.
    const routes: InjectOptions[] = [
      { method: "GET", url: "/api/v1/operations/plans/plan-x" },
      { method: "GET", url: "/api/v1/operations/journal" },
      ...["plan", "apply", "op-x/rollback", "recover"].map((route) => ({
        method: "POST" as const,
        url: `/api/v1/operations/${route}`,
        payload: {},
      })),
    ];
    for (const route of routes) {
      const label = `${route.method} ${String(route.url)}`;
      const anonymous = await app.inject(route);
      expect(anonymous.statusCode, label).toBe(401);
      expect(anonymous.json(), label).toMatchObject({ error: "unauthorized" });
      if (route.method === "POST") {
        for (const token of [undefined, "0".repeat(64)]) {
          const headers = {
            cookie: auth.cookie,
            ...(token === undefined ? {} : { "x-agent-skill-hub-csrf": token }),
          };
          const forged = await app.inject({ ...route, headers });
          expect(forged.statusCode, label).toBe(403);
          expect(forged.json(), label).toMatchObject({ error: "invalid-csrf" });
        }
      }
    }

    const scanned = instanceAt(await server.scan(), skillDir);
    const planned = await post("/api/v1/operations/plan", {
      kind: "archive",
      selectedInstanceIds: [scanned.id],
    });
    expect(planned.statusCode).toBe(201);
    const { plan } = planned.json<OperationPlanResponse>();
    expect(plan.blockers).toEqual([]);
    expect(await server.get(`/api/v1/operations/plans/${plan.planId}`)).toEqual({ plan });

    const confirmation = {
      planId: plan.planId,
      expectedPlanDigest: plan.planDigest,
      confirm: true,
    };
    const unconfirmed = await post("/api/v1/operations/apply", { ...confirmation, confirm: false });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.json()).toMatchObject({ error: "invalid-body" });
    const mismatched = await post("/api/v1/operations/apply", {
      ...confirmation,
      expectedPlanDigest: "0".repeat(64),
    });
    expect(mismatched.statusCode).toBe(409);
    expect(mismatched.json()).toMatchObject({ error: "digest-mismatch" });
    expect(await contentsOf(skillDir)).toEqual(contents);

    const applied = await post("/api/v1/operations/apply", confirmation);
    expect(applied.statusCode).toBe(200);
    const result = applied.json<OperationExecutionResult>();
    expect(result).toMatchObject({ state: "COMMITTED", changedPaths: [skillDir] });
    expect(await exists(skillDir)).toBe(false);
    expect((await server.scan()).instances).toEqual([]);

    const journal = await server.get<OperationJournalResponse>("/api/v1/operations/journal");
    expect(journal.records).toEqual([result.journal]);
    expect(journal.health).toEqual({ suspended: false, corruptedFiles: [], pendingOperations: [] });

    const rolledBack = await post(`/api/v1/operations/${result.operationId}/rollback`);
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json()).toMatchObject({ state: "ROLLED_BACK", restoredPaths: [skillDir] });
    expect(await contentsOf(skillDir)).toEqual(contents);
    expect(instanceAt(await server.scan(), skillDir)).toMatchObject({
      id: scanned.id,
      treeDigest: scanned.treeDigest,
    });
  });

  it("15: serves hostile Markdown as data and renders it inert", async () => {
    const homeDir = await newDir();
    const skillDir = await addSkill(homeDir, ".claude/skills", "hostile");
    const hostile = [
      "---\nname: hostile\n---",
      "![pixel](https://tracker.example/p.png) ![rel](/api/v1/scans)",
      "[run](javascript:alert(1)) [chat](irc://evil.example/x) [site](https://ok.example)",
      '<img src="https://tracker.example/raw.png" onerror="alert(1)">',
      '<form action="https://evil.example"><input name="q"></form><script>alert(1)</script>',
    ].join("\n\n");
    await write(path.join(skillDir, "SKILL.md"), hostile);
    const server = await newServer(homeDir);
    const { id } = instanceAt(await server.scan(), skillDir);
    const response = await server.inject({
      method: "GET",
      url: `/api/v1/instances/${id}/skill-md`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    const { content } = response.json<{ content: string }>();
    expect(content).toBe(hostile);

    const policy = String(response.headers["content-security-policy"]).split(/;\s*/);
    expect(policy).toEqual(
      expect.arrayContaining([
        "form-action 'none'",
        "img-src 'self' data:",
        "script-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
      ]),
    );
    expect(response.headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    });

    // Not a literal specifier: this file is type-checked without JSX support.
    const component = pathToFileURL(path.resolve("src/web/components/MarkdownView.tsx")).href;
    const { MarkdownView } = (await import(/* @vite-ignore */ component)) as {
      MarkdownView: ComponentType<{ markdown: string }>;
    };
    const html = renderToStaticMarkup(createElement(MarkdownView, { markdown: content }));
    expect(html).not.toMatch(/<(?:img|script|form|input)\b/i);
    expect(html).not.toMatch(/(?:src|srcset|action|on\w+)=["']/i);
    expect([...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href)).toEqual([
      "https://ok.example",
    ]);
    expect(html).toContain("External image blocked: pixel");
  });

  it("16: scans a self-referencing YAML anchor instead of failing", async () => {
    const homeDir = await newDir();
    const cyclic = await addSkill(homeDir, ".claude/skills", "cyclic");
    await write(path.join(cyclic, "SKILL.md"), "---\na: &a [*a]\n---\n\n# cyclic\n");
    const healthy = await addSkill(homeDir, ".claude/skills", "healthy");
    const server = await newServer(homeDir);
    // The second scan reads the entry back from the persisted cache.
    for (const attempt of ["first", "cached"]) {
      const scanned = await server.scan();
      expect(instanceAt(scanned, cyclic).issues, attempt).toContainEqual(
        expect.objectContaining({ ruleId: "H003", code: "invalid-frontmatter" }),
      );
      expect(ruleIds(instanceAt(scanned, healthy)), attempt).not.toContain("H003");
    }
    const restarted = await newServer(homeDir);
    const { variants } = await restarted.get<SkillVariantsResponse>("/api/v1/skill-variants");
    expect(variants.map((variant) => variant.name)).toEqual(["cyclic", "healthy"]);
  });

  it.skipIf(!isPosix)("17: never reads a SKILL.md that links outside", async () => {
    const homeDir = await newDir();
    const outside = path.join(await newDir(), "private.md");
    // Broken YAML would end up in rawFrontmatterPreview, valid YAML in frontmatter.
    const secrets = {
      valid: "---\nname: SECRET-name\ndescription: SECRET-text\n---\n",
      invalid: "---\nkey: [SECRET-raw\n---\n",
    };
    const server = await newServer(homeDir);
    const skillDir = await makeDir(homeDir, ".claude/skills/leaky");
    await fs.symlink(outside, path.join(skillDir, "SKILL.md"));
    for (const [label, secret] of Object.entries(secrets)) {
      await write(outside, secret);
      const instance = instanceAt(await server.scan(), skillDir);
      expect(ruleIds(instance), label).toContain("H008");
      const { variants } = await server.get<SkillVariantsResponse>("/api/v1/skill-variants");
      expect(variants, label).toEqual([
        expect.objectContaining({
          name: "leaky",
          description: null,
          frontmatter: {},
          rawFrontmatterPreview: null,
          skillMdHash: "",
        }),
      ]);
      for (const url of ["skill-variants", "skill-groups", "instances", "problems", "changes"]) {
        expect(JSON.stringify(await server.get(`/api/v1/${url}`)), url).not.toContain("SECRET");
      }
      const read = await server.inject({
        method: "GET",
        url: `/api/v1/instances/${instance.id}/skill-md`,
      });
      expect(read.statusCode, label).toBe(403);
      expect(read.body, label).not.toContain("SECRET");
      // Neither the persisted snapshot nor the parse cache may hold it.
      const { configDir } = createAppContext({ homeDir });
      expect(JSON.stringify(await contentsOf(configDir)), label).not.toContain("SECRET");
    }
  });
});

describe("18: another process holding the operation lock", PARALLEL, () => {
  /** Starts a real process that takes the lock and keeps it until told to stop. */
  async function lockHolder(context: AppContext): Promise<ChildProcess> {
    const moduleUrl = pathToFileURL(path.resolve("src/core/operations/journal.ts")).href;
    const script = `
      import { OperationJournal } from ${JSON.stringify(moduleUrl)};
      const [journalDir, locksDir] = process.argv.slice(-2);
      await new OperationJournal({ journalDir, locksDir }).withOperationLock(async () => {
        const released = new Promise((resolve) => process.stdin.once("end", resolve).resume());
        process.stdout.write("locked");
        await released;
      });`;
    const child = spawn(
      process.execPath,
      [
        ...["--import", "tsx", "--input-type=module", "-e", script, "--"],
        ...[context.journalDir, context.locksDir],
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    cleanups.push(() => child.kill("SIGKILL"));
    const [output] = (await once(child.stdout!, "data")) as [Buffer];
    expect(output.toString()).toBe("locked");
    return child;
  }

  async function lockedHub() {
    const hub = await newHub();
    const skillDir = await addSkill(hub.homeDir, ".claude/skills", "demo");
    await hub.grant(MUTATIONS, path.dirname(skillDir));
    const plan = await hub.plan("archive", skillDir);
    expect(plan.blockers).toEqual([]);
    return { hub, skillDir, plan, holder: await lockHolder(hub.context) };
  }

  it("refuses to run beside it and continues once it is released", async () => {
    const { hub, skillDir, plan, holder } = await lockedHub();
    const lock = { timeoutMs: 80 };
    const refused = hub.apply(plan, { lock });
    await expect(refused).rejects.toBeInstanceOf(FileLockTimeoutError);
    await expect(refused).rejects.toMatchObject({ holderPid: holder.pid, timeoutMs: 80 });
    await expect(hub.service({ lock }).rollback("op-x")).rejects.toBeInstanceOf(
      FileLockTimeoutError,
    );
    await expect(hub.service({ lock }).recover()).rejects.toBeInstanceOf(FileLockTimeoutError);

    // The HTTP API reports it as a conflict to retry, not as a server error.
    const app = fastify();
    cleanups.push(() => app.close());
    const operations = hub.service({ lock });
    registerOperationRoutes(app, { operations });
    const { id } = instanceAt(await hub.scan(), skillDir);
    const planned = await operations.plan({ kind: "archive", selectedInstanceIds: [id] });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/operations/apply",
      payload: {
        planId: planned.planId,
        expectedPlanDigest: planned.planDigest,
        confirm: true,
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "operation-in-progress" });
    expect(await exists(path.join(skillDir, "SKILL.md"))).toBe(true);
    expect(await hub.journal.list()).toEqual([]);

    // Waits for the lock instead of failing when it is released in time.
    const waiting = hub.apply(plan, { lock: { timeoutMs: 20_000 } });
    holder.stdin!.end();
    expect((await waiting).state).toBe("COMMITTED");
    expect(await exists(skillDir)).toBe(false);
  }, 30_000);

  it("takes over from a killed process only once its lock is stale", async () => {
    const { hub, skillDir, plan, holder } = await lockedHub();
    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
    await expect(hub.apply(plan, { lock: { timeoutMs: 80 } })).rejects.toBeInstanceOf(
      FileLockTimeoutError,
    );
    expect(await exists(skillDir)).toBe(true);
    const lock = { timeoutMs: 5_000, staleMs: 0 };
    expect((await hub.apply(plan, { lock })).state).toBe("COMMITTED");
    expect(await fs.readdir(hub.context.locksDir)).toEqual([]);
  }, 30_000);
});

describe("occupied destinations", PARALLEL, () => {
  const occupants: Record<string, (entryPath: string) => Promise<unknown>> = {
    "a file": (entryPath) => write(entryPath, "mine"),
    "an empty directory": (entryPath) => fs.mkdir(entryPath, { recursive: true }),
    "a directory with content": (entryPath) => write(path.join(entryPath, "SKILL.md"), "mine"),
    ...(isPosix
      ? {
          "a dangling link": async (entryPath: string) => {
            await fs.mkdir(path.dirname(entryPath), { recursive: true });
            await fs.symlink("./nowhere", entryPath);
          },
        }
      : {}),
  };

  it.each(Object.keys(occupants))("19: refuses to archive over %s", async (occupant) => {
    const hub = await newHub();
    const skillDir = await addSkill(hub.homeDir, ".claude/skills", "demo");
    await hub.grant(MUTATIONS, path.dirname(skillDir));
    const plan = await hub.plan("archive", skillDir);
    const { destinationPath } = plan.items[0]!;
    expect(destinationPath).not.toBeNull();
    await occupants[occupant]!(destinationPath!);
    const [source, archive] = [
      await contentsOf(skillDir),
      await contentsOf(hub.context.archiveDir),
    ];

    const result = await hub.apply(plan);
    expect(result).toMatchObject({ state: "FAILED", changedPaths: [] });
    expect(errorCodes(result)).toEqual(["destination-exists"]);
    expect(await contentsOf(skillDir)).toEqual(source);
    expect(await contentsOf(hub.context.archiveDir)).toEqual(archive);
    expect(await hub.journal.list()).toEqual([]);

    // A new plan picks a new destination, so the occupant blocks nothing for good.
    expect((await hub.apply(await hub.plan("archive", skillDir))).state).toBe("COMMITTED");
  });

  it("20: blocks a rollback onto a directory recreated since the archive", async () => {
    const hub = await newHub();
    const skillDir = await addSkill(hub.homeDir, ".claude/skills", "demo");
    await write(path.join(skillDir, "run.sh"), "echo old\n");
    await hub.grant(MUTATIONS, path.dirname(skillDir));
    const plan = await hub.plan("archive", skillDir);
    const archived = await hub.apply(plan);
    expect(archived.state).toBe("COMMITTED");
    const backupPath = plan.items[0]!.backupPath!;

    await addSkill(hub.homeDir, ".claude/skills", "demo");
    await write(path.join(skillDir, "run.sh"), "echo new\n");
    await write(path.join(skillDir, "notes", "mine.md"), "new work\n");
    const [recreated, backup, stats] = [
      await contentsOf(skillDir),
      await contentsOf(backupPath),
      await fs.stat(skillDir),
    ];

    const result = await hub.service().rollback(archived.operationId);
    expect(result).toMatchObject({ state: "ROLLBACK_BLOCKED", restoredPaths: [] });
    expect(errorCodes(result)).toEqual(["source-occupied"]);
    expect(await contentsOf(skillDir)).toEqual(recreated);
    expect((await fs.stat(skillDir)).ino).toBe(stats.ino);
    // The archived version is not lost either.
    expect(await contentsOf(backupPath)).toEqual(backup);
    expect((await hub.journal.load(archived.operationId))?.state).toBe("ROLLBACK_BLOCKED");
  });
});
