import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AdapterRegistry,
  DeclarativePlatformAdapter,
  type PlatformAdapter,
} from "../../src/core/platform-registry/adapter.js";
import {
  AGENTS_SHARED_ROOT_GROUP,
  BUILTIN_PLATFORM_ENTRIES,
  SHARED_ROOT_GROUPS,
} from "../../src/core/platform-registry/builtin-platforms.data.js";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { PlatformRegistry, RegistryError } from "../../src/core/platform-registry/registry.js";
import { resolvePlatforms } from "../../src/core/platform-registry/resolve.js";
import type { TreeDigestResult } from "../../src/shared/contracts/skills.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { customPlatformInputSchema } from "../../src/shared/schemas/custom-platform.js";
import {
  platformDefinitionSchema,
  type PlatformDefinition,
} from "../../src/shared/schemas/platform.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);

const EXPECTED_SHARED_AGENTS_PLATFORMS = [
  "codex",
  "antigravity",
  "cline",
  "deep-agents",
  "dexto",
  "firebender",
  "grok",
  "kimi-code-cli",
  "warp",
];

/** A user's own definition, as platforms.custom.json would hold it. */
function customDefinition(id: string, displayName: string): PlatformDefinition {
  return platformDefinitionSchema.parse({
    id,
    displayName,
    category: "custom",
    globalRootCandidates: [
      { path: `$HOME/.${id}-custom/skills`, os: ["darwin", "linux", "win32"], priority: 100 },
    ],
    projectRootPatterns: [`.${id}-custom/skills`],
  });
}

