import { describe, expect, it } from "vitest";
import { collectProblems, problemsResponse } from "../../src/core/health/problems.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";

function snapshot(): ScanSnapshot {
  return {
    schemaVersion: 1,
    scanId: "20260717T000000000Z-abcdef",
    generatedAt: "2026-07-17T00:00:00.000Z",
    os: "linux",
    homeDir: "/home/test",
    projects: [],
    roots: [
      {
        rootId: "root-1",
        path: "/home/test/.agents/skills",
        realPath: "/home/test/.agents/skills",
        scope: "global",
        projectId: null,
        platformIds: ["codex", "warp"],
        status: "exists-with-skills",
        scanned: true,
        instanceCount: 1,
        sourceLabel: "Central Skills",
        issues: [
          {
            ruleId: "H014",
            code: "shared-root-mutation-risk",
            severity: "warning",
            message: "shared root",
          },
          { code: "scan-depth-exceeded", severity: "info", message: "depth 6" },
        ],
      },
    ],
    groups: [],
    variants: [
      {
        id: "variant-1",
        groupId: "group-1",
        skillMdHash: "hash",
        manifestHash: "manifest",
        name: "Demo Skill",
        description: null,
        frontmatter: { name: "Demo Skill" },
        rawFrontmatterPreview: null,
        instanceIds: ["instance-1"],
        health: { errorCount: 1, warningCount: 0, infoCount: 0 },
      },
    ],
    instances: [
      {
        id: "instance-1",
        variantId: "variant-1",
        lexicalPath: "/home/test/.agents/skills/demo-skill",
        resolvedPath: "/home/test/.agents/skills/demo-skill",
        skillMdPath: null,
        scope: "global",
        linkType: "symlink",
        symlinkTarget: "missing",
        readOnly: false,
        projectId: null,
        sourceRootId: "root-1",
        modifiedAt: null,
        sizeBytes: null,
        fileCount: null,
        treeTruncated: false,
        nestedSkillDirs: [],
        // Legacy persisted snapshots may have a health code without ruleId.
        issues: [{ code: "broken-symlink", severity: "warning", message: "target missing" }],
      },
    ],
    observations: [
      {
        id: "observation-1",
        platformId: "codex",
        instanceId: "instance-1",
        rootId: "root-1",
        sourceKind: "shared",
        effectiveScope: "global",
        readOnly: false,
        detectedAt: "2026-07-17T00:00:00.000Z",
      },
    ],
    trees: {},
    stats: {
      startedAt: "2026-07-17T00:00:00.000Z",
      durationMs: 1,
      rootsResolved: 1,
      rootsScanned: 1,
      groupCount: 1,
      variantCount: 1,
      instanceCount: 1,
      observationCount: 1,
      issueCount: 3,
      hashCacheHits: 0,
      hashCacheMisses: 0,
    },
  };
}

describe("Problems projection", () => {
  it("unifies instance and root issues with canonical rules and targets", () => {
    const problems = collectProblems(snapshot());

    expect(problems.map((problem) => problem.ruleId)).toEqual(["H001", "H014", null]);
    expect(problems[0]).toMatchObject({
      title: "Broken symlink",
      severity: "error",
      target: {
        kind: "instance",
        label: "Demo Skill",
        platformIds: ["codex"],
      },
    });
    expect(problems[1]).toMatchObject({
      target: { kind: "root", label: "Central Skills", platformIds: ["codex", "warp"] },
    });
    expect(problems[2]).toMatchObject({
      ruleId: null,
      title: "Scan depth exceeded",
      severity: "info",
    });
  });

  it("keeps health problem ids stable when explanatory text changes", () => {
    const first = collectProblems(snapshot())[0];
    const changed = snapshot();
    const issue = changed.instances[0]?.issues[0];
    if (issue !== undefined) {
      issue.message = "a different explanation";
    }
    const second = collectProblems(changed)[0];
    expect(second?.id).toBe(first?.id);
  });

  it("summarizes severities and rules and returns an honest empty response", () => {
    expect(problemsResponse(snapshot()).summary).toEqual({
      total: 3,
      errorCount: 1,
      warningCount: 1,
      infoCount: 1,
      byRule: { H001: 1, H014: 1 },
    });
    expect(problemsResponse(null)).toEqual({
      scanId: null,
      generatedAt: null,
      summary: { total: 0, errorCount: 0, warningCount: 0, infoCount: 0, byRule: {} },
      problems: [],
    });
  });
});
