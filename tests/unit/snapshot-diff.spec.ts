import { describe, expect, it } from "vitest";
import { diffSnapshots } from "../../src/core/diff/snapshots.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillInstanceDto,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";

function variant(id: string, groupId: string, name: string, hash: string): SkillVariantDto {
  return {
    id,
    groupId,
    skillMdHash: hash,
    manifestHash: `manifest-${hash}`,
    name,
    description: null,
    frontmatter: { name },
    rawFrontmatterPreview: null,
    instanceIds: [],
    health: { errorCount: 0, warningCount: 0, infoCount: 0 },
  };
}

function instance(
  id: string,
  variantId: string,
  path: string,
  overrides: Partial<SkillInstanceDto> = {},
): SkillInstanceDto {
  return {
    id,
    variantId,
    lexicalPath: path,
    resolvedPath: path,
    skillMdPath: `${path}/SKILL.md`,
    scope: "global",
    linkType: "directory",
    symlinkTarget: null,
    readOnly: false,
    projectId: null,
    sourceRootId: "root",
    modifiedAt: null,
    sizeBytes: 10,
    fileCount: 1,
    treeTruncated: false,
    nestedSkillDirs: [],
    issues: [],
    ...overrides,
  };
}

function observation(instanceId: string, platformId: string): PlatformObservationDto {
  return {
    id: `${instanceId}-${platformId}`,
    platformId,
    instanceId,
    rootId: "root",
    sourceKind: "native",
    effectiveScope: "global",
    readOnly: false,
    detectedAt: "2026-07-17T00:00:00.000Z",
  };
}

function snapshot(
  scanId: string,
  variants: SkillVariantDto[],
  instances: SkillInstanceDto[],
  observations: PlatformObservationDto[],
): ScanSnapshot {
  for (const current of variants) {
    current.instanceIds = instances
      .filter((entry) => entry.variantId === current.id)
      .map((entry) => entry.id);
  }
  return {
    schemaVersion: 1,
    scanId,
    generatedAt:
      scanId === "20260717T010000000Z-aaaaaa"
        ? "2026-07-17T01:00:00.000Z"
        : "2026-07-17T02:00:00.000Z",
    os: "darwin",
    homeDir: "/tmp/home",
    projects: [],
    roots: [],
    groups: [],
    variants,
    instances,
    observations,
    trees: {},
    stats: {
      startedAt: "2026-07-17T00:00:00.000Z",
      durationMs: 1,
      rootsResolved: 1,
      rootsScanned: 1,
      groupCount: 4,
      variantCount: variants.length,
      instanceCount: instances.length,
      observationCount: observations.length,
      issueCount: instances.reduce((count, entry) => count + entry.issues.length, 0),
      hashCacheHits: 0,
      hashCacheMisses: 0,
    },
  };
}

