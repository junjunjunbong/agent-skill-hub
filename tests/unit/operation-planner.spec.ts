import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computePlanDigest,
  DEFAULT_PLAN_TTL_MS,
  exportPlanJson,
  permissionForOperation,
  planOperation,
  verifyPlanIntegrity,
  type PlanOperationInput,
} from "../../src/core/operations/planner.js";
import {
  preflightPlan,
  type PreflightFailureCode,
  type PreflightInput,
} from "../../src/core/operations/preflight.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { HUB_MANAGED_MARKER } from "../../src/core/policy/ownership.js";
import type { PermissionGrant, PermissionPolicy } from "../../src/core/policy/permissions.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  JournalRecord,
  OperationKind,
  OperationPermission,
  OperationPlan,
  OperationState,
} from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot, SnapshotRootDto } from "../../src/shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillInstanceDto,
  SkillIssue,
  SkillIssueCode,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";
import { makeBrokenSymlink } from "../helpers/skill-fixtures.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";
/** Mode bits do not restrict root, so permission tests prove nothing there. */
const honorsModeBits = isPosix && process.getuid?.() !== 0;

const HOME = "/Users/test";
const ARCHIVE = `${HOME}/.agent-skill-hub/archive`;
const AGENTS = `${HOME}/.agents/skills`;
const CLAUDE = `${HOME}/.claude/skills`;
const SCAN_ID = "20261230T000000000Z-abcdef";
const DIGEST = "d".repeat(64);
const MUTATIONS: OperationPermission[] = ["unlink-owned", "archive-owned", "restore-owned"];

function grant(rootPath: string, permissions: OperationPermission[] = MUTATIONS): PermissionGrant {
  return {
    id: `grant:${rootPath}`,
    rootPath,
    realPath: rootPath,
    permissions,
    grantedAt: "2026-12-30T00:00:00.000Z",
  };
}

function policyOf(...grants: PermissionGrant[]): PermissionPolicy {
  return { schemaVersion: 1, policyVersion: 3, grants };
}

/** Turns a plan into the journal record its successful execution would leave. */
function journaled(plan: OperationPlan, over: Partial<JournalRecord> = {}): JournalRecord {
  const at = plan.createdAt;
  const state: OperationState = over.state ?? "COMMITTED";
  return {
    schemaVersion: 1,
    operationId: "op-1",
    planId: plan.planId,
    planDigest: plan.planDigest,
    kind: plan.kind,
    state,
    createdAt: at,
    updatedAt: at,
    items: plan.items,
    completedSteps: [],
    backupMappings: plan.items.map((item) => ({
      itemId: item.itemId,
      sourcePath: item.target.lexicalPath,
      backupPath: item.backupPath ?? "",
      restoredAt: null,
      linkType: item.target.linkType,
      symlinkTarget: item.target.symlinkTarget,
      treeDigest: item.target.treeDigest,
    })),
    error: null,
    history: [{ state, at }],
    ...over,
  };
}

