import { describe, expect, it } from "vitest";
import {
  AGENTS_SHARED_ROOT_GROUP,
  BUILTIN_PLATFORM_ENTRIES,
  SHARED_ROOT_GROUPS,
} from "../../src/core/platform-registry/builtin-platforms.data.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PlatformRegistry, RegistryError } from "../../src/core/platform-registry/registry.js";
import { customPlatformInputSchema } from "../../src/shared/schemas/custom-platform.js";

const EXPECTED_SHARED_AGENTS_PLATFORMS = [
  "codex",
  "antigravity",
  "cline",
  "deep-agents",
  "dexto",
  "firebender",
  "kimi-code-cli",
  "warp",
];

describe("builtin platform registry data", () => {
  it("registers exactly 59 platforms with unique ids", () => {
    const defs = loadBuiltinPlatforms();
    expect(defs).toHaveLength(59);
    expect(new Set(defs.map((d) => d.id)).size).toBe(59);
  });

  it("validates every entry against the PlatformDefinition schema", () => {
    // loadBuiltinPlatforms parses with Zod and throws on any invalid entry.
    expect(() => loadBuiltinPlatforms()).not.toThrow();
  });

  it("splits into 53 coding and 6 lobster platforms (plan Appendix A)", () => {
    const defs = loadBuiltinPlatforms();
    expect(defs.filter((d) => d.category === "coding")).toHaveLength(53);
    expect(defs.filter((d) => d.category === "lobster")).toHaveLength(6);
    expect(defs.filter((d) => d.category === "custom")).toHaveLength(0);
  });

  it("keeps both Codex candidate paths with descending priority (upstream issue #15)", () => {
    const codex = loadBuiltinPlatforms().find((d) => d.id === "codex");
    expect(codex).toBeDefined();
    expect(codex?.globalRootCandidates.map((c) => c.path)).toEqual([
      "$HOME/.agents/skills",
      "$HOME/.codex/skills",
    ]);
    expect(codex?.globalRootCandidates.map((c) => c.priority)).toEqual([100, 90]);
  });

  it("marks exactly the 8 platforms reading $HOME/.agents/skills as the shared group", () => {
    const members = loadBuiltinPlatforms()
      .filter((d) => d.sharedRootGroup === AGENTS_SHARED_ROOT_GROUP)
      .map((d) => d.id);
    expect(members.sort()).toEqual([...EXPECTED_SHARED_AGENTS_PLATFORMS].sort());
    for (const id of members) {
      const def = loadBuiltinPlatforms().find((d) => d.id === id);
      expect(def?.globalRootCandidates.some((c) => c.path === "$HOME/.agents/skills")).toBe(true);
    }
  });

  it("models Central Skills as a shared root, not a platform", () => {
    expect(loadBuiltinPlatforms().some((d) => d.id === "central")).toBe(false);
    expect(SHARED_ROOT_GROUPS.map((g) => g.id)).toContain(AGENTS_SHARED_ROOT_GROUP);
    expect(SHARED_ROOT_GROUPS[0]?.template).toBe("$HOME/.agents/skills");
  });

  it("uses $HOME-rooted global candidates and relative project patterns everywhere", () => {
    for (const def of loadBuiltinPlatforms()) {
      for (const candidate of def.globalRootCandidates) {
        expect(candidate.path.startsWith("$HOME/"), `${def.id}: ${candidate.path}`).toBe(true);
        expect(candidate.os).toEqual(["darwin", "linux", "win32"]);
      }
      expect(def.globalRootCandidates.length).toBeGreaterThan(0);
      expect(def.projectRootPatterns.length).toBeGreaterThan(0);
      for (const pattern of def.projectRootPatterns) {
        expect(pattern.startsWith("/"), `${def.id}: ${pattern}`).toBe(false);
        expect(pattern.includes(".."), `${def.id}: ${pattern}`).toBe(false);
      }
    }
  });

  it("derives detection signals from the product config directory", () => {
    const claude = loadBuiltinPlatforms().find((d) => d.id === "claude-code");
    expect(claude?.detectionSignals).toEqual([{ kind: "directory", path: "$HOME/.claude" }]);
  });

  it("spot-checks entries against plan Appendix A", () => {
    const byId = new Map(BUILTIN_PLATFORM_ENTRIES.map((e) => [e.id, e]));
    expect(byId.get("claude-code")?.globalRootTemplates).toEqual(["$HOME/.claude/skills"]);
    expect(byId.get("windsurf")?.globalRootTemplates).toEqual(["$HOME/.codeium/windsurf/skills"]);
    expect(byId.get("pi")?.globalRootTemplates).toEqual(["$HOME/.pi/agent/skills"]);
    expect(byId.get("pi")?.projectRootPatterns).toEqual([".pi/skills"]);
    expect(byId.get("openclaw")?.projectRootPatterns).toEqual(["skills", ".openclaw/skills"]);
    expect(byId.get("trae-cn")?.projectRootPatterns).toEqual([".trae/skills", ".trae-cn/skills"]);
    expect(byId.get("workbuddy")?.globalRootTemplates).toEqual([
      "$HOME/.workbuddy/skills-marketplace/skills",
    ]);
  });
});

describe("PlatformRegistry CRUD", () => {
  function makeRegistry(): PlatformRegistry {
    return new PlatformRegistry(loadBuiltinPlatforms(), []);
  }

  const input = customPlatformInputSchema.parse({
    id: "my-agent",
    displayName: "My Agent",
    globalRootCandidates: [
      { path: "$HOME/.my-agent/skills", os: ["darwin", "linux", "win32"], priority: 100 },
    ],
    projectRootPatterns: [".my-agent/skills"],
  });

  it("adds, lists, updates and removes custom platforms", () => {
    const registry = makeRegistry();
    const created = registry.addCustom(input);
    expect(created.category).toBe("custom");
    expect(registry.listAll()).toHaveLength(60);

    const updated = registry.updateCustom("my-agent", { displayName: "Renamed Agent" });
    expect(updated.displayName).toBe("Renamed Agent");

    registry.removeCustom("my-agent");
    expect(registry.listAll()).toHaveLength(59);
  });

  it("rejects ids that collide with builtin platforms", () => {
    const registry = makeRegistry();
    expect(() => registry.addCustom({ ...input, id: "claude-code" })).toThrowError(RegistryError);
    try {
      registry.addCustom({ ...input, id: "claude-code" });
    } catch (error) {
      expect((error as RegistryError).code).toBe("duplicate-id");
    }
  });

  it("refuses to mutate builtin platforms", () => {
    const registry = makeRegistry();
    expect(() => registry.updateCustom("claude-code", { displayName: "x" })).toThrowError(
      RegistryError,
    );
    expect(() => registry.removeCustom("claude-code")).toThrowError(RegistryError);
  });

  it("reports unknown custom platforms as not-found", () => {
    const registry = makeRegistry();
    try {
      registry.removeCustom("nope");
      expect.unreachable();
    } catch (error) {
      expect((error as RegistryError).code).toBe("not-found");
    }
  });
});
