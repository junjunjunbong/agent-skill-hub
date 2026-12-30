import { describe, expect, it } from "vitest";
import {
  assembleInventory,
  type RootScanInput,
  type ScannedEntry,
} from "../../src/core/identity/assemble.js";
import { normalizeSkillName } from "../../src/core/identity/normalize.js";
import { sha256Hex } from "../../src/core/ids.js";
import type { CollectedTree } from "../../src/core/scanner/collect.js";
import type { SkillMdRecord } from "../../src/core/scanner/skill-md-cache.js";
import type { WalkedSkillDir } from "../../src/core/scanner/walk.js";

const OS = "linux" as const;
const DETECTED_AT = "2026-07-17T00:00:00.000Z";

function walked(lexicalPath: string, over: Partial<WalkedSkillDir> = {}): WalkedSkillDir {
  return {
    lexicalPath,
    realPath: lexicalPath,
    linkType: "directory",
    symlinkTarget: null,
    hasSkillMd: true,
    skillMdPath: `${lexicalPath}/SKILL.md`,
    depth: 1,
    issues: [],
    ...over,
  };
}

function skillMd(name: string, sha256: string, over: Partial<SkillMdRecord> = {}): SkillMdRecord {
  return {
    frontmatter: { name },
    name,
    description: null,
    frontmatterValid: true,
    rawPreview: null,
    issues: [],
    sha256,
    sizeBytes: 42,
    contentTruncated: false,
    ...over,
  };
}

function tree(manifestHash: string): CollectedTree {
  return {
    entries: [{ path: "SKILL.md", kind: "file", sizeBytes: 42, modifiedAt: DETECTED_AT }],
    truncated: false,
    fileCount: 1,
    totalSizeBytes: 42,
    latestModifiedAt: DETECTED_AT,
    nestedSkillDirs: [],
    manifestHash,
    issues: [],
  };
}

function entry(
  lexicalPath: string,
  name: string,
  sha256: string,
  manifestHash: string,
  over: Partial<WalkedSkillDir> = {},
): ScannedEntry {
  return {
    walked: walked(lexicalPath, over),
    skillMd: skillMd(name, sha256),
    tree: tree(manifestHash),
  };
}

function root(
  rootId: string,
  platformIds: string[],
  entries: ScannedEntry[],
  over: Partial<RootScanInput> = {},
): RootScanInput {
  return {
    rootId,
    scope: "global",
    projectId: null,
    observers: platformIds.map((platformId) => ({ platformId, sourceKind: "native" as const })),
    entries,
    ...over,
  };
}

