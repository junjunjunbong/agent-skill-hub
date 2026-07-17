import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CustomPlatformStore } from "../../src/core/storage/custom-platform-store.js";
import { platformDefinitionSchema } from "../../src/shared/schemas/platform.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const sample = platformDefinitionSchema.parse({
  id: "my-agent",
  displayName: "My Agent",
  category: "custom",
  globalRootCandidates: [
    { path: "$HOME/.my-agent/skills", os: ["darwin", "linux", "win32"], priority: 100 },
  ],
  projectRootPatterns: [".my-agent/skills"],
});

describe("CustomPlatformStore", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newStore(): Promise<{ store: CustomPlatformStore; filePath: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const filePath = path.join(home.homeDir, ".agent-skill-hub", "platforms.custom.json");
    return { store: new CustomPlatformStore(filePath), filePath };
  }

  it("returns an empty list when the file does not exist", async () => {
    const { store } = await newStore();
    const result = await store.load();
    expect(result.platforms).toEqual([]);
    expect(result.recoveredFromCorruption).toBe(false);
  });

  it("round-trips custom platforms across store instances (restart persistence)", async () => {
    const { store, filePath } = await newStore();
    await store.save([sample]);

    const reloaded = await new CustomPlatformStore(filePath).load();
    expect(reloaded.platforms).toHaveLength(1);
    expect(reloaded.platforms[0]?.id).toBe("my-agent");
    expect(reloaded.recoveredFromCorruption).toBe(false);

    // Atomic write: no temp files left behind.
    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("backs up a corrupted file and recovers with defaults", async () => {
    const { store, filePath } = await newStore();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{ this is not json", "utf8");

    const result = await store.load();
    expect(result.platforms).toEqual([]);
    expect(result.recoveredFromCorruption).toBe(true);

    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.some((name) => name.includes(".corrupt-"))).toBe(true);
  });

  it("ignores non-custom entries smuggled into the file", async () => {
    const { store, filePath } = await newStore();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        platforms: [sample, { ...sample, id: "fake-builtin", category: "coding" }],
      }),
      "utf8",
    );
    const result = await store.load();
    expect(result.platforms.map((p) => p.id)).toEqual(["my-agent"]);
  });
});
