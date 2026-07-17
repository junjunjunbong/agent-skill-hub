import type {
  PromptAction,
  PromptAgentFlavor,
  PromptMode,
  PromptTemplateDto,
} from "../../../shared/contracts/prompts.js";
import { claudeCodePreamble } from "./claude-code.js";
import { codexPreamble } from "./codex.js";
import { genericPreamble } from "./generic.js";

interface ActionTemplate {
  label: string;
  description: string;
  requiresInstruction: boolean;
  mutation: boolean;
  objective: string;
  steps: string[];
}

export const ACTION_TEMPLATES: Record<PromptAction, ActionTemplate> = {
  inspect: {
    label: "Inspect",
    description: "Analyze structure, behavior, dependencies, and risks without changing files.",
    requiresInstruction: false,
    mutation: false,
    objective:
      "Inspect the selected skill instances and report how they work without modifying anything.",
    steps: [
      "Read SKILL.md and the relevant file tree directly from the listed paths; do not copy full file contents into the final report.",
      "Explain entry points, scripts, dependencies, platform visibility, and any security or maintenance risks.",
      "Compare copies and links, call out differences or ambiguity, and recommend the smallest safe next action.",
    ],
  },
  edit: {
    label: "Edit",
    description: "Apply a user-requested minimal change and verify behavior.",
    requiresInstruction: true,
    mutation: true,
    objective: "Make the requested minimal edit to the authoritative selected skill source.",
    steps: [
      "Summarize the current behavior and determine the authoritative source before editing copies or links.",
      "Create a reversible backup or capture a clean version-control diff before changing files.",
      "Make the smallest change that satisfies the instruction and keep SKILL.md consistent with scripts and references.",
      "Run relevant tests or a safe dry-run, then list changed files and the exact rollback procedure.",
    ],
  },
  disable: {
    label: "Disable",
    description: "Disable visibility for selected platforms while preserving the skill source.",
    requiresInstruction: false,
    mutation: true,
    objective: "Reversibly disable this skill only for the selected platform scope.",
    steps: [
      "Identify the platform-specific observation or link that provides visibility; do not modify shared skill content to simulate disabling.",
      "Prefer a platform-native disable mechanism or a recoverable link/path move, and record the original mapping.",
      "Verify selected platforms no longer observe the skill while unselected platforms and the source remain intact.",
      "Report the exact restore steps.",
    ],
  },
  unlink: {
    label: "Unlink",
    description: "Remove selected platform links without deleting their targets.",
    requiresInstruction: false,
    mutation: true,
    objective: "Remove only the selected symlink or junction entries, never their targets.",
    steps: [
      "Use lstat/readlink or the platform equivalent to prove each selected path is a link and record its target before changing it.",
      "If any selected path is a regular directory or file, stop and report it instead of removing it.",
      "Remove only proven link entries in scope; do not recursively delete and do not alter target contents.",
      "Verify targets still exist, check for new broken links, and report recreation commands or steps.",
    ],
  },
  archive: {
    label: "Archive",
    description: "Move instances to a recoverable app archive location.",
    requiresInstruction: false,
    mutation: true,
    objective: "Move the selected instances to the listed recoverable archive destinations.",
    steps: [
      "Verify every source and destination, then create destination parents without overwriting existing data.",
      "Record a one-to-one source-to-archive mapping before moving anything.",
      "Move only the selected instances; preserve metadata when practical and never use an unbounded recursive delete.",
      "Check all related links and platforms, then provide exact restore steps for every moved path.",
    ],
  },
  delete: {
    label: "Delete",
    description:
      "Prepare a deletion safely; the default operation is archive-first, not permanent removal.",
    requiresInstruction: false,
    mutation: true,
    objective: "Archive the selected instances instead of permanently deleting them.",
    steps: [
      "Print the verified impact list before any change, including copies, real paths, links, targets, and observing platforms.",
      "Move selected instances to the listed archive destinations. Do not permanently delete in this task.",
      "Never run recursive deletion on an unresolved path, glob, home directory, shared root, link target, or unselected skill.",
      "Check for broken links and remaining copies, then provide restore steps and a concise result summary.",
      "Treat permanent deletion as a separate future action requiring explicit confirmation after a successful rescan.",
    ],
  },
  "repair-link": {
    label: "Repair link",
    description: "Repair or safely remove broken skill links without altering valid targets.",
    requiresInstruction: false,
    mutation: true,
    objective: "Repair the selected broken skill links with the smallest reversible change.",
    steps: [
      "Inspect each link with lstat/readlink or the platform equivalent and determine the intended target from nearby valid installations or configuration.",
      "Do not invent a target. If intent is ambiguous, stop with candidate paths and evidence.",
      "Prefer recreating the link to an existing approved skill source; if no valid target exists, remove only the broken link entry after recording it.",
      "Verify resolution, platform visibility, and absence of new broken links, then report rollback steps.",
    ],
  },
};

export function templatePreamble(flavor: PromptAgentFlavor, mode: PromptMode): string[] {
  if (flavor === "codex") {
    return codexPreamble(mode);
  }
  if (flavor === "claude-code") {
    return claudeCodePreamble(mode);
  }
  return genericPreamble(mode);
}

export function promptTemplates(): PromptTemplateDto[] {
  const flavors: PromptAgentFlavor[] = ["generic", "codex", "claude-code"];
  return Object.entries(ACTION_TEMPLATES).map(([action, template]) => ({
    action: action as PromptAction,
    label: template.label,
    description: template.description,
    requiresInstruction: template.requiresInstruction,
    mutation: template.mutation,
    supportedAgentFlavors: flavors,
  }));
}
