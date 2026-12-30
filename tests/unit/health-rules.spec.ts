import { describe, expect, it } from "vitest";
import { evaluateHealth } from "../../src/core/health/evaluate.js";
import type { PlatformDto } from "../../src/shared/contracts/platforms.js";
import type { SnapshotRootDto } from "../../src/shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillIssue,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";
import { HEALTH_RULES } from "../../src/shared/health-rules.js";

const RULE_CODES = [
  "broken-symlink",
  "missing-skill-md",
  "invalid-frontmatter",
  "missing-name",
  "duplicate-copy",
  "content-conflict",
  "unreadable-path",
  "external-symlink-target",
  "nested-shadowing",
  "ambiguous-platform-root",
  "oversized-file",
  "path-escape",
  "name-path-mismatch",
  "shared-root-mutation-risk",
  "read-only-managed-source",
] as const;

const RULE_SEVERITIES = [
  "error",
  "warning",
  "warning",
  "warning",
  "info",
  "warning",
  "error",
  "warning",
  "warning",
  "warning",
  "info",
  "error",
  "info",
  "warning",
  "info",
] as const;

function root(
  rootId: string,
  path: string,
  platformIds: string[],
  issues: SkillIssue[] = [],
): SnapshotRootDto {
  return {
    rootId,
    path,
    realPath: path,
    scope: "global",
    projectId: null,
    platformIds,
    status: "exists-with-skills",
    scanned: true,
    instanceCount: 1,
    sourceLabel: null,
    issues,
  };
}

function instance(
  id: string,
  variantId: string,
  lexicalPath: string,
  sourceRootId: string,
  over: Partial<SkillInstanceDto> = {},
): SkillInstanceDto {
  return {
    id,
    variantId,
    lexicalPath,
    resolvedPath: lexicalPath,
    skillMdPath: `${lexicalPath}/SKILL.md`,
    scope: "global",
    linkType: "directory",
    symlinkTarget: null,
    readOnly: false,
    projectId: null,
    sourceRootId,
    modifiedAt: null,
    sizeBytes: 10,
    fileCount: 1,
    treeTruncated: false,
    nestedSkillDirs: [],
    issues: [],
    ...over,
  };
}

function variant(
  id: string,
  groupId: string,
  name: string,
  skillMdHash: string,
  instanceIds: string[],
): SkillVariantDto {
  return {
    id,
    groupId,
    skillMdHash,
    manifestHash: `manifest-${id}`,
    name,
    description: null,
    frontmatter: { name },
    rawFrontmatterPreview: null,
    instanceIds,
    health: { errorCount: 0, warningCount: 0, infoCount: 0 },
  };
}

function platform(rootIds: string[]): PlatformDto {
  return {
    id: "agent-a",
    displayName: "Agent A",
    category: "coding",
    builtin: true,
    enabledByDefault: true,
    sharedRootGroup: null,
    detection: "detected",
    globalRoots: rootIds.map((rootId, index) => ({
      rootId,
      template: `$HOME/.agent-${index}/skills`,
      expandedPath: `/home/.agent-${index}/skills`,
      os: ["linux"],
      priority: 100 - index,
      status: "exists-with-skills",
      linkType: "directory",
      realPath: `/home/.agent-${index}/skills`,
      skillDirCount: 1,
      sharedWithPlatformIds: [],
    })),
    projectRootPatterns: [],
  };
}

