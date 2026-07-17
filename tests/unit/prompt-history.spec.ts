import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PromptHistoryStore } from "../../src/core/storage/prompt-history.js";
import type { PromptHistoryEntryDto } from "../../src/shared/contracts/prompts.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

function entry(id: string): PromptHistoryEntryDto {
  return {
    id,
    generatedAt: "2026-07-17T12:00:00.000Z",
    generatedFromSnapshotId: "20260717T120000000Z-abcdef",
    action: "inspect",
    targetVariantId: "variant",
    targetName: "Skill",
    selectedInstanceIds: ["instance"],
    selectedPlatformIds: ["codex"],
    mode: "safe",
    agentFlavor: "generic",
    riskLevel: "low",
    title: "Inspect Skill",
    affectedPathCount: 1,
    affectedPlatformCount: 1,
    warningCount: 0,
    userInstructionProvided: false,
  };
}

describe("PromptHistoryStore", () => {
  const homes: TmpHome[] = [];
  afterEach(async () => {
    for (const home of homes.splice(0)) await home.cleanup();
  });

  it("persists bounded metadata and recovers from corruption", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const file = path.join(home.homeDir, ".agent-skill-hub", "prompt-history.json");
    const store = new PromptHistoryStore(file, 2);
    await store.init();
    await store.add(entry("one"));
    await store.add(entry("two"));
    await store.add(entry("three"));
    expect(store.list().map((item) => item.id)).toEqual(["three", "two"]);

    const restored = new PromptHistoryStore(file, 2);
    expect((await restored.init()).recoveredFromCorruption).toBe(false);
    expect(restored.list().map((item) => item.id)).toEqual(["three", "two"]);
    expect(await fs.readFile(file, "utf8")).not.toContain("prompt");

    await fs.writeFile(file, "{broken", "utf8");
    const recovered = new PromptHistoryStore(file, 2);
    expect((await recovered.init()).recoveredFromCorruption).toBe(true);
    expect(recovered.list()).toEqual([]);
  });
});
