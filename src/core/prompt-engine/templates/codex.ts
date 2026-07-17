import type { PromptMode } from "../../../shared/contracts/prompts.js";

export function codexPreamble(mode: PromptMode): string[] {
  return [
    "You are Codex working against the same local filesystem as Agent Skill Hub.",
    "Use read-only inspection first, preserve unrelated user changes, and use precise file edits or recoverable moves only after preflight succeeds.",
    mode === "safe"
      ? "Safe mode is active: pause on any mismatch or ambiguity and do not infer permission to widen the target set."
      : "Advanced mode is active: you may complete the scoped task autonomously after preflight, without widening paths or platforms.",
  ];
}
