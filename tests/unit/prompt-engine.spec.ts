import { describe, expect, it } from "vitest";
import { generatePrompt } from "../../src/core/prompt-engine/generate.js";
import { promptTemplates } from "../../src/core/prompt-engine/templates/index.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import type { PromptRequest } from "../../src/shared/contracts/prompts.js";

function snapshot(): ScanSnapshot {
  return {
    schemaVersion: 1,
    scanId: "20260717T120000000Z-abcdef",
    generatedAt: "2026-07-17T12:00:00.000Z",
    os: "darwin",
    homeDir: "/Users/test",
    projects: [],
    roots: [
      {
        rootId: "root",
        path: "/Users/test/.agents/skills",
        realPath: "/Users/test/.agents/skills",
        scope: "global",
        projectId: null,
        platformIds: ["codex", "claude-code"],
        status: "exists-with-skills",
        scanned: true,
        instanceCount: 1,
        sourceLabel: "Central Skills",
        issues: [],
      },
    ],
    groups: [],
    variants: [
      {
        id: "variant",
        groupId: "group",
        skillMdHash: "skill-hash",
        manifestHash: "manifest-hash",
        name: "Shared Skill",
        description: null,
        frontmatter: { name: "Shared Skill" },
        rawFrontmatterPreview: null,
        instanceIds: ["instance"],
        health: { errorCount: 0, warningCount: 1, infoCount: 0 },
      },
    ],
    instances: [
      {
        id: "instance",
        variantId: "variant",
        lexicalPath: "/Users/test/.agents/skills/shared-skill",
        resolvedPath: "/Users/test/source/shared-skill",
        skillMdPath: "/Users/test/.agents/skills/shared-skill/SKILL.md",
        scope: "global",
        linkType: "symlink",
        symlinkTarget: "/Users/test/source/shared-skill",
        readOnly: false,
        projectId: null,
        sourceRootId: "root",
        modifiedAt: null,
        sizeBytes: 100,
        fileCount: 2,
        treeTruncated: false,
        nestedSkillDirs: [],
        issues: [],
      },
    ],
    observations: [
      {
        id: "obs-codex",
        platformId: "codex",
        instanceId: "instance",
        rootId: "root",
        sourceKind: "shared",
        effectiveScope: "global",
        readOnly: false,
        detectedAt: "2026-07-17T12:00:00.000Z",
      },
      {
        id: "obs-claude",
        platformId: "claude-code",
        instanceId: "instance",
        rootId: "root",
        sourceKind: "shared",
        effectiveScope: "global",
        readOnly: false,
        detectedAt: "2026-07-17T12:00:00.000Z",
      },
    ],
    trees: {},
    stats: {
      startedAt: "2026-07-17T12:00:00.000Z",
      durationMs: 1,
      rootsResolved: 1,
      rootsScanned: 1,
      groupCount: 1,
      variantCount: 1,
      instanceCount: 1,
      observationCount: 2,
      issueCount: 1,
      hashCacheHits: 0,
      hashCacheMisses: 1,
    },
  };
}

const baseRequest: PromptRequest = {
  action: "delete",
  targetVariantId: "variant",
  selectedInstanceIds: ["instance"],
  selectedPlatformIds: ["codex"],
  mode: "safe",
  agentFlavor: "codex",
  saveHistory: false,
};

