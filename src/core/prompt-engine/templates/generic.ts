import type { PromptMode } from "../../../shared/contracts/prompts.js";

export function genericPreamble(mode: PromptMode): string[] {
  return [
    "You are working on a local Agent Skill installation. Use the filesystem tools available to you.",
    mode === "safe"
      ? "Operate in safe mode: stop and report before acting if identity, ownership, scope, or impact differs from this prompt."
      : "Operate in advanced mode within the exact listed scope, but keep every safety boundary and recovery requirement below.",
  ];
}