describe("builtin platform registry data", () => {
  it("registers exactly 60 platforms with unique ids", () => {
    const defs = loadBuiltinPlatforms();
    expect(defs).toHaveLength(60);
    expect(new Set(defs.map((d) => d.id)).size).toBe(60);
  });

  it("validates every entry against the PlatformDefinition schema", () => {
    // loadBuiltinPlatforms parses with Zod and throws on any invalid entry.
    expect(() => loadBuiltinPlatforms()).not.toThrow();
  });

  it("splits into 54 coding and 6 lobster platforms (plan Appendix A)", () => {
    const defs = loadBuiltinPlatforms();
    expect(defs.filter((d) => d.category === "coding")).toHaveLength(54);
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

  it("marks exactly the 9 platforms reading $HOME/.agents/skills as the shared group", () => {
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

  it("marks only the shared $HOME/.agents signal as sharedRootOnly", () => {
    const byId = new Map(loadBuiltinPlatforms().map((d) => [d.id, d]));
    expect(byId.get("warp")?.detectionSignals).toEqual([
      { kind: "directory", path: "$HOME/.agents", sharedRootOnly: true },
    ]);
    expect(byId.get("codex")?.detectionSignals).toEqual([
      { kind: "directory", path: "$HOME/.agents", sharedRootOnly: true },
      { kind: "directory", path: "$HOME/.codex" },
    ]);
    for (const def of byId.values()) {
      for (const signal of def.detectionSignals) {
        expect(signal.sharedRootOnly === true, `${def.id}: ${signal.path}`).toBe(
          signal.path === "$HOME/.agents",
        );
      }
    }
  });

  it("registers Grok Build with its documented paths and open runtime questions", () => {
    const grok = loadBuiltinPlatforms().find((d) => d.id === "grok");
    expect(grok).toMatchObject({
      displayName: "Grok Build",
      category: "coding",
      projectRootPatterns: [".grok/skills", ".agents/skills", ".cursor/skills"],
      aliases: ["grok-build"],
      supportsSymlinks: "unknown",
      nativeDisableSupport: "unknown",
      docsVerified: true,
      needsRuntimeVerification: true,
    });
    expect(grok?.globalRootCandidates.map((c) => c.path)).toEqual([
      "$HOME/.grok/skills",
      "$HOME/.agents/skills",
    ]);
  });

  it("forwards metadata only where an entry declares it", () => {
    const byId = new Map(loadBuiltinPlatforms().map((d) => [d.id, d]));
    expect(byId.get("claude-code")).toMatchObject({
      supportsSymlinks: true,
      nativeDisableSupport: true,
      docsVerified: true,
      needsRuntimeVerification: false,
    });
    expect(byId.get("cursor")).toMatchObject({
      docsVerified: false,
      needsRuntimeVerification: true,
    });
    expect(byId.get("windsurf")).not.toHaveProperty("docsVerified");
    expect(byId.get("windsurf")).not.toHaveProperty("supportsSymlinks");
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
    expect(registry.listAll()).toHaveLength(61);

    const updated = registry.updateCustom("my-agent", { displayName: "Renamed Agent" });
    expect(updated.displayName).toBe("Renamed Agent");

    registry.removeCustom("my-agent");
    expect(registry.listAll()).toHaveLength(60);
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

describe("custom platforms shadowed by a builtin", () => {
  const customGrok = customDefinition("grok", "My Grok Wrapper");
  const customOther = customDefinition("my-agent", "My Agent");

  it("preserves and reports a custom platform whose id a builtin now claims", () => {
    const registry = new PlatformRegistry(loadBuiltinPlatforms(), [customGrok, customOther]);

    expect(registry.listShadowedCustom()).toEqual([customGrok]);
    expect(registry.listCollisions()).toEqual([
      {
        id: "grok",
        customDisplayName: "My Grok Wrapper",
        builtinDisplayName: "Grok Build",
        reason: "builtin-shadowed-custom",
      },
    ]);
    expect(registry.listPersistedCustom()).toHaveLength(2);
    expect(registry.listPersistedCustom()).toEqual(
      expect.arrayContaining([customGrok, customOther]),
    );

    // The builtin stays the only active "grok".
    expect(registry.get("grok")?.displayName).toBe("Grok Build");
    expect(registry.listCustom()).toEqual([customOther]);
    expect(registry.listAll().filter((d) => d.id === "grok")).toHaveLength(1);
    expect(registry.listAll()).toHaveLength(61);
  });

  it("keeps the shadowed definition through later edits of other custom platforms", () => {
    const registry = new PlatformRegistry(loadBuiltinPlatforms(), [customGrok, customOther]);
    registry.updateCustom("my-agent", { displayName: "Renamed" });
    registry.removeCustom("my-agent");
    expect(registry.listPersistedCustom()).toEqual([customGrok]);
    expect(() => registry.removeCustom("grok")).toThrowError(RegistryError);
    expect(registry.listPersistedCustom()).toEqual([customGrok]);
  });

  it("reports nothing when no ids collide", () => {
    const registry = new PlatformRegistry(loadBuiltinPlatforms(), [customOther]);
    expect(registry.listCollisions()).toEqual([]);
    expect(registry.listShadowedCustom()).toEqual([]);
    expect(registry.listPersistedCustom()).toEqual([customOther]);
  });
});

describe("evidence-based detection and adapters", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newHome(): Promise<string> {
    const home = await makeTmpHome();
    homes.push(home);
    return home.homeDir;
  }

  function builtin(id: string): PlatformDefinition {
    const def = loadBuiltinPlatforms().find((d) => d.id === id);
    if (def === undefined) {
      throw new Error(`missing builtin: ${id}`);
    }
    return def;
  }

  it("does not treat the shared root alone as an installation", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "demo");

    const { platforms } = await resolvePlatforms(loadBuiltinPlatforms(), { homeDir, os: HOST_OS });

    const present = platforms.filter((p) => p.evidenceLevel === "directory-present");
    expect(present.map((p) => p.id).sort()).toEqual([...EXPECTED_SHARED_AGENTS_PLATFORMS].sort());
    expect(platforms.filter((p) => p.detection === "detected")).toEqual([]);
    expect(platforms.find((p) => p.id === "claude-code")?.evidenceLevel).toBe("candidate");

    expect(platforms.find((p) => p.id === "codex")?.evidence).toEqual([
      { kind: "shared-root-only", path: path.join(homeDir, ".agents", "skills"), exists: true },
      { kind: "candidate-root", path: path.join(homeDir, ".codex", "skills"), exists: false },
      { kind: "shared-root-only", path: path.join(homeDir, ".agents"), exists: true },
      { kind: "config-dir", path: path.join(homeDir, ".codex"), exists: false },
    ]);
  });

  it("reports installation-detected once a product-specific directory exists", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "demo");
    await makeDir(homeDir, ".claude");
    await makeDir(homeDir, ".grok");

    const { platforms } = await resolvePlatforms(loadBuiltinPlatforms(), { homeDir, os: HOST_OS });
    const detected = platforms.filter((p) => p.detection === "detected");
    expect(detected.map((p) => p.id)).toEqual(["claude-code", "grok"]);
    expect(detected.every((p) => p.evidenceLevel === "installation-detected")).toBe(true);
    expect(platforms.find((p) => p.id === "warp")?.evidenceLevel).toBe("directory-present");
  });

  it.skipIf(process.platform === "win32")(
    "counts a product directory symlinked to the shared root as the product's own",
    async () => {
      const homeDir = await newHome();
      await addSkill(homeDir, ".agents/skills", "demo");
      await makeDir(homeDir, ".codex");
      await fs.symlink(
        path.join(homeDir, ".agents", "skills"),
        path.join(homeDir, ".codex", "skills"),
      );
      const { platforms } = await resolvePlatforms([builtin("codex")], { homeDir, os: HOST_OS });
      expect(platforms[0]?.evidenceLevel).toBe("installation-detected");
      expect(platforms[0]?.evidence).toContainEqual({
        kind: "candidate-root",
        path: path.join(homeDir, ".codex", "skills"),
        exists: true,
      });
    },
  );

  it("uses config files as evidence", async () => {
    const homeDir = await newHome();
    await fs.writeFile(path.join(homeDir, ".my-agent.json"), "{}", "utf8");
    const def: PlatformDefinition = {
      ...customDefinition("my-agent", "My Agent"),
      detectionSignals: [{ kind: "file", path: "$HOME/.my-agent.json" }],
    };
    const { platforms } = await resolvePlatforms([def], { homeDir, os: HOST_OS });
    expect(platforms[0]?.detection).toBe("detected");
    expect(platforms[0]?.evidence).toContainEqual({
      kind: "config-file",
      path: path.join(homeDir, ".my-agent.json"),
      exists: true,
    });
  });

  it("computes peers from peerDefs while returning only the requested platform", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "demo");
    const ctx = { homeDir, os: HOST_OS };
    const full = await resolvePlatforms(loadBuiltinPlatforms(), ctx);
    const expected = full.platforms.find((p) => p.id === "codex");

    const single = await resolvePlatforms([builtin("codex")], {
      ...ctx,
      peerDefs: loadBuiltinPlatforms(),
    });
    expect(single.platforms).toEqual([expected]);
    expect(single.platforms[0]?.globalRoots[0]?.sharedWithPlatformIds).toHaveLength(8);
    // Only Codex's own two roots, each with its complete observer list.
    expect(single.scanRoots).toEqual(
      full.scanRoots.filter((root) => root.platformIds.includes("codex")),
    );
    expect(single.scanRoots).toHaveLength(2);

    const alone = await resolvePlatforms([builtin("codex")], ctx);
    expect(alone.platforms[0]?.globalRoots[0]?.sharedWithPlatformIds).toEqual([]);
  });

  it("wraps any definition in a discovery-only declarative adapter", async () => {
    const homeDir = await newHome();
    await makeDir(homeDir, ".grok");
    const adapter = new DeclarativePlatformAdapter(builtin("grok"));

    expect(adapter.id).toBe("grok");
    expect(adapter.capabilities()).toEqual({
      supportsSymlinks: "unknown",
      nativeDisableSupport: "unknown",
      supportsProjectRoots: true,
      supportsSharedRoots: true,
      readOnlyByDefault: true,
    });
    expect(
      new DeclarativePlatformAdapter(customDefinition("my-agent", "My Agent")).capabilities(),
    ).toMatchObject({ supportsSymlinks: "unknown", supportsSharedRoots: false });

    const found = await adapter.discover({ homeDir, os: HOST_OS });
    expect(found.platform.id).toBe("grok");
    expect(found.platform.evidenceLevel).toBe("installation-detected");
    expect(found.scanRoots).toHaveLength(2);

    for (const kind of ["unlink-symlink", "remove-broken-symlink", "archive", "restore"] as const) {
      const plan = adapter.planOperation({ kind, instanceIds: ["instance-1"] });
      expect(plan.supported).toBe(false);
    }
  });

  it("validates package structure without product-specific rules", () => {
    const adapter = new DeclarativePlatformAdapter(builtin("grok"));
    const manifest = (paths: string[], complete = true): TreeDigestResult => ({
      formatVersion: 1,
      algorithm: "sha256",
      digest: complete ? "d".repeat(64) : null,
      entries: paths.map((entryPath) => ({
        path: entryPath,
        type: "file",
        sizeBytes: 1,
        digest: "e".repeat(64),
        executable: false,
      })),
      complete,
      incompleteReasons: complete ? [] : ["file-limit"],
    });
    const codes = (value: TreeDigestResult): string[] =>
      adapter.validatePackage(value).issues.map((issue) => issue.code);

    expect(adapter.validatePackage(manifest(["SKILL.md", "scripts/run..sh"]))).toEqual({
      valid: true,
      issues: [],
    });
    expect(codes(manifest(["nested/SKILL.md"]))).toEqual(["missing-skill-md"]);
    expect(codes(manifest(["SKILL.md"], false))).toEqual(["incomplete-manifest"]);
    for (const unsafe of ["../evil", "/etc/passwd", "C:/evil", "a\\b", "a/../../b"]) {
      expect(codes(manifest(["SKILL.md", unsafe])), unsafe).toEqual(["unsafe-path"]);
    }
  });

  it("prefers trusted adapters for builtins and falls back to declarative ones", () => {
    const registry = new PlatformRegistry(loadBuiltinPlatforms(), [
      customDefinition("my-agent", "My Agent"),
    ]);
    const trustedCodex: PlatformAdapter = new DeclarativePlatformAdapter(builtin("codex"));
    const adapters = new AdapterRegistry(registry, [trustedCodex]);

    expect(adapters.get("codex")).toBe(trustedCodex);
    expect(adapters.isTrusted("codex")).toBe(true);
    expect(adapters.get("grok")).toBeInstanceOf(DeclarativePlatformAdapter);
    expect(adapters.isTrusted("grok")).toBe(false);
    expect(adapters.get("my-agent")).toBeInstanceOf(DeclarativePlatformAdapter);
    expect(adapters.get("does-not-exist")).toBeUndefined();
  });

  it("never lets a custom platform id claim a trusted adapter", () => {
    const custom = customDefinition("my-agent", "My Agent");
    const registry = new PlatformRegistry(loadBuiltinPlatforms(), [custom]);
    expect(() => new AdapterRegistry(registry, [new DeclarativePlatformAdapter(custom)])).toThrow(
      /built-in platform id/,
    );
    const codex = new DeclarativePlatformAdapter(builtin("codex"));
    expect(() => new AdapterRegistry(registry, [codex, codex])).toThrow(/duplicate/);
  });
});
