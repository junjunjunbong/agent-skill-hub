import type {
  ChangesResponse,
  DiffInstanceRefDto,
  ScanHistoryResponse,
  SnapshotDiffDto,
} from "../../src/shared/contracts/changes.js";

const baseId = "20260717T010000000Z-aaaaaa";
const targetId = "20260717T020000000Z-bbbbbb";

const stats = {
  startedAt: "2026-07-17T00:00:00.000Z",
  durationMs: 12,
  rootsResolved: 1,
  rootsScanned: 1,
  groupCount: 4,
  variantCount: 4,
  instanceCount: 4,
  observationCount: 4,
  issueCount: 1,
  hashCacheHits: 3,
  hashCacheMisses: 1,
};

export const scanHistoryFixture: ScanHistoryResponse = {
  currentScanId: targetId,
  scans: [
    {
      scanId: targetId,
      generatedAt: "2026-07-17T02:00:00.000Z",
      isCurrent: true,
      stats,
    },
    {
      scanId: baseId,
      generatedAt: "2026-07-17T01:00:00.000Z",
      isCurrent: false,
      stats,
    },
  ],
};

function ref(id: string, path: string, name = id): DiffInstanceRefDto {
  return {
    id,
    variantId: `variant-${id}`,
    groupId: `group-${id}`,
    name,
    path,
    resolvedPath: path,
    scope: "global",
    linkType: "directory",
    platformIds: ["claude-code"],
  };
}

const added = ref("added", "/skills/added", "Added skill");
const removed = ref("removed", "/skills/removed", "Removed skill");
const modifiedBefore = ref("modified", "/skills/modified", "Modified skill");
const modifiedAfter = { ...modifiedBefore, variantId: "variant-modified-new" };
const movedBefore = ref("moved-old", "/skills/old-place", "Moved skill");
const movedAfter = { ...movedBefore, id: "moved-new", path: "/skills/new-place" };
const link = { ...ref("link", "/skills/link", "Linked skill"), linkType: "symlink" as const };

export const snapshotDiffFixture: SnapshotDiffDto = {
  base: scanHistoryFixture.scans[1]!,
  target: scanHistoryFixture.scans[0]!,
  summary: {
    total: 9,
    added: 1,
    removed: 1,
    modified: 1,
    moved: 1,
    linksAdded: 1,
    linksRemoved: 1,
    newProblems: 1,
    resolvedProblems: 1,
    platformVisibilityChanges: 1,
  },
  added: [added],
  removed: [removed],
  modified: [{ before: modifiedBefore, after: modifiedAfter, fields: ["skill-md"] }],
  moved: [
    {
      before: movedBefore,
      after: movedAfter,
      confidence: "high",
      contentModified: false,
    },
  ],
  linksAdded: [{ instance: link, target: "/source/skill" }],
  linksRemoved: [{ instance: link, target: "/source/old-skill" }],
  newProblems: [
    {
      id: "new-problem",
      ruleId: "H001",
      code: "broken-symlink",
      title: "Broken symlink",
      severity: "error",
      message: "target is missing",
      target: {
        kind: "instance",
        id: link.id,
        label: link.name,
        path: link.path,
        variantId: link.variantId,
        platformIds: link.platformIds,
      },
    },
  ],
  resolvedProblems: [
    {
      id: "resolved-problem",
      ruleId: "H004",
      code: "missing-name",
      title: "Missing name",
      severity: "warning",
      message: "name was missing",
      target: {
        kind: "instance",
        id: removed.id,
        label: removed.name,
        path: removed.path,
        variantId: removed.variantId,
        platformIds: removed.platformIds,
      },
    },
  ],
  platformVisibilityChanges: [
    {
      platformId: "codex",
      visible: true,
      before: modifiedBefore,
      after: { ...modifiedAfter, platformIds: ["claude-code", "codex"] },
    },
  ],
};

export const changesFixture: ChangesResponse = { diff: snapshotDiffFixture };