describe("assembleInventory", () => {
  it("groups same name + same content into ONE variant with two instances", () => {
    const result = assembleInventory(
      [
        root("root-a", ["claude-code"], [entry("/h/.claude/skills/dup", "dup", "sha1", "m1")]),
        root("root-b", ["cursor"], [entry("/h/.cursor/skills/dup", "dup", "sha1", "m1")]),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.groups).toHaveLength(1);
    expect(result.variants).toHaveLength(1);
    expect(result.instances).toHaveLength(2);
    expect(result.variants[0]?.instanceIds).toHaveLength(2);
    expect(result.groups[0]?.platformIds).toEqual(["claude-code", "cursor"]);
  });

  it("keeps same name + different content as separate variants in one group", () => {
    const result = assembleInventory(
      [
        root("root-a", ["claude-code"], [entry("/h/.claude/skills/fmt", "fmt", "sha1", "m1")]),
        root("root-b", ["cursor"], [entry("/h/.cursor/skills/fmt", "fmt", "sha2", "m2")]),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.groups).toHaveLength(1);
    expect(result.variants).toHaveLength(2);
    expect(result.groups[0]?.variantIds).toHaveLength(2);
    expect(result.groups[0]?.instanceCount).toBe(2);
  });

  it("merges plain directories sharing one real path into one instance with unioned observations", () => {
    const canonical = entry("/h/.agents/skills/shared", "shared", "sha1", "m1");
    const aliased = entry("/h/.claude/skills/shared", "shared", "sha1", "m1", {
      realPath: "/h/.agents/skills/shared",
    });
    const result = assembleInventory(
      [
        root("root-agents", ["codex", "warp"], [canonical]),
        root("root-claude", ["claude-code"], [aliased]),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instances).toHaveLength(1);
    const instance = result.instances[0];
    // The canonical lexical path (lexical == real) wins.
    expect(instance?.lexicalPath).toBe("/h/.agents/skills/shared");
    const observers = result.observations.map((obs) => obs.platformId).sort();
    expect(observers).toEqual(["claude-code", "codex", "warp"]);
    expect(new Set(result.observations.map((obs) => obs.instanceId)).size).toBe(1);
  });

  it("keeps a leaf symlink as its own instance next to its target", () => {
    const target = entry("/h/.agents/skills/tool", "tool", "sha1", "m1");
    const link = entry("/h/.claude/skills/tool", "tool", "sha1", "m1", {
      linkType: "symlink",
      realPath: "/h/.agents/skills/tool",
      symlinkTarget: "../../.agents/skills/tool",
    });
    const result = assembleInventory(
      [root("root-agents", ["codex"], [target]), root("root-claude", ["claude-code"], [link])],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instances).toHaveLength(2);
    // Same content: still one variant realized by both instances.
    expect(result.variants).toHaveLength(1);
    const linkInstance = result.instances.find((i) => i.linkType === "symlink");
    expect(linkInstance?.symlinkTarget).toBe("../../.agents/skills/tool");
  });

  it("dedupes the same lexical path reached from two roots and unions platforms", () => {
    const shared = entry("/h/.agents/skills/one", "one", "sha1", "m1");
    const result = assembleInventory(
      [
        root("root-x", ["codex"], [shared]),
        root("root-x", ["warp"], [shared], { rootId: "root-x" }),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instances).toHaveLength(1);
    expect(result.observations).toHaveLength(2);
  });

  it("carries project scope and id onto instances and observations", () => {
    const result = assembleInventory(
      [
        root("root-p", ["claude-code"], [entry("/w/proj/.claude/skills/s", "s", "sha1", "m1")], {
          scope: "project",
          projectId: "project-1",
        }),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instances[0]?.scope).toBe("project");
    expect(result.instances[0]?.projectId).toBe("project-1");
    expect(result.observations[0]?.effectiveScope).toBe("project");
  });

  // rootId hashes the real path, so aliased global/project roots share one id
  // (exactly what runScan produces): scope must not be tracked per rootId.
  it.each([
    ["one lexical path", "/h/.codex/skills", "/h/.codex/skills"],
    ["global root aliasing the project root", "/h/.codex/skills", "/w/proj/.codex/skills"],
    ["project root aliasing the global root", "/h/.codex/skills", "/h/.codex/skills", "/w/proj/s"],
  ])(
    "keeps both global and project observations for a shared rootId: %s",
    (_label, globalRoot, realRoot, projectRoot = realRoot) => {
      const at = (rootPath: string) =>
        entry(`${rootPath}/s`, "s", "sha1", "m1", { realPath: `${realRoot}/s` });
      const inputs = [
        root("shared-id", ["codex"], [at(globalRoot)], { lexicalPath: globalRoot }),
        root("shared-id", ["codex"], [at(projectRoot)], {
          lexicalPath: projectRoot,
          scope: "project",
          projectId: "project-1",
        }),
      ];
      for (const roots of [inputs, [...inputs].reverse()]) {
        const result = assembleInventory(roots, { os: OS, detectedAt: DETECTED_AT });
        expect(result.instances).toHaveLength(1);
        expect(result.observations.map((obs) => [obs.effectiveScope, obs.rootLexicalPath])).toEqual(
          [
            ["global", globalRoot],
            ["project", projectRoot],
          ],
        );
        expect(new Set(result.observations.map((obs) => obs.id)).size).toBe(2);
        // The global route keeps its documented id whether or not the alias exists.
        const instanceId = result.instances[0]?.id ?? "";
        expect(result.observations[0]?.id).toBe(sha256Hex(`codex:${instanceId}:shared-id`));
      }
    },
  );

  it("scopes each observation by its own root when rootIds differ", () => {
    const shared = entry("/w/proj/.agents/skills/s", "s", "sha1", "m1");
    const result = assembleInventory(
      [
        root("root-g", ["codex"], [shared]),
        root("root-p", ["warp"], [shared], { scope: "project", projectId: "project-1" }),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.observations.map((obs) => [obs.platformId, obs.effectiveScope])).toEqual([
      ["codex", "global"],
      ["warp", "project"],
    ]);
    expect(result.observations.every((obs) => !("rootLexicalPath" in obs))).toBe(true);
  });

  it("populates ownership and write authority on instances and observations", () => {
    const at = (name: string, over: Partial<WalkedSkillDir>) =>
      entry(`/h/.claude/skills/${name}`, name, `sha-${name}`, `m-${name}`, over);
    const result = assembleInventory(
      [
        root(
          "r1",
          ["claude-code"],
          [
            at("a-writable", { fsWritable: true }),
            at("b-hub", { fsWritable: true, hasHubManagedMarker: true }),
            at("c-locked", { fsWritable: false }),
            at("d-unprobed", {}),
            at("e-vendor", { fsWritable: true }),
          ],
        ),
      ],
      { os: OS, detectedAt: DETECTED_AT, vendorPathHints: [".claude/skills/e-vendor"] },
    );
    expect(
      result.instances.map((i) => [i.ownership, i.writeAuthority, i.readOnly, i.readOnlyReasons]),
    ).toEqual([
      ["local-unmanaged", "writable", false, []],
      ["hub-managed", "writable", false, []],
      ["local-unmanaged", "read-only", true, ["filesystem-readonly"]],
      ["unknown", "read-only", false, ["writability-unverified"]],
      ["vendor-managed", "protected", true, ["vendor-managed-source"]],
    ]);
    expect(result.observations.map((obs) => [obs.ownership, obs.readOnly])).toEqual(
      result.instances.map((i) => [i.ownership, i.readOnly]),
    );
  });

  it("protects an instance reached through any plugin observer, on every route", () => {
    const shared = entry("/h/.agents/skills/s", "s", "sha1", "m1", { fsWritable: true });
    const result = assembleInventory(
      [
        root("r1", ["codex"], [shared]),
        root("r2", [], [shared], {
          observers: [{ platformId: "claude-code", sourceKind: "plugin" }],
        }),
      ],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instances[0]).toMatchObject({
      ownership: "plugin-managed",
      writeAuthority: "protected",
      readOnly: true,
    });
    expect(result.observations.map((obs) => [obs.ownership, obs.readOnly])).toEqual([
      ["plugin-managed", true],
      ["plugin-managed", true],
    ]);
  });

  it("groups by normalized name and keeps issues aggregated into variant health", () => {
    const messy = entry("/h/.claude/skills/a", "  My-Skill ", "sha1", "m1");
    const clean = entry("/h/.cursor/skills/b", "my-skill", "sha1", "m1");
    messy.walked.issues = [{ code: "missing-name", severity: "warning", message: "x" }];
    const result = assembleInventory(
      [root("r1", ["claude-code"], [messy]), root("r2", ["cursor"], [clean])],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.groups).toHaveLength(1);
    expect(normalizeSkillName("  My-Skill ")).toBe("my-skill");
    const withIssue = result.variants.find((v) => v.health.warningCount > 0);
    expect(withIssue?.health.warningCount).toBe(1);
  });

  it("gives problem candidates (no SKILL.md) a directory-name variant", () => {
    const candidate: ScannedEntry = {
      walked: walked("/h/.claude/skills/empty", {
        hasSkillMd: false,
        skillMdPath: null,
        issues: [{ code: "missing-skill-md", severity: "warning", message: "x" }],
      }),
      skillMd: null,
      tree: null,
    };
    const result = assembleInventory([root("r1", ["claude-code"], [candidate])], {
      os: OS,
      detectedAt: DETECTED_AT,
    });
    expect(result.instances).toHaveLength(1);
    expect(result.variants[0]?.name).toBe("empty");
    expect(result.variants[0]?.skillMdHash).toBe("");
    expect(result.instances[0]?.issues.map((issue) => issue.code)).toEqual(["missing-skill-md"]);
  });

  it("counts instances per root for root summaries", () => {
    const shared = entry("/h/.agents/skills/one", "one", "sha1", "m1");
    const other = entry("/h/.claude/skills/two", "two", "sha2", "m2");
    const result = assembleInventory(
      [root("root-a", ["codex"], [shared]), root("root-b", ["claude-code"], [other])],
      { os: OS, detectedAt: DETECTED_AT },
    );
    expect(result.instanceCountByRoot.get("root-a")).toBe(1);
    expect(result.instanceCountByRoot.get("root-b")).toBe(1);
  });
});
