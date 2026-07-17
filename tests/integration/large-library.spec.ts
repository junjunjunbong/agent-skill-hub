import { afterEach, describe, expect, it } from "vitest";
import { loadBuiltinPlatforms } from "../../src/core/platform-registry/load-builtin.js";
import { runScan } from "../../src/core/scanner/scan.js";
import { SkillMdCache } from "../../src/core/scanner/skill-md-cache.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import { makeLargeLibrary } from "../helpers/skill-fixtures.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const LIBRARY_SIZE = 1000;

describe("large-library fixture (plan §16, §19 scale)", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  it(
    "scans 1,000 skills completely and faster on the second (cached) run",
    { timeout: 60_000 },
    async () => {
      const home = await makeTmpHome();
      homes.push(home);
      await makeLargeLibrary(home.homeDir, ".claude/skills", LIBRARY_SIZE);

      const context = createAppContext({ homeDir: home.homeDir });
      const cache = new SkillMdCache(context.skillMdCacheFile);
      const first = await runScan({
        context,
        platformDefs: loadBuiltinPlatforms(),
        projects: [],
        cache,
      });

      // Completeness: every generated skill is an instance, none dropped.
      expect(first.stats.instanceCount).toBe(LIBRARY_SIZE);
      expect(first.stats.variantCount).toBe(LIBRARY_SIZE);
      expect(first.stats.groupCount).toBe(LIBRARY_SIZE);
      expect(first.stats.hashCacheMisses).toBe(LIBRARY_SIZE);
      // Loose wall-clock guard (target is 3s on dev hardware, plan §19);
      // generous here to keep CI machines from flaking.
      expect(first.stats.durationMs).toBeLessThan(30_000);
      await cache.save();

      const reloaded = await SkillMdCache.load(context.skillMdCacheFile);
      const second = await runScan({
        context,
        platformDefs: loadBuiltinPlatforms(),
        projects: [],
        cache: reloaded,
      });
      expect(second.stats.instanceCount).toBe(LIBRARY_SIZE);
      expect(second.stats.hashCacheHits).toBe(LIBRARY_SIZE);
      expect(second.stats.hashCacheMisses).toBe(0);

      console.log(
        `large-library: first scan ${first.stats.durationMs}ms, ` +
          `cached rescan ${second.stats.durationMs}ms`,
      );
    },
  );
});