describe("planOperation", () => {
  function issue(code: SkillIssueCode): SkillIssue {
    return { code, severity: "warning", message: code };
  }

  function instance(
    id: string,
    lexicalPath: string,
    over: Partial<SkillInstanceDto> = {},
  ): SkillInstanceDto {
    return {
      id,
      variantId: "variant",
      lexicalPath,
      resolvedPath: lexicalPath,
      skillMdPath: `${lexicalPath}/SKILL.md`,
      scope: "global",
      linkType: "directory",
      symlinkTarget: null,
      readOnly: false,
      ownership: "local-unmanaged",
      writeAuthority: "writable",
      readOnlyReasons: [],
      treeDigest: DIGEST,
      contentComplete: true,
      projectId: null,
      sourceRootId: path.posix.dirname(lexicalPath),
      modifiedAt: null,
      sizeBytes: 1,
      fileCount: 1,
      treeTruncated: false,
      nestedSkillDirs: [],
      issues: [],
      ...over,
    };
  }

  function link(id: string, lexicalPath: string, target: string): SkillInstanceDto {
    return instance(id, lexicalPath, {
      linkType: "symlink",
      symlinkTarget: target,
      resolvedPath: target,
    });
  }

  function brokenLink(over: Partial<SkillInstanceDto> = {}): SkillInstanceDto {
    return instance("broken", `${CLAUDE}/broken`, {
      linkType: "symlink",
      symlinkTarget: `${CLAUDE}/gone`,
      resolvedPath: null,
      skillMdPath: null,
      ownership: "unknown",
      writeAuthority: "read-only",
      readOnlyReasons: ["writability-unverified"],
      treeDigest: undefined,
      contentComplete: undefined,
      issues: [issue("broken-symlink")],
      ...over,
    });
  }

  function root(rootPath: string, platformIds: string[]): SnapshotRootDto {
    return {
      rootId: rootPath,
      path: rootPath,
      realPath: rootPath,
      scope: "global",
      projectId: null,
      platformIds,
      status: "exists-with-skills",
      scanned: true,
      instanceCount: 1,
      sourceLabel: null,
      issues: [],
    };
  }

  function snapshotOf(
    instances: SkillInstanceDto[],
    over: Partial<ScanSnapshot> & { skillName?: string } = {},
  ): ScanSnapshot {
    const { skillName = "Demo Skill", ...rest } = over;
    const roots = rest.roots ?? [root(AGENTS, ["codex"]), root(CLAUDE, ["claude-code"])];
    const variant: SkillVariantDto = {
      id: "variant",
      groupId: "group",
      skillMdHash: "e".repeat(64),
      manifestHash: "f".repeat(64),
      name: skillName,
      description: null,
      frontmatter: {},
      rawFrontmatterPreview: null,
      instanceIds: instances.map((entry) => entry.id),
      health: { errorCount: 0, warningCount: 0, infoCount: 0 },
    };
    const observations = instances.flatMap((entry) =>
      roots
        .filter((candidate) => candidate.rootId === entry.sourceRootId)
        .flatMap((candidate) =>
          candidate.platformIds.map((platformId): PlatformObservationDto => ({
            id: `${platformId}:${entry.id}`,
            platformId,
            instanceId: entry.id,
            rootId: candidate.rootId,
            sourceKind: "native",
            effectiveScope: "global",
            readOnly: entry.readOnly,
            detectedAt: "2026-12-30T00:00:00.000Z",
          })),
        ),
    );
    return {
      schemaVersion: 1,
      scanId: SCAN_ID,
      generatedAt: "2026-12-30T00:00:01.000Z",
      os: "darwin",
      homeDir: HOME,
      projects: [],
      roots,
      groups: [],
      variants: [variant],
      instances,
      observations,
      trees: {},
      stats: {
        startedAt: "2026-12-30T00:00:00.000Z",
        durationMs: 1,
        rootsResolved: 2,
        rootsScanned: 2,
        groupCount: 1,
        variantCount: 1,
        instanceCount: instances.length,
        observationCount: 1,
        issueCount: 0,
        hashCacheHits: 0,
        hashCacheMisses: 0,
      },
      ...rest,
    };
  }

  const real = instance("real", `${AGENTS}/demo`);
  const alias = link("alias", `${CLAUDE}/demo`, `${AGENTS}/demo`);
  const fullPolicy = policyOf(grant(AGENTS), grant(CLAUDE));

  function plan(
    kind: OperationKind,
    instances: SkillInstanceDto[],
    over: Partial<PlanOperationInput> = {},
  ): OperationPlan {
    return planOperation({
      snapshot: snapshotOf(instances),
      kind,
      selectedInstanceIds: instances.slice(0, 1).map((entry) => entry.id),
      archiveDir: ARCHIVE,
      policy: fullPolicy,
      now: new Date("2026-12-30T01:00:00.000Z"),
      ...over,
    });
  }

  describe("plan digest", () => {
    it("is deterministic and independent of key order", () => {
      const original = plan("archive", [real, alias]);
      const reordered = JSON.parse(
        JSON.stringify(Object.fromEntries(Object.entries(original).reverse())),
      ) as OperationPlan;
      expect(original.planDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(computePlanDigest(reordered)).toBe(original.planDigest);
      expect(verifyPlanIntegrity(reordered)).toBe(true);
      expect(exportPlanJson(reordered)).toBe(exportPlanJson(original));
    });

    it("detects a change to any part of the plan", () => {
      const original = plan("archive", [real, alias]);
      const [item] = original.items;
      const tampered: Partial<OperationPlan>[] = [
        { planId: "plan-other" },
        { snapshotId: "other" },
        { os: "linux" },
        { policyVersion: 4 },
        { kind: "unlink-symlink" },
        { expiresAt: "2099-01-01T00:00:00.000Z" },
        { createdAt: "2020-01-01T00:00:00.000Z" },
        { riskLevel: "low" },
        { items: [] },
        { items: [{ ...item!, destinationPath: "/tmp/elsewhere" }] },
        { items: [{ ...item!, target: { ...item!.target, treeDigest: null } }] },
        { blockers: ["added"] },
        { warnings: [] },
        { dryRunOnly: true },
        { planDigest: "0".repeat(64) },
        { planDigest: "" },
      ];
      for (const change of tampered) {
        expect(verifyPlanIntegrity({ ...original, ...change }), JSON.stringify(change)).toBe(false);
      }
    });

    it("exports the plan as readable JSON that keeps its integrity", () => {
      const original = plan("archive", [real], { dryRunOnly: true });
      const exported = exportPlanJson(original);
      const parsed = JSON.parse(exported) as OperationPlan;
      expect(exported.endsWith("}\n")).toBe(true);
      expect(parsed).toEqual(original);
      expect(parsed.dryRunOnly).toBe(true);
      expect(verifyPlanIntegrity(parsed)).toBe(true);
    });
  });

  it("binds snapshot, policy version and expiry", () => {
    const result = plan("archive", [real]);
    expect(result).toMatchObject({
      schemaVersion: 1,
      snapshotId: SCAN_ID,
      os: "darwin",
      policyVersion: 3,
      createdAt: "2026-12-30T01:00:00.000Z",
      dryRunOnly: false,
      blockers: [],
    });
    expect(Date.parse(result.expiresAt) - Date.parse(result.createdAt)).toBe(DEFAULT_PLAN_TTL_MS);
  });

  it("maps every operation to its own grant", () => {
    expect(permissionForOperation("unlink-symlink")).toBe("unlink-owned");
    expect(permissionForOperation("remove-broken-symlink")).toBe("unlink-owned");
    expect(permissionForOperation("archive")).toBe("archive-owned");
    expect(permissionForOperation("restore")).toBe("restore-owned");
  });

  it("blocks instead of throwing when there is nothing valid to plan", () => {
    expect(plan("archive", [real], { snapshot: null }).blockers).toEqual([
      expect.stringMatching(/run a scan/),
    ]);
    expect(plan("archive", [real], { selectedInstanceIds: [] }).blockers).toHaveLength(1);
    const unknown = plan("archive", [real], { selectedInstanceIds: ["stale-id", "/etc/passwd"] });
    expect(unknown.items).toEqual([]);
    expect(unknown.blockers).toEqual([
      expect.stringContaining("stale-id"),
      expect.stringContaining("/etc/passwd"),
    ]);
  });

  describe("unlink-symlink", () => {
    it("plans a granted link without touching its target", () => {
      const result = plan("unlink-symlink", [alias, real]);
      expect(result.blockers).toEqual([]);
      expect(result.riskLevel).toBe("medium");
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        target: {
          instanceId: "alias",
          lexicalPath: `${CLAUDE}/demo`,
          symlinkTarget: `${AGENTS}/demo`,
          treeDigest: null,
          rootId: CLAUDE,
        },
        destinationPath: null,
        affectedInstanceIds: ["alias"],
        affectedPlatformIds: ["claude-code"],
      });
    });

    it("refuses a plain directory", () => {
      expect(plan("unlink-symlink", [real]).blockers).toEqual([
        expect.stringContaining("not a symlink or junction"),
      ]);
    });

    it("refuses a link whose target was never recorded", () => {
      const unreadable = { ...alias, symlinkTarget: null };
      expect(plan("unlink-symlink", [unreadable]).blockers).toEqual([
        expect.stringContaining("link target was not recorded"),
      ]);
    });

    it("blocks an external target and rates it high", () => {
      const external = {
        ...link("ext", `${CLAUDE}/ext`, "/Volumes/other/ext"),
        ownership: "unknown" as const,
        writeAuthority: "protected" as const,
        readOnly: true,
        issues: [issue("external-symlink-target")],
      };
      const result = plan("unlink-symlink", [external]);
      expect(result.blockers).toHaveLength(1);
      expect(result.riskLevel).toBe("high");
    });

    it("requires the grant on the link's own real location", () => {
      const aliasedRoot = { ...root(CLAUDE, ["claude-code"]), realPath: "/Users/test/dotfiles" };
      const snapshot = snapshotOf([alias], { roots: [aliasedRoot] });
      expect(plan("unlink-symlink", [alias], { snapshot }).blockers).toEqual([
        expect.stringContaining("needs unlink-owned"),
      ]);
      const policy = policyOf(grant("/Users/test/dotfiles"));
      expect(plan("unlink-symlink", [alias], { snapshot, policy }).blockers).toEqual([]);
    });
  });

  describe("remove-broken-symlink", () => {
    it("plans a broken link inside the approved boundary", () => {
      const result = plan("remove-broken-symlink", [brokenLink()]);
      expect(result.blockers).toEqual([]);
      expect(result.riskLevel).toBe("low");
    });

    it("ignores findings about the unreachable target, but not about the link", () => {
      const escaped = {
        readOnly: true,
        writeAuthority: "protected" as const,
        issues: [issue("broken-symlink"), issue("path-escape")],
      };
      expect(plan("remove-broken-symlink", [brokenLink(escaped)]).blockers).toEqual([]);
      expect(plan("unlink-symlink", [brokenLink(escaped)]).blockers).not.toEqual([]);
      expect(
        plan("remove-broken-symlink", [brokenLink({ ownership: "plugin-managed" })]).blockers,
      ).not.toEqual([]);
      expect(
        plan("remove-broken-symlink", [brokenLink({ lexicalPath: "/Volumes/x/broken" })], {
          policy: policyOf(grant("/Volumes/x")),
        }).blockers,
      ).toEqual([expect.stringContaining("outside every approved boundary")]);
    });

    it("refuses a healthy directory and a healthy link", () => {
      expect(plan("remove-broken-symlink", [real]).blockers).toEqual([
        expect.stringContaining("not a symlink or junction"),
      ]);
      expect(plan("remove-broken-symlink", [alias]).blockers).toEqual([
        expect.stringContaining("not broken"),
      ]);
    });
  });

  describe("archive", () => {
    it("generates a new destination under the archive for every plan", () => {
      const destinations = Array.from(
        { length: 20 },
        () => plan("archive", [real]).items[0]?.destinationPath,
      );
      expect(new Set(destinations).size).toBe(20);
      for (const destination of destinations) {
        expect(destination).toMatch(
          new RegExp(`^${ARCHIVE}/Demo-Skill/${SCAN_ID}/demo-real-[a-f0-9]{8}$`),
        );
      }
      const [item] = plan("archive", [real]).items;
      expect(item?.backupPath).toBe(item?.destinationPath);
      expect(item?.target.treeDigest).toBe(DIGEST);
    });

    it.each([
      "..",
      "../../etc",
      "/etc",
      ".",
      "",
      "CON",
      "a/../../b",
      "\u2024\u2024",
      "x".repeat(500),
    ])("keeps the destination inside the archive for the skill name %j", (skillName) => {
      const result = plan("archive", [real], { snapshot: snapshotOf([real], { skillName }) });
      const destination = result.items[0]?.destinationPath ?? "";
      const segments = path.posix.relative(ARCHIVE, destination).split("/");
      expect(segments).toHaveLength(3);
      expect(segments).not.toContain("..");
      expect(segments.every((segment) => Buffer.byteLength(segment) <= 255)).toBe(true);
    });

    it("includes reverse symlink dependents and rates the plan high", () => {
      const result = plan("archive", [real, alias]);
      expect(result.blockers).toEqual([]);
      expect(result.riskLevel).toBe("high");
      expect(result.items[0]).toMatchObject({
        affectedInstanceIds: ["alias", "real"],
        affectedPlatformIds: ["claude-code", "codex"],
      });
      expect(result.warnings).toEqual([expect.stringContaining(`${CLAUDE}/demo`)]);
    });

    it("does not count dependents that are archived in the same plan", () => {
      const result = plan("archive", [real, alias], { selectedInstanceIds: ["real", "alias"] });
      expect(result.riskLevel).toBe("medium");
      expect(result.items).toHaveLength(2);
      expect(result.blockers).toEqual([]);
    });

    it("rates shared roots and unknown external dependents high", () => {
      expect(plan("archive", [real]).riskLevel).toBe("medium");
      const shared = snapshotOf([real], { roots: [root(AGENTS, ["codex", "cursor"])] });
      expect(plan("archive", [real], { snapshot: shared })).toMatchObject({
        riskLevel: "high",
        warnings: [expect.stringContaining("codex, cursor")],
      });
      const unseen = snapshotOf([real], {
        roots: [
          root(AGENTS, ["codex"]),
          { ...root(CLAUDE, ["claude-code"]), status: "permission-denied", scanned: false },
        ],
      });
      const result = plan("archive", [real], { snapshot: unseen });
      expect(result.riskLevel).toBe("high");
      expect(result.items[0]?.unknownExternalDependents).toBe(true);
      expect(result.warnings).toEqual([expect.stringContaining("could not be scanned")]);
    });

    it.each<[string, Partial<SkillInstanceDto>]>([
      ["plugin-managed", { ownership: "plugin-managed" }],
      ["vendor-managed", { ownership: "vendor-managed" }],
      ["system-builtin", { ownership: "system-builtin" }],
      ["outside the approved boundary", { writeAuthority: "protected" }],
      ["read-only", { readOnly: true }],
      ["path escape", { issues: [issue("path-escape")] }],
      ["unverified writability", { writeAuthority: "read-only" }],
      ["no recorded ownership", { ownership: undefined, writeAuthority: undefined }],
    ])("blocks a source that is %s", (_label, over) => {
      const result = plan("archive", [{ ...real, ...over }]);
      expect(result.blockers).toHaveLength(1);
      expect(result.blockers[0]).toContain(real.lexicalPath);
    });

    it("needs an explicit archive grant narrower than the home directory", () => {
      const refusal = [expect.stringContaining("needs archive-owned")];
      const reads = grant(HOME, ["scan", "read-content"]);
      expect(plan("archive", [real], { policy: policyOf() }).blockers).toEqual(refusal);
      expect(plan("archive", [real], { policy: policyOf(reads) }).blockers).toEqual(refusal);
      expect(plan("archive", [real], { policy: policyOf(grant(HOME)) }).blockers).toEqual(refusal);
      expect(
        plan("archive", [real], { policy: policyOf(grant(AGENTS, ["unlink-owned"])) }).blockers,
      ).toEqual(refusal);
    });

    it("checks supplied live boundaries", () => {
      const inside = { lexical: [AGENTS], real: [AGENTS] };
      expect(plan("archive", [real], { boundaries: inside }).blockers).toEqual([]);
      const elsewhere = { lexical: [CLAUDE], real: [CLAUDE] };
      expect(plan("archive", [real], { boundaries: elsewhere }).blockers).toEqual([
        expect.stringContaining("outside every approved boundary"),
      ]);
    });

    it("refuses overlapping targets and the archive itself", () => {
      const nested = instance("nested", `${AGENTS}/demo/inner`, { sourceRootId: AGENTS });
      expect(
        plan("archive", [real, nested], { selectedInstanceIds: ["real", "nested"] }).blockers,
      ).toEqual([expect.stringContaining("overlap")]);
      const archived = instance("archived", `${ARCHIVE}/demo`);
      expect(plan("archive", [archived], { policy: policyOf(grant(ARCHIVE)) }).blockers).toEqual([
        expect.stringContaining("archive directory"),
      ]);
    });
  });

  describe("restore", () => {
    const archived = plan("archive", [real, alias]);
    const itemId = archived.items[0]!.itemId;
    /** A later scan: the directory is gone and the link to it is broken. */
    const laterSnapshot = (instances: SkillInstanceDto[]): ScanSnapshot => {
      const base = snapshotOf(instances);
      return { ...base, stats: { ...base.stats, startedAt: "2026-12-30T02:00:00.000Z" } };
    };
    const danglingAlias = { ...alias, resolvedPath: null, issues: [issue("broken-symlink")] };

    function restore(
      record: JournalRecord | null,
      over: Partial<PlanOperationInput> = {},
    ): OperationPlan {
      return plan("restore", [], {
        snapshot: laterSnapshot([danglingAlias]),
        restoreOperationId: "op-1",
        journalRecords: record === null ? [] : [record],
        ...over,
      });
    }

    it("plans the way back from a committed record", () => {
      const result = restore(journaled(archived));
      expect(result.blockers).toEqual([]);
      expect(result.items).toEqual([
        expect.objectContaining({
          itemId,
          kind: "restore",
          backupPath: archived.items[0]?.destinationPath,
          destinationPath: `${AGENTS}/demo`,
          target: archived.items[0]?.target,
          affectedInstanceIds: ["alias", "real"],
          affectedPlatformIds: ["claude-code", "codex"],
        }),
      ]);
      expect(verifyPlanIntegrity(result)).toBe(true);
    });

    it("blocks what was already restored and skips it by default", () => {
      const record = journaled(archived);
      const [first] = record.backupMappings;
      const done = { ...first!, restoredAt: "2026-12-30T01:30:00.000Z" };
      const all = { ...record, backupMappings: [done] };
      expect(restore(all).blockers).toEqual([expect.stringContaining("already restored")]);

      const open = { ...first!, itemId: "item-open", sourcePath: `${AGENTS}/open` };
      const some = { ...record, backupMappings: [done, open] };
      const partial = restore(some);
      expect(partial.blockers).toEqual([]);
      expect(partial.items.map((item) => item.itemId)).toEqual(["item-open"]);
      expect(partial.warnings).toEqual([expect.stringContaining("already restored")]);
      expect(restore(some, { restoreItemIds: [itemId] }).blockers).toEqual([
        expect.stringContaining("already restored"),
      ]);
    });

    it.each<[string, JournalRecord | null, Partial<PlanOperationInput>]>([
      ["no record", null, {}],
      ["no operation id", journaled(archived), { restoreOperationId: undefined }],
      ["no backup mapping", journaled(archived, { backupMappings: [] }), {}],
      ["an unknown item", journaled(archived), { restoreItemIds: ["item-x"] }],
      ["an unfinished operation", journaled(archived, { state: "APPLYING" }), {}],
      ["a rolled back operation", journaled(archived, { state: "ROLLED_BACK" }), {}],
      ["another restore", journaled(archived, { kind: "restore" }), {}],
      [
        "a missing restore grant",
        journaled(archived),
        { policy: policyOf(grant(AGENTS, ["archive-owned"])) },
      ],
      ["an occupied original location", journaled(archived), { snapshot: laterSnapshot([real]) }],
    ])("blocks a restore with %s", (_label, record, over) => {
      expect(restore(record, over).blockers).toHaveLength(1);
    });

    it("does not mistake a snapshot from before the archive for an occupied location", () => {
      expect(
        restore(journaled(archived), { snapshot: snapshotOf([real, alias]) }).blockers,
      ).toEqual([]);
    });

    it("refuses journal paths that leave the archive or the approved boundary", () => {
      const record = journaled(archived);
      const [first] = record.backupMappings;
      const withMapping = (over: Partial<typeof first>): JournalRecord => ({
        ...record,
        backupMappings: [{ ...first!, ...over }],
      });
      for (const backupPath of [ARCHIVE, `${ARCHIVE}/../permissions.json`, "/etc/hosts", "demo"]) {
        expect(restore(withMapping({ backupPath })).blockers).toEqual([
          expect.stringContaining("not inside the archive directory"),
        ]);
      }
      expect(
        restore(withMapping({ sourcePath: `${AGENTS}/../../../other/demo` })).blockers,
      ).toContainEqual(expect.stringContaining("outside every approved boundary"));
    });
  });
});

