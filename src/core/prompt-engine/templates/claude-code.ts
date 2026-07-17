import type { PromptMode } from "../../../shared/contracts/prompts.js";

export function claudeCodePreamble(mode: PromptMode): string[] {
  return [
    "You are Claude Code working against the same local filesystem as Agent Skill Hub.",
    "Inspect with read-only tools first, keep unrelated files untouched, and make only reversible, narrowly scoped changes.",
    mode === "safe"
      ? "Safe mode is active: ask for direction when the live filesystem does not match the recorded snapshot."
      : "Advanced mode is active: proceed within the exact recorded scope after preflight, while preserving all safety constraints.",
  ];
}
