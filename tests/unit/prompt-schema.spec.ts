import { describe, expect, it } from "vitest";
import { promptRequestSchema } from "../../src/shared/schemas/prompt.js";

describe("PromptAction request schema", () => {
  it("accepts server-issued ids and defaults optional scope/history", () => {
    expect(
      promptRequestSchema.parse({
        action: "inspect",
        targetVariantId: "variant",
        selectedInstanceIds: ["instance"],
        mode: "safe",
        agentFlavor: "generic",
      }),
    ).toEqual({
      action: "inspect",
      targetVariantId: "variant",
      selectedInstanceIds: ["instance"],
      selectedPlatformIds: [],
      mode: "safe",
      agentFlavor: "generic",
      saveHistory: false,
    });
  });

  it("requires an edit instruction and rejects unknown fields", () => {
    expect(
      promptRequestSchema.safeParse({
        action: "edit",
        targetVariantId: "variant",
        selectedInstanceIds: ["instance"],
        mode: "safe",
        agentFlavor: "generic",
      }).success,
    ).toBe(false);
    expect(
      promptRequestSchema.safeParse({
        action: "inspect",
        targetVariantId: "variant",
        selectedInstanceIds: ["instance"],
        mode: "safe",
        agentFlavor: "generic",
        path: "/untrusted/raw/path",
      }).success,
    ).toBe(false);
  });
});
