import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { resolvePlatforms } from "../../src/core/platform-registry/resolve.js";
import { expandPathTemplate, normalizePathForId } from "../../src/core/paths.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { addSkill, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";

const SHARED_AGENTS_PLATFORMS = [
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

describe("resolvePlatforms scan plan", () => {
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

  it("resolves all 60 builtins on an empty home: everything missing, nothing throws", async () => {
    const homeDir = await newHome();
    const defs = loadBuiltinPlatforms();
    const { platforms, scanRoots } = await resolvePlatforms(defs, { homeDir, os: HOST_OS });

    expect(platforms).toHaveLength(60);
    for (const platform of platforms) {
      for (const root of platform.globalRoots) {
        expect(root.status).toBe("missing");
      }
      expect(platform.detection).toBe("not-detected");
    }

    // Unique lexical candidate paths must map 1:1 onto scan roots (no duplicates).
    const uniquePaths = new Set(
      defs.flatMap((def) =>
        def.globalRootCandidates.map((candidate) =>
          normalizePathForId(expandPathTemplate(candidate.path, homeDir, HOST_OS), HOST_OS),
        ),
      ),
    );
    expect(scanRoots).toHaveLength(uniquePaths.size);
    expect(scanRoots.every((root) => !root.scannable)).toBe(true);
  });

  it("collapses the shared $HOME/.agents/skills root into ONE scan root with 9 observers", async () => {
    const homeDir = await newHome();
    await addSkill(homeDir, ".agents/skills", "shared-skill");
    await addSkill(homeDir, ".claude/skills", "claude-only-skill");

    const { platforms, scanRoots } = await resolvePlatforms(loadBuiltinPlatforms(), {
      homeDir,
      os: HOST_OS,
    });

    const agentsPath = path.join(homeDir, ".agents", "skills");
    const agentsRoots = scanRoots.filter((root) => root.realPath === agentsPath);
    expect(agentsRoots).toHaveLength(1);
    const agentsRoot = agentsRoots[0];
    expect(agentsRoot?.platformIds.sort()).toEqual([...SHARED_AGENTS_PLATFORMS].sort());
    expect(agentsRoot?.sourceLabel).toBe("Central Skills");
    expect(agentsRoot?.scannable).toBe(true);
    expect(agentsRoot?.status).toBe("exists-with-skills");

    // Each observing platform reports the same rootId and sees the other 8 peers.
    const codex = platforms.find((p) => p.id === "codex");
    const warp = platforms.find((p) => p.id === "warp");
    const codexAgentsRoot = codex?.globalRoots.find((r) => r.template === "$HOME/.agents/skills");
    const warpAgentsRoot = warp?.globalRoots.find((r) => r.template === "$HOME/.agents/skills");
    expect(codexAgentsRoot?.rootId).toBe(agentsRoot?.rootId);
    expect(warpAgentsRoot?.rootId).toBe(agentsRoot?.rootId);
    expect(codexAgentsRoot?.sharedWithPlatformIds).toHaveLength(8);

    // The claude-code root stays separate and unshared.
    const claudeRoot = scanRoots.find(
      (root) => root.realPath === path.join(homeDir, ".claude", "skills"),
    );
    expect(claudeRoot?.platformIds).toEqual(["claude-code"]);
    expect(claudeRoot?.sourceLabel).toBeNull();
  });

  it.skipIf(!isPosix)(
    "merges a symlinked candidate with its target: one root, no duplicate scan target",
    async () => {
      const homeDir = await newHome();
      await addSkill(homeDir, ".agents/skills", "shared-skill");
      // $HOME/.codex/skills -> $HOME/.agents/skills (second Codex candidate)
      await fs.mkdir(path.join(homeDir, ".codex"), { recursive: true });
      await fs.symlink(
        path.join(homeDir, ".agents", "skills"),
        path.join(homeDir, ".codex", "skills"),
      );

      const { platforms, scanRoots } = await resolvePlatforms(loadBuiltinPlatforms(), {
        homeDir,
        os: HOST_OS,
      });

      const agentsPath = path.join(homeDir, ".agents", "skills");
      const merged = scanRoots.filter((root) => root.realPath === agentsPath);
      expect(merged).toHaveLength(1);

      // Codex observes the same real root through BOTH of its candidates.
      const codex = platforms.find((p) => p.id === "codex");
      const codexRootIds = new Set(codex?.globalRoots.map((root) => root.rootId));
      expect(codex?.globalRoots).toHaveLength(2);
      expect(codexRootIds.size).toBe(1);
      const viaSymlink = codex?.globalRoots.find((r) => r.template === "$HOME/.codex/skills");
      expect(viaSymlink?.linkType).toBe("symlink");
      expect(viaSymlink?.status).toBe("exists-with-skills");
    },
  );

  it("computes detection from the product config directory signal", async () => {
    const homeDir = await newHome();
    // ~/.claude exists (product installed) but has no skills directory yet.
    await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true });

    const { platforms } = await resolvePlatforms(loadBuiltinPlatforms(), {
      homeDir,
      os: HOST_OS,
    });
    const claude = platforms.find((p) => p.id === "claude-code");
    expect(claude?.detection).toBe("detected");
    expect(claude?.globalRoots[0]?.status).toBe("missing");

    const cursor = platforms.find((p) => p.id === "cursor");
    expect(cursor?.detection).toBe("not-detected");
  });
});