describe("snapshot diff", () => {
  it("reports add/remove/modify/move/link/problem and visibility changes", () => {
    const oldVariants = [
      variant("v-stable", "g-stable", "Stable", "same"),
      variant("v-mod-old", "g-mod", "Modified", "old"),
      variant("v-move", "g-move", "Moved", "move"),
      variant("v-remove", "g-remove", "Removed", "remove"),
    ];
    const newVariants = [
      variant("v-stable", "g-stable", "Stable", "same"),
      variant("v-mod-new", "g-mod", "Modified", "new"),
      variant("v-move", "g-move", "Moved", "move"),
      variant("v-add", "g-add", "Added", "add"),
    ];
    const oldInstances = [
      instance("i-stable", "v-stable", "/skills/stable", {
        issues: [
          {
            ruleId: "H004",
            code: "missing-name",
            severity: "warning",
            message: "name is missing",
          },
        ],
      }),
      instance("i-mod", "v-mod-old", "/skills/modified"),
      instance("i-move-old", "v-move", "/skills/old-place", {
        linkType: "symlink",
        symlinkTarget: "/sources/moved",
      }),
      instance("i-remove", "v-remove", "/skills/removed"),
    ];
    const newInstances = [
      instance("i-stable", "v-stable", "/skills/stable"),
      instance("i-mod", "v-mod-new", "/skills/modified"),
      instance("i-move-new", "v-move", "/skills/new-place", {
        linkType: "symlink",
        symlinkTarget: "/sources/moved",
      }),
      instance("i-add", "v-add", "/skills/added", {
        issues: [
          {
            ruleId: "H001",
            code: "broken-symlink",
            severity: "error",
            message: "target is missing",
          },
        ],
      }),
    ];
    const before = snapshot("20260717T010000000Z-aaaaaa", oldVariants, oldInstances, [
      observation("i-stable", "p1"),
      observation("i-mod", "p1"),
      observation("i-move-old", "p1"),
      observation("i-remove", "p1"),
    ]);
    const after = snapshot("20260717T020000000Z-bbbbbb", newVariants, newInstances, [
      observation("i-stable", "p1"),
      observation("i-stable", "p2"),
      observation("i-mod", "p1"),
      observation("i-move-new", "p1"),
      observation("i-add", "p3"),
    ]);

    const diff = diffSnapshots(before, after);

    expect(diff.added.map((entry) => entry.id)).toEqual(["i-add"]);
    expect(diff.removed.map((entry) => entry.id)).toEqual(["i-remove"]);
    expect(diff.modified).toEqual([
      expect.objectContaining({
        before: expect.objectContaining({ id: "i-mod" }),
        after: expect.objectContaining({ id: "i-mod" }),
        fields: ["skill-md", "files"],
      }),
    ]);
    expect(diff.moved).toEqual([
      expect.objectContaining({
        before: expect.objectContaining({ id: "i-move-old" }),
        after: expect.objectContaining({ id: "i-move-new" }),
        confidence: "high",
        contentModified: false,
      }),
    ]);
    expect(diff.linksAdded.map((entry) => entry.instance.id)).toEqual(["i-move-new"]);
    expect(diff.linksRemoved.map((entry) => entry.instance.id)).toEqual(["i-move-old"]);
    expect(diff.newProblems.map((entry) => entry.ruleId)).toEqual(["H001"]);
    expect(diff.resolvedProblems.map((entry) => entry.ruleId)).toEqual(["H004"]);
    expect(diff.platformVisibilityChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platformId: "p2", visible: true }),
        expect.objectContaining({ platformId: "p3", visible: true }),
        expect.objectContaining({ platformId: "p1", visible: false }),
      ]),
    );
    expect(diff.summary).toEqual({
      total: 11,
      added: 1,
      removed: 1,
      modified: 1,
      moved: 1,
      linksAdded: 1,
      linksRemoved: 1,
      newProblems: 1,
      resolvedProblems: 1,
      platformVisibilityChanges: 3,
    });
  });

  it("estimates only unambiguous same-name modified moves", () => {
    const before = snapshot(
      "20260717T010000000Z-aaaaaa",
      [variant("old", "shared-group", "Skill", "old")],
      [instance("old-id", "old", "/skills/old")],
      [],
    );
    const after = snapshot(
      "20260717T020000000Z-bbbbbb",
      [variant("new", "shared-group", "Skill", "new")],
      [instance("new-id", "new", "/skills/new")],
      [],
    );
    const diff = diffSnapshots(before, after);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.moved[0]).toEqual(
      expect.objectContaining({ confidence: "medium", contentModified: true }),
    );

    before.instances.push(instance("old-id-2", "old", "/skills/old-copy"));
    const ambiguous = diffSnapshots(before, after);
    expect(ambiguous.moved).toEqual([]);
    expect(ambiguous.added).toHaveLength(1);
    expect(ambiguous.removed).toHaveLength(2);
  });

  it("returns an empty diff for the same snapshot", () => {
    const value = snapshot(
      "20260717T010000000Z-aaaaaa",
      [variant("v", "g", "Skill", "hash")],
      [instance("i", "v", "/skills/one")],
      [observation("i", "p1")],
    );
    expect(diffSnapshots(value, value).summary).toEqual({
      total: 0,
      added: 0,
      removed: 0,
      modified: 0,
      moved: 0,
      linksAdded: 0,
      linksRemoved: 0,
      newProblems: 0,
      resolvedProblems: 0,
      platformVisibilityChanges: 0,
    });
  });

  it("carries the same canonical problem across a detected move", () => {
    const issue = {
      ruleId: "H013" as const,
      code: "name-path-mismatch" as const,
      severity: "info" as const,
      message: "name and path differ",
    };
    const before = snapshot(
      "20260717T010000000Z-aaaaaa",
      [variant("v", "g", "Skill", "hash")],
      [instance("old", "v", "/skills/old", { issues: [issue] })],
      [],
    );
    const after = snapshot(
      "20260717T020000000Z-bbbbbb",
      [variant("v", "g", "Skill", "hash")],
      [
        instance("new", "v", "/skills/new", {
          issues: [{ ...issue, message: "updated path explanation" }],
        }),
      ],
      [],
    );
    const diff = diffSnapshots(before, after);
    expect(diff.moved).toHaveLength(1);
    expect(diff.newProblems).toEqual([]);
    expect(diff.resolvedProblems).toEqual([]);
  });

  it("detects an instance file change even when variant identity stays stable", () => {
    const before = snapshot(
      "20260717T010000000Z-aaaaaa",
      [variant("v", "g", "Skill", "hash")],
      [
        instance("i", "v", "/skills/one", {
          modifiedAt: "2026-07-17T01:00:00.000Z",
        }),
      ],
      [],
    );
    const after = snapshot(
      "20260717T020000000Z-bbbbbb",
      [variant("v", "g", "Skill", "hash")],
      [
        instance("i", "v", "/skills/one", {
          modifiedAt: "2026-07-17T02:00:00.000Z",
        }),
      ],
      [],
    );
    expect(diffSnapshots(before, after).modified).toEqual([
      expect.objectContaining({ fields: ["files"] }),
    ]);
  });

  describe("package content digests", () => {
    const DIGEST_A = "a".repeat(64);
    const DIGEST_B = "b".repeat(64);
    type Content = Pick<SkillInstanceDto, "treeDigest" | "contentComplete">;
    const verified = (treeDigest: string): Content => ({ treeDigest, contentComplete: true });
    const INCOMPLETE: Content = { treeDigest: null, contentComplete: false };

    /** Same fast fingerprint on both sides; only paths and digest records vary. */
    function diffOf(
      before: { path: string; content: Content; over?: Partial<SkillInstanceDto> },
      after: { path: string; content: Content; over?: Partial<SkillInstanceDto> },
      recordOn: "instance" | "variant" = "instance",
    ) {
      const side = (scanId: string, { path, content, over }: typeof before): ScanSnapshot => {
        const shared = variant("v", "g", "Skill", "hash");
        const onInstance = recordOn === "instance" ? content : {};
        return snapshot(
          scanId,
          [recordOn === "variant" ? { ...shared, ...content } : shared],
          [instance(path, "v", path, { ...onInstance, ...over })],
          [],
        );
      };
      return diffSnapshots(
        side("20260717T010000000Z-aaaaaa", before),
        side("20260717T020000000Z-bbbbbb", after),
      );
    }

    it.each(["instance", "variant"] as const)(
      "reports an equal-size script edit recorded on the %s as modified files",
      (recordOn) => {
        const diff = diffOf(
          { path: "/skills/one", content: verified(DIGEST_A) },
          { path: "/skills/one", content: verified(DIGEST_B) },
          recordOn,
        );
        expect(diff.modified).toEqual([expect.objectContaining({ fields: ["files"] })]);
        expect(diff.summary.total).toBe(1);
      },
    );

    it("does not report files when verified content only had its mtime touched", () => {
      const diff = diffOf(
        { path: "/skills/one", content: verified(DIGEST_A) },
        {
          path: "/skills/one",
          content: verified(DIGEST_A),
          over: { modifiedAt: "2026-07-17T02:00:00.000Z" },
        },
      );
      expect(diff.summary.total).toBe(0);
    });

    it.each([
      ["incomplete on both sides", INCOMPLETE, INCOMPLETE],
      ["incomplete before", INCOMPLETE, verified(DIGEST_A)],
      ["incomplete after", verified(DIGEST_A), INCOMPLETE],
      ["unrecorded before", {}, verified(DIGEST_A)],
    ])("falls back to metadata when content is %s", (_label, before, after) => {
      const diff = diffOf(
        { path: "/skills/one", content: before },
        { path: "/skills/one", content: after, over: { sizeBytes: 11 } },
      );
      expect(diff.modified).toEqual([expect.objectContaining({ fields: ["files"] })]);
    });

    it("keeps a verified identical move at high confidence", () => {
      const diff = diffOf(
        { path: "/skills/old", content: verified(DIGEST_A) },
        { path: "/skills/new", content: verified(DIGEST_A) },
      );
      expect(diff.moved).toEqual([
        expect.objectContaining({ confidence: "high", contentModified: false }),
      ]);
    });

    it.each(["instance", "variant"] as const)(
      "does not call differing digests on the %s an exact move",
      (recordOn) => {
        const diff = diffOf(
          { path: "/skills/old", content: verified(DIGEST_A) },
          { path: "/skills/new", content: verified(DIGEST_B) },
          recordOn,
        );
        expect(diff.moved).toEqual([
          expect.objectContaining({ confidence: "medium", contentModified: true }),
        ]);
      },
    );

    it.each([
      ["incomplete on both sides", INCOMPLETE, INCOMPLETE],
      ["incomplete before", INCOMPLETE, verified(DIGEST_A)],
      ["incomplete after", verified(DIGEST_A), INCOMPLETE],
      ["unrecorded before", {}, verified(DIGEST_A)],
      [
        "marked incomplete despite a digest",
        { treeDigest: DIGEST_A, contentComplete: false },
        verified(DIGEST_A),
      ],
    ])("never emits a high-confidence move when content is %s", (_label, before, after) => {
      const diff = diffOf(
        { path: "/skills/old", content: before },
        { path: "/skills/new", content: after },
      );
      expect(diff.moved.map((entry) => entry.confidence)).toEqual(["medium"]);
    });
  });
});