describe("Prompt engine", () => {
  it("keeps the seven Phase 5 action templates stable", () => {
    expect(
      promptTemplates().map(({ action, label, requiresInstruction, mutation }) => ({
        action,
        label,
        requiresInstruction,
        mutation,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "action": "inspect",
          "label": "Inspect",
          "mutation": false,
          "requiresInstruction": false,
        },
        {
          "action": "edit",
          "label": "Edit",
          "mutation": true,
          "requiresInstruction": true,
        },
        {
          "action": "disable",
          "label": "Disable",
          "mutation": true,
          "requiresInstruction": false,
        },
        {
          "action": "unlink",
          "label": "Unlink",
          "mutation": true,
          "requiresInstruction": false,
        },
        {
          "action": "archive",
          "label": "Archive",
          "mutation": true,
          "requiresInstruction": false,
        },
        {
          "action": "delete",
          "label": "Delete",
          "mutation": true,
          "requiresInstruction": false,
        },
        {
          "action": "repair-link",
          "label": "Repair link",
          "mutation": true,
          "requiresInstruction": false,
        },
      ]
    `);
  });

  it("generates deterministic archive-first delete prompts with exact impact", () => {
    const input = {
      snapshot: snapshot(),
      request: baseRequest,
      configDir: "/Users/test/.agent-skill-hub",
      platforms: [
        {
          id: "codex",
          displayName: "Codex",
          category: "coding" as const,
          globalRootCandidates: [],
          projectRootPatterns: [],
          detectionSignals: [],
          enabledByDefault: true,
        },
        {
          id: "claude-code",
          displayName: "Claude Code",
          category: "coding" as const,
          globalRootCandidates: [],
          projectRootPatterns: [],
          detectionSignals: [],
          enabledByDefault: true,
        },
      ],
    };
    const first = generatePrompt(input);
    const second = generatePrompt(input);

    expect(second).toEqual(first);
    expect(first.riskLevel).toBe("high");
    expect(first.affectedPaths).toEqual([
      "/Users/test/.agents/skills/shared-skill",
      "/Users/test/source/shared-skill",
    ]);
    expect(first.affectedPlatforms).toEqual(["claude-code", "codex"]);
    expect(first.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("shared by multiple platforms"),
        expect.stringContaining("narrower than actual visibility"),
        expect.stringContaining("Permanent deletion is not authorized"),
      ]),
    );
    expect(first.prompt).toContain(
      "Archive the selected instances instead of permanently deleting them.",
    );
    expect(first.prompt).toContain("Do not permanently delete in this task.");
    expect(first.prompt).toContain(
      "/Users/test/.agent-skill-hub/archive/Shared-Skill/20260717T120000000Z-abcdef/shared-skill-instance",
    );
    expect(first.prompt).not.toContain("# shared skill body");
  });

  it("keeps non-mutating inspection low risk even on a shared root", () => {
    const result = generatePrompt({
      snapshot: snapshot(),
      request: { ...baseRequest, action: "inspect", selectedPlatformIds: [] },
      configDir: "/Users/test/.agent-skill-hub",
      platforms: [],
    });
    expect(result.riskLevel).toBe("low");
    expect(result.prompt).toContain("without modifying anything");
  });

  describe("reverse symlink impact", () => {
    const REAL = "/Users/test/.agents/skills/demo";
    const LINK = "/Users/test/.claude/skills/demo";

    /** ~/.agents/skills/demo (codex) with ~/.claude/skills/demo linking to it (claude-code). */
    function linkedSnapshot(): ScanSnapshot {
      const base = snapshot();
      const [root] = base.roots;
      const [variant] = base.variants;
      const [instance] = base.instances;
      const [observation] = base.observations;
      if (!root || !variant || !instance || !observation) {
        throw new Error("incomplete base fixture");
      }
      return {
        ...base,
        roots: [
          { ...root, rootId: "agents", platformIds: ["codex"] },
          {
            ...root,
            rootId: "claude",
            path: "/Users/test/.claude/skills",
            realPath: "/Users/test/.claude/skills",
            platformIds: ["claude-code"],
          },
        ],
        variants: [{ ...variant, instanceIds: ["real", "link"] }],
        instances: [
          {
            ...instance,
            id: "real",
            lexicalPath: REAL,
            resolvedPath: REAL,
            linkType: "directory",
            symlinkTarget: null,
            sourceRootId: "agents",
          },
          {
            ...instance,
            id: "link",
            lexicalPath: LINK,
            resolvedPath: REAL,
            linkType: "symlink",
            symlinkTarget: REAL,
            sourceRootId: "claude",
          },
        ],
        observations: [
          { ...observation, id: "o1", platformId: "codex", instanceId: "real", rootId: "agents" },
          {
            ...observation,
            id: "o2",
            platformId: "claude-code",
            instanceId: "link",
            rootId: "claude",
          },
        ],
      };
    }

    function generate(
      action: PromptRequest["action"],
      selectedInstanceIds: string[],
      overrides: { snapshot?: ScanSnapshot; selectedPlatformIds?: string[] } = {},
    ) {
      return generatePrompt({
        snapshot: overrides.snapshot ?? linkedSnapshot(),
        request: {
          ...baseRequest,
          action,
          selectedInstanceIds,
          selectedPlatformIds: overrides.selectedPlatformIds ?? [],
        },
        configDir: "/Users/test/.agent-skill-hub",
        platforms: [],
      });
    }

    it.each(["archive", "delete", "disable", "edit"] as const)(
      "surfaces the dependent link and its platform when only the real directory is selected for %s",
      (action) => {
        const result = generate(action, ["real"]);

        expect(result.riskLevel).toBe("high");
        expect(result.affectedPlatforms).toEqual(["claude-code", "codex"]);
        expect(result.affectedPaths).toEqual([REAL, LINK]);
        expect(result.indirectAffectedInstanceIds).toEqual(["link"]);
        expect(result.indirectAffectedPaths).toEqual([LINK]);
        expect(result.unknownExternalDependents).toBe(false);
        expect(result.impacts).toEqual([
          expect.objectContaining({
            instanceId: "real",
            platformIds: ["codex"],
            indirectDependentInstanceIds: ["link"],
            indirectPlatformIds: ["claude-code"],
            unknownExternalDependents: false,
          }),
        ]);
        expect(result.warnings).toContainEqual(
          expect.stringMatching(/^HIGH: 1 dependent symlink\/alias instance.*claude-code\.$/),
        );

        const impactSection = result.prompt
          .split("## Complete observed impact")[1]
          ?.split("\n## ")[0];
        expect(impactSection).toContain(`- ${LINK} (symlink -> ${REAL}; platforms: claude-code)`);
        expect(impactSection).toContain("Unknown external dependents: none indicated");
      },
    );

    it("keeps inspect low risk while surfacing dependents", () => {
      const result = generate("inspect", ["real"]);
      expect(result.riskLevel).toBe("low");
      expect(result.indirectAffectedInstanceIds).toEqual(["link"]);
      expect(result.affectedPlatforms).toEqual(["claude-code", "codex"]);
      expect(result.warnings).toEqual([]);
      expect(result.prompt).toContain(`- ${LINK} (symlink`);
    });

    it.each(["unlink", "repair-link", "archive"] as const)(
      "does not report the target as affected when only the leaf link is selected for %s",
      (action) => {
        const result = generate(action, ["link"]);
        expect(result.riskLevel).toBe("medium");
        expect(result.affectedPlatforms).toEqual(["claude-code"]);
        expect(result.indirectAffectedInstanceIds).toEqual([]);
        expect(result.indirectAffectedPaths).toEqual([]);
        expect(result.warnings).toEqual([]);
      },
    );

    it("reports the target when an edit is made through the leaf link", () => {
      const result = generate("edit", ["link"]);
      expect(result.riskLevel).toBe("high");
      expect(result.indirectAffectedInstanceIds).toEqual(["real"]);
      expect(result.affectedPlatforms).toEqual(["claude-code", "codex"]);
    });

    it("stays high risk but lists no unselected dependents when every instance is selected", () => {
      const result = generate("archive", ["real", "link"]);
      expect(result.riskLevel).toBe("high");
      expect(result.indirectAffectedInstanceIds).toEqual([]);
      expect(result.affectedPlatforms).toEqual(["claude-code", "codex"]);
    });

    it("warns when the platform scope omits an indirect platform and still rejects it as scope", () => {
      const result = generate("archive", ["real"], { selectedPlatformIds: ["codex"] });
      expect(result.warnings).toContainEqual(
        expect.stringContaining("scope does not cover claude-code"),
      );
      expect(() => generate("archive", ["real"], { selectedPlatformIds: ["claude-code"] })).toThrow(
        "does not observe any selected instance",
      );
    });

    it("flags dependents that unscanned roots may hide", () => {
      const base = linkedSnapshot();
      const [root] = base.roots;
      if (!root) {
        throw new Error("incomplete base fixture");
      }
      const result = generate("archive", ["link"], {
        snapshot: {
          ...base,
          roots: [
            ...base.roots,
            { ...root, rootId: "external", status: "external-symlink", scanned: false },
          ],
        },
      });
      expect(result.unknownExternalDependents).toBe(true);
      expect(result.impacts[0]?.unknownExternalDependents).toBe(true);
      expect(result.warnings).toContainEqual(expect.stringContaining("could not be scanned"));
      expect(result.prompt).toContain("Unknown external dependents: possible.");
    });
  });
});