describe("preflightPlan against a live filesystem", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  interface World {
    homeDir: string;
    archiveDir: string;
    /** `<home>/.agents/skills/demo`, a real skill directory. */
    skillDir: string;
    /** An approved root outside the home directory. */
    extraRoot: string;
    policy: PermissionPolicy;
    plan(
      kind: OperationKind,
      lexicalPath: string,
      over?: Partial<PlanOperationInput>,
    ): Promise<OperationPlan>;
    preflight(
      plan: OperationPlan,
      over?: Partial<PreflightInput>,
    ): ReturnType<typeof preflightPlan>;
    /** Asserts that exactly one item-level failure with this code is reported. */
    expectRefusal(
      plan: OperationPlan,
      code: PreflightFailureCode,
      over?: Partial<PreflightInput>,
    ): Promise<void>;
  }

  async function newWorld(): Promise<World> {
    const [home, extra] = [await makeTmpHome(), await makeTmpHome()];
    homes.push(home, extra);
    const { homeDir } = home;
    const extraRoot = extra.homeDir;
    const context = createAppContext({ homeDir });
    const { archiveDir } = context;
    const skillDir = await addSkill(homeDir, ".agents/skills", "demo");
    await fs.writeFile(path.join(skillDir, "run.sh"), "echo one\n", "utf8");
    const claudeRoot = await makeDir(homeDir, ".claude/skills");
    const policy = policyOf(grant(path.dirname(skillDir)), grant(claudeRoot), grant(extraRoot));

    const preflight: World["preflight"] = (plan, over = {}) =>
      preflightPlan({
        plan,
        expectedPlanDigest: plan.planDigest,
        policy,
        homeDir,
        projectPaths: [],
        approvedRootPaths: [extraRoot],
        archiveDir,
        ...over,
      });
    return {
      homeDir,
      archiveDir,
      skillDir,
      extraRoot,
      policy,
      preflight,
      plan: async (kind, lexicalPath, over = {}) => {
        const snapshot = await runScan({
          context,
          platformDefs: loadBuiltinPlatforms(),
          projects: [],
          approvedRoots: [
            { id: "extra", path: extraRoot, realPath: extraRoot, addedAt: "2026-12-30" },
          ],
          cache: new SkillMdCache(null),
        });
        const target = snapshot.instances.find((entry) => entry.lexicalPath === lexicalPath);
        if (kind !== "restore") {
          expect(target, `not scanned: ${lexicalPath}`).toBeDefined();
        }
        const result = planOperation({
          snapshot,
          kind,
          selectedInstanceIds: target === undefined ? [] : [target.id],
          archiveDir,
          policy,
          ...over,
        });
        expect(result.blockers).toEqual([]);
        return result;
      },
      expectRefusal: async (plan, code, over) => {
        const result = await preflight(plan, over);
        expect(result.failures.map((failure) => failure.code)).toEqual([code]);
        expect(result.ok).toBe(false);
        expect(result.failures[0]?.itemId).toBe(plan.items[0]?.itemId);
      },
    };
  }

  /** Changes a plan and signs it again, as a buggy planner could. */
  function resign(plan: OperationPlan, change: Partial<OperationPlan["items"][number]>) {
    const altered = { ...plan, items: plan.items.map((item) => ({ ...item, ...change })) };
    return { ...altered, planDigest: computePlanDigest(altered) };
  }

  it("passes on an unchanged directory and changes nothing itself", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    expect(await world.preflight(plan)).toEqual({
      ok: true,
      failures: [],
      warnings: [],
      checkedAt: expect.any(String),
    });
    expect((await fs.readdir(world.skillDir)).sort()).toEqual(["SKILL.md", "run.sh"]);
    await expect(fs.lstat(world.archiveDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a plan that is expired, tampered, unconfirmed, exported or outdated", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    const codes = async (candidate: OperationPlan, over?: Partial<PreflightInput>) =>
      (await world.preflight(candidate, over)).failures.map((failure) => failure.code);

    const expiry = Date.parse(plan.expiresAt);
    expect(await codes(plan, { now: new Date(expiry) })).toEqual([]);
    expect(await codes(plan, { now: new Date(expiry + 1) })).toEqual(["plan-expired"]);
    expect(await codes({ ...plan, expiresAt: "2099-01-01T00:00:00.000Z" })).toEqual([
      "plan-tampered",
    ]);
    expect(await codes(plan, { expectedPlanDigest: "0".repeat(64) })).toEqual(["digest-mismatch"]);
    expect(await codes(plan, { policy: { ...world.policy, policyVersion: 4 } })).toEqual([
      "policy-changed",
    ]);
    expect(await codes(await world.plan("archive", world.skillDir, { dryRunOnly: true }))).toEqual([
      "dry-run-only",
    ]);
    const blocked = { ...plan, blockers: ["blocked"] };
    expect(await codes({ ...blocked, planDigest: computePlanDigest(blocked) })).toEqual([
      "plan-has-blockers",
    ]);
    const empty = { ...plan, items: [] };
    expect(await codes({ ...empty, planDigest: computePlanDigest(empty) })).toEqual([
      "plan-has-blockers",
    ]);
  });

  it("rejects a script changed to equal size and mtime", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    const script = path.join(world.skillDir, "run.sh");
    const before = await fs.stat(script);
    await fs.writeFile(script, "echo two\n", "utf8");
    await fs.utimes(script, before.atime, before.mtime);
    expect((await fs.stat(script)).size).toBe(before.size);
    await world.expectRefusal(plan, "content-changed");
  });

  it("rejects a target that vanished", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    await fs.rm(world.skillDir, { recursive: true });
    await world.expectRefusal(plan, "target-missing");
  });

  it("rejects a target whose approved root was removed", async () => {
    const world = await newWorld();
    const external = await addSkill(world.extraRoot, "", "external");
    const plan = await world.plan("archive", external);
    expect((await world.preflight(plan)).ok).toBe(true);
    await world.expectRefusal(plan, "outside-boundary", { approvedRootPaths: [] });
  });

  it("rejects a grant that is gone although the version was not bumped", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    await world.expectRefusal(plan, "permission-denied", {
      policy: { ...world.policy, grants: [grant(world.homeDir)] },
    });
  });

  it("rejects a directory that became managed after planning", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    await fs.writeFile(path.join(world.skillDir, HUB_MANAGED_MARKER), "{}", "utf8");
    await world.expectRefusal(plan, "ownership-changed");
  });

  it.runIf(honorsModeBits)("rejects a target or parent that became read-only", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    const parent = path.dirname(world.skillDir);
    try {
      await fs.chmod(world.skillDir, 0o555);
      await world.expectRefusal(plan, "ownership-changed");
      await fs.chmod(world.skillDir, 0o755);
      await fs.chmod(parent, 0o555);
      await world.expectRefusal(plan, "parent-not-writable");
    } finally {
      await fs.chmod(parent, 0o755);
      await fs.chmod(world.skillDir, 0o755);
    }
  });

  it("warns when a directory has no digest to verify", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    const [item] = plan.items;
    const unverified = resign(plan, { target: { ...item!.target, treeDigest: null } });
    const result = await world.preflight(unverified);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining("could not be verified")]);
  });

  it("rejects an archive destination that exists or lies outside the archive", async () => {
    const world = await newWorld();
    const plan = await world.plan("archive", world.skillDir);
    const destination = plan.items[0]!.destinationPath!;
    await fs.mkdir(destination, { recursive: true });
    await world.expectRefusal(plan, "destination-exists");

    for (const destinationPath of [
      path.join(world.homeDir, "elsewhere", "demo"),
      `${world.archiveDir}${path.sep}..${path.sep}demo`,
      [world.archiveDir, "a", "..", "demo", "copy"].join(path.sep),
      world.archiveDir,
    ]) {
      await world.expectRefusal(resign(plan, { destinationPath }), "invalid-destination");
    }
  });

  describe.runIf(isPosix)("with symlinks", () => {
    async function linkInto(world: World, target: string, name = "demo"): Promise<string> {
      const linkPath = path.join(world.homeDir, ".claude/skills", name);
      await fs.symlink(target, linkPath);
      return linkPath;
    }

    it("passes for unlinking, archiving and removing unchanged links", async () => {
      const world = await newWorld();
      const linkPath = await linkInto(world, "../../.agents/skills/demo");
      const brokenPath = await makeBrokenSymlink(world.homeDir, ".claude/skills");
      for (const [kind, target] of [
        ["unlink-symlink", linkPath],
        ["archive", linkPath],
        ["remove-broken-symlink", brokenPath],
      ] as const) {
        const result = await world.preflight(await world.plan(kind, target));
        expect(result.failures, kind).toEqual([]);
      }
    });

    it("rejects a link re-pointed after planning", async () => {
      const world = await newWorld();
      const other = await addSkill(world.homeDir, ".agents/skills", "other");
      const linkPath = await linkInto(world, world.skillDir);
      const plan = await world.plan("unlink-symlink", linkPath);
      await fs.unlink(linkPath);
      await fs.symlink(other, linkPath);
      await world.expectRefusal(plan, "symlink-target-changed");
    });

    it("rejects a swap further along the chain that keeps the link text", async () => {
      const world = await newWorld();
      const other = await addSkill(world.homeDir, ".agents/skills", "other");
      const hop = path.join(world.homeDir, "hop");
      await fs.symlink(world.skillDir, hop);
      const linkPath = await linkInto(world, hop);
      const plan = await world.plan("unlink-symlink", linkPath);
      await fs.unlink(hop);
      await fs.symlink(other, hop);
      await world.expectRefusal(plan, "symlink-target-changed");
    });

    it("rejects a link that now leads outside the approved boundary", async () => {
      const world = await newWorld();
      const external = await addSkill(world.extraRoot, "", "external");
      const plan = await world.plan("unlink-symlink", await linkInto(world, external));
      expect((await world.preflight(plan)).ok).toBe(true);
      await world.expectRefusal(plan, "outside-boundary", { approvedRootPaths: [] });
    });

    it("rejects removing a link that is no longer broken", async () => {
      const world = await newWorld();
      const linkPath = await makeBrokenSymlink(world.homeDir, ".claude/skills");
      const plan = await world.plan("remove-broken-symlink", linkPath);
      await fs.mkdir(path.join(path.dirname(linkPath), "does-not-exist"));
      await world.expectRefusal(plan, "symlink-target-changed");
    });

    it("rejects an entry replaced by another type", async () => {
      const world = await newWorld();
      const archive = await world.plan("archive", world.skillDir);
      const moved = path.join(world.homeDir, "moved");
      await fs.rename(world.skillDir, moved);
      await fs.symlink(moved, world.skillDir);
      await world.expectRefusal(archive, "type-mismatch");
    });

    it("rejects an archive directory redirected elsewhere by a link", async () => {
      const world = await newWorld();
      const plan = await world.plan("archive", world.skillDir);
      const elsewhere = await makeDir(world.homeDir, "elsewhere");
      await fs.mkdir(world.archiveDir, { recursive: true });
      const skillArchive = path.join(world.archiveDir, "demo");
      await fs.symlink(elsewhere, skillArchive);
      await world.expectRefusal(plan, "invalid-destination");
      await fs.rm(elsewhere, { recursive: true });
      await world.expectRefusal(plan, "invalid-destination");
    });

    it("restores a link only while its backup is unchanged", async () => {
      const world = await newWorld();
      const linkPath = await linkInto(world, "../../.agents/skills/demo");
      const { restorePlan, backupPath } = await archiveThenPlanRestore(world, linkPath);
      expect((await world.preflight(restorePlan)).failures).toEqual([]);
      await fs.unlink(backupPath);
      await fs.symlink("/etc", backupPath);
      await world.expectRefusal(restorePlan, "symlink-target-changed");
    });
  });

  /** Applies an archive plan by hand, then plans its reversal. */
  async function archiveThenPlanRestore(world: World, lexicalPath: string) {
    const archivePlan = await world.plan("archive", lexicalPath);
    expect((await world.preflight(archivePlan)).ok).toBe(true);
    const backupPath = archivePlan.items[0]!.destinationPath!;
    await fs.mkdir(path.dirname(backupPath), { recursive: true });
    await fs.rename(lexicalPath, backupPath);
    const restorePlan = await world.plan("restore", lexicalPath, {
      restoreOperationId: "op-1",
      journalRecords: [journaled(archivePlan)],
    });
    return { restorePlan, backupPath };
  }

  it("passes a restore onto the free original location", async () => {
    const world = await newWorld();
    const { restorePlan } = await archiveThenPlanRestore(world, world.skillDir);
    expect(restorePlan.items[0]?.destinationPath).toBe(world.skillDir);
    expect(await world.preflight(restorePlan)).toMatchObject({ ok: true, warnings: [] });
  });

  it("rejects a restore once the original location is taken", async () => {
    const world = await newWorld();
    const { restorePlan } = await archiveThenPlanRestore(world, world.skillDir);
    await fs.mkdir(world.skillDir);
    await world.expectRefusal(restorePlan, "destination-exists");
  });

  it("rejects a restore whose backup changed, vanished or lies elsewhere", async () => {
    const world = await newWorld();
    const { restorePlan, backupPath } = await archiveThenPlanRestore(world, world.skillDir);
    const outside = await addSkill(world.homeDir, "elsewhere", "demo");
    await world.expectRefusal(resign(restorePlan, { backupPath: outside }), "invalid-destination");
    await fs.appendFile(path.join(backupPath, "run.sh"), "# edited\n");
    await world.expectRefusal(restorePlan, "content-changed");
    await fs.rm(backupPath, { recursive: true });
    await world.expectRefusal(restorePlan, "backup-missing");
  });

  it("rejects a restore whose destination directory is gone or no longer granted", async () => {
    const world = await newWorld();
    const { restorePlan } = await archiveThenPlanRestore(world, world.skillDir);
    await world.expectRefusal(restorePlan, "permission-denied", {
      policy: { ...world.policy, grants: [grant(path.dirname(world.skillDir), ["archive-owned"])] },
    });
    await fs.rm(path.dirname(world.skillDir), { recursive: true });
    await world.expectRefusal(restorePlan, "invalid-destination");
  });
});