describe("Phase 4 health rules", () => {
  it("defines H001-H015 with the exact planned codes and severities", () => {
    const rules = Object.values(HEALTH_RULES);
    expect(rules.map((rule) => rule.id)).toEqual(
      Array.from({ length: 15 }, (_, index) => `H${String(index + 1).padStart(3, "0")}`),
    );
    expect(rules.map((rule) => rule.code)).toEqual(RULE_CODES);
    expect(rules.map((rule) => rule.severity)).toEqual(RULE_SEVERITIES);
  });

  it("normalizes scanner findings and derives relationship-based problems", () => {
    const scannerIssues: SkillIssue[] = [
      { code: "broken-symlink", severity: "warning", message: "broken" },
      { code: "missing-skill-md", severity: "error", message: "missing" },
      { code: "invalid-frontmatter", severity: "info", message: "yaml" },
      { code: "missing-name", severity: "error", message: "name" },
      { code: "unreadable-path", severity: "warning", message: "permissions" },
      { code: "external-symlink-target", severity: "error", message: "external" },
      { code: "oversized-file", severity: "error", message: "large" },
    ];
    const roots = [
      root("root-a", "/home/.agent-0/skills", ["agent-a", "agent-b"]),
      root("root-b", "/home/.agent-1/skills", ["agent-a"]),
    ];
    const instances = [
      instance("i1", "v1", "/home/.agent-0/skills/local-dir", "root-a", {
        readOnly: true,
        nestedSkillDirs: ["examples/inner"],
        issues: scannerIssues,
      }),
      instance("i2", "v1", "/home/.agent-1/skills/second-copy", "root-b"),
      instance("i3", "v2", "/home/.agent-0/skills/conflict", "root-a", {
        resolvedPath: "/outside/conflict",
      }),
    ];
    const variants = [
      variant("v1", "g1", "Completely Different", "hash-a", ["i1", "i2"]),
      variant("v2", "g1", "Completely Different", "hash-b", ["i3"]),
    ];
    const groups: SkillGroupDto[] = [
      {
        id: "g1",
        normalizedName: "completely different",
        displayName: "Completely Different",
        variantIds: ["v1", "v2"],
        instanceCount: 3,
        platformIds: ["agent-a", "agent-b"],
      },
    ];
    const observations: PlatformObservationDto[] = [
      {
        id: "o1",
        platformId: "agent-a",
        instanceId: "i1",
        rootId: "root-a",
        sourceKind: "plugin",
        effectiveScope: "global",
        readOnly: true,
        detectedAt: "2026-07-17T00:00:00.000Z",
      },
    ];

    const result = evaluateHealth({
      os: "linux",
      approvedRealDirs: ["/home"],
      roots,
      platforms: [platform(["root-a", "root-b"])],
      groups,
      variants,
      instances,
      observations,
    });

    const i1 = result.instances.find((item) => item.id === "i1");
    expect(i1?.issues.map((issue) => issue.ruleId)).toEqual([
      "H001",
      "H002",
      "H003",
      "H004",
      "H005",
      "H006",
      "H007",
      "H008",
      "H009",
      "H011",
      "H013",
      "H015",
    ]);
    expect(i1?.issues.map((issue) => issue.severity)).toEqual([
      "error",
      "warning",
      "warning",
      "warning",
      "info",
      "warning",
      "error",
      "warning",
      "warning",
      "info",
      "info",
      "info",
    ]);

    expect(result.instances.find((item) => item.id === "i3")?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "H006", code: "content-conflict" }),
        expect.objectContaining({ ruleId: "H012", code: "path-escape", severity: "error" }),
      ]),
    );
    expect(result.roots.find((item) => item.rootId === "root-a")?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "H010", code: "ambiguous-platform-root" }),
        expect.objectContaining({ ruleId: "H014", code: "shared-root-mutation-risk" }),
      ]),
    );
    expect(result.variants.find((item) => item.id === "v1")?.health).toEqual({
      errorCount: 2,
      warningCount: 7,
      infoCount: 6,
    });
  });

  it("does not flag aliases of one real root or naming-style-only differences", () => {
    const oneRoot = root("root-a", "/home/.agents/skills", ["agent-a"]);
    const oneVariant = variant("v1", "g1", "My Skill", "hash-a", ["i1"]);
    const result = evaluateHealth({
      os: "linux",
      approvedRealDirs: ["/home"],
      roots: [oneRoot],
      platforms: [
        {
          ...platform(["root-a", "root-a"]),
          globalRoots: platform(["root-a", "root-a"]).globalRoots.map((candidate) => ({
            ...candidate,
            realPath: "/home/.agents/skills",
          })),
        },
      ],
      groups: [
        {
          id: "g1",
          normalizedName: "my skill",
          displayName: "My Skill",
          variantIds: ["v1"],
          instanceCount: 1,
          platformIds: ["agent-a"],
        },
      ],
      variants: [oneVariant],
      instances: [instance("i1", "v1", "/home/.agents/skills/my-skill", "root-a")],
      observations: [],
    });

    expect(result.instances[0]?.issues).toEqual([]);
    expect(result.roots[0]?.issues).toEqual([]);
  });

  describe("package content digests", () => {
    const DIGEST_A = "a".repeat(64);
    const DIGEST_B = "b".repeat(64);
    type Content = Pick<SkillInstanceDto, "treeDigest" | "contentComplete">;
    const verified = (treeDigest: string): Content => ({ treeDigest, contentComplete: true });
    const INCOMPLETE: Content = { treeDigest: null, contentComplete: false };

    /** Installs one copy per content record, all sharing one variant and SKILL.md. */
    function evaluateCopies(copies: Content[], onVariant: Content = {}) {
      const instances = copies.map((content, index) =>
        instance(`i${index}`, "v1", `/home/.agents/skills/copy-${index}/my-skill`, "root-a", {
          ...content,
        }),
      );
      const result = evaluateHealth({
        os: "linux",
        approvedRealDirs: ["/home"],
        roots: [root("root-a", "/home/.agents/skills", ["agent-a"])],
        platforms: [],
        groups: [
          {
            id: "g1",
            normalizedName: "my skill",
            displayName: "My Skill",
            variantIds: ["v1"],
            instanceCount: copies.length,
            platformIds: ["agent-a"],
          },
        ],
        variants: [
          {
            ...variant(
              "v1",
              "g1",
              "My Skill",
              "hash-a",
              instances.map((item) => item.id),
            ),
            ...onVariant,
          },
        ],
        instances,
        observations: [],
      });
      return result.instances.map((item) => item.issues);
    }

    const ruleIds = (issues: SkillIssue[][]) =>
      issues.map((list) => list.map((issue) => issue.ruleId));

    it("reports H006, not H005, for one SKILL.md with different equal-size scripts", () => {
      const issues = evaluateCopies([verified(DIGEST_A), verified(DIGEST_B)]);
      expect(ruleIds(issues)).toEqual([["H006"], ["H006"]]);
      expect(issues[0]?.[0]?.message).toContain("2 differing package content digests");
    });

    it("reports H005 only among copies sharing a verified digest", () => {
      expect(ruleIds(evaluateCopies([verified(DIGEST_A), verified(DIGEST_A)]))).toEqual([
        ["H005"],
        ["H005"],
      ]);
      expect(
        ruleIds(evaluateCopies([verified(DIGEST_A), verified(DIGEST_A), verified(DIGEST_B)])),
      ).toEqual([["H005", "H006"], ["H005", "H006"], ["H006"]]);
      expect(ruleIds(evaluateCopies([verified(DIGEST_A), verified(DIGEST_A), INCOMPLETE]))).toEqual(
        [["H005"], ["H005"], []],
      );
    });

    it("never reports H005 for copies whose content is incomplete", () => {
      expect(ruleIds(evaluateCopies([INCOMPLETE, INCOMPLETE]))).toEqual([[], []]);
      expect(ruleIds(evaluateCopies([verified(DIGEST_A), INCOMPLETE]))).toEqual([[], []]);
      expect(ruleIds(evaluateCopies([{}, {}], INCOMPLETE))).toEqual([[], []]);
    });

    it("keeps fingerprint-based H005 when no digest was ever recorded", () => {
      expect(ruleIds(evaluateCopies([{}, {}]))).toEqual([["H005"], ["H005"]]);
    });
  });
});
