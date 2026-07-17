/**
 * Built-in platform registry data — the single schema-based data file for all
 * 59 built-in platforms (plan §23.2, Appendix A).
 *
 * Provenance: derived from the built-in agent registry of
 * https://github.com/iamzhihuix/skills-manage
 * at baseline commit 467d0423beaf71a31c520d4e3795ec88acae5ab2 (v0.10.0),
 * licensed under Apache-2.0. See NOTICE and THIRD_PARTY_NOTICES.md.
 *
 * Paths are candidates, never fixed truths (plan §8.1): every entry is
 * expanded per-OS at runtime, merged by real path, and can be overridden by
 * the user in later phases.
 */

/** Shared root group id for platforms reading the common $HOME/.agents/skills root. */
export const AGENTS_SHARED_ROOT_GROUP = "agents";

export interface BuiltinPlatformEntry {
  id: string;
  displayName: string;
  category: "coding" | "lobster";
  /** $HOME-rooted templates, highest-priority first (plan §8.1: multiple candidates). */
  globalRootTemplates: string[];
  /** Paths relative to a project root. */
  projectRootPatterns: string[];
  sharedRootGroup?: string;
}

export const BUILTIN_PLATFORM_ENTRIES: readonly BuiltinPlatformEntry[] = [
  // --- coding (1-53) ---
  {
    id: "claude-code",
    displayName: "Claude Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.claude/skills"],
    projectRootPatterns: [".claude/skills"],
  },
  {
    id: "codex",
    displayName: "Codex CLI",
    category: "coding",
    // Reported install locations differ per environment (upstream issue #15),
    // so Codex keeps both candidates and never assumes a single path.
    globalRootTemplates: ["$HOME/.agents/skills", "$HOME/.codex/skills"],
    projectRootPatterns: [".agents/skills", ".codex/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "cursor",
    displayName: "Cursor",
    category: "coding",
    globalRootTemplates: ["$HOME/.cursor/skills"],
    projectRootPatterns: [".cursor/skills"],
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "cline",
    displayName: "Cline",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "deep-agents",
    displayName: "Deep Agents",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "dexto",
    displayName: "Dexto",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "firebender",
    displayName: "Firebender",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "gemini-cli",
    displayName: "Gemini CLI",
    category: "coding",
    globalRootTemplates: ["$HOME/.gemini/skills"],
    projectRootPatterns: [".gemini/skills"],
  },
  {
    id: "kimi-code-cli",
    displayName: "Kimi Code CLI",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "aider-desk",
    displayName: "AiderDesk",
    category: "coding",
    globalRootTemplates: ["$HOME/.aider-desk/skills"],
    projectRootPatterns: [".aider-desk/skills"],
  },
  {
    id: "trae",
    displayName: "Trae",
    category: "coding",
    globalRootTemplates: ["$HOME/.trae/skills"],
    projectRootPatterns: [".trae/skills"],
  },
  {
    id: "factory-droid",
    displayName: "Factory Droid",
    category: "coding",
    globalRootTemplates: ["$HOME/.factory/skills"],
    projectRootPatterns: [".factory/skills"],
  },
  {
    id: "junie",
    displayName: "Junie",
    category: "coding",
    globalRootTemplates: ["$HOME/.junie/skills"],
    projectRootPatterns: [".junie/skills"],
  },
  {
    id: "qwen",
    displayName: "Qwen Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.qwen/skills"],
    projectRootPatterns: [".qwen/skills"],
  },
  {
    id: "trae-cn",
    displayName: "Trae CN",
    category: "coding",
    globalRootTemplates: ["$HOME/.trae-cn/skills"],
    projectRootPatterns: [".trae/skills", ".trae-cn/skills"],
  },
  {
    id: "windsurf",
    displayName: "Windsurf",
    category: "coding",
    globalRootTemplates: ["$HOME/.codeium/windsurf/skills"],
    projectRootPatterns: [".windsurf/skills"],
  },
  {
    id: "qoder",
    displayName: "Qoder",
    category: "coding",
    globalRootTemplates: ["$HOME/.qoder/skills"],
    projectRootPatterns: [".qoder/skills"],
  },
  {
    id: "augment",
    displayName: "Augment",
    category: "coding",
    globalRootTemplates: ["$HOME/.augment/skills"],
    projectRootPatterns: [".augment/skills"],
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    category: "coding",
    globalRootTemplates: ["$HOME/.opencode/skills"],
    projectRootPatterns: [".opencode/skills"],
  },
  {
    id: "kilocode",
    displayName: "Kilo Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.kilocode/skills"],
    projectRootPatterns: [".kilocode/skills"],
  },
  {
    id: "ob1",
    displayName: "OB1",
    category: "coding",
    globalRootTemplates: ["$HOME/.ob1/skills"],
    projectRootPatterns: [".ob1/skills"],
  },
  {
    id: "amp",
    displayName: "Amp",
    category: "coding",
    globalRootTemplates: ["$HOME/.amp/skills"],
    projectRootPatterns: [".amp/skills"],
  },
  {
    id: "kiro",
    displayName: "Kiro CLI",
    category: "coding",
    globalRootTemplates: ["$HOME/.kiro/skills"],
    projectRootPatterns: [".kiro/skills"],
  },
  {
    id: "codebuddy",
    displayName: "CodeBuddy",
    category: "coding",
    globalRootTemplates: ["$HOME/.codebuddy/skills"],
    projectRootPatterns: [".codebuddy/skills"],
  },
  {
    id: "bob",
    displayName: "IBM Bob",
    category: "coding",
    globalRootTemplates: ["$HOME/.bob/skills"],
    projectRootPatterns: [".bob/skills"],
  },
  {
    id: "codearts-agent",
    displayName: "CodeArts Agent",
    category: "coding",
    globalRootTemplates: ["$HOME/.codeartsdoer/skills"],
    projectRootPatterns: [".codeartsdoer/skills"],
  },
  {
    id: "codemaker",
    displayName: "Codemaker",
    category: "coding",
    globalRootTemplates: ["$HOME/.codemaker/skills"],
    projectRootPatterns: [".codemaker/skills"],
  },
  {
    id: "codestudio",
    displayName: "Code Studio",
    category: "coding",
    globalRootTemplates: ["$HOME/.codestudio/skills"],
    projectRootPatterns: [".codestudio/skills"],
  },
  {
    id: "command-code",
    displayName: "Command Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.commandcode/skills"],
    projectRootPatterns: [".commandcode/skills"],
  },
  {
    id: "continue",
    displayName: "Continue",
    category: "coding",
    globalRootTemplates: ["$HOME/.continue/skills"],
    projectRootPatterns: [".continue/skills"],
  },
  {
    id: "cortex",
    displayName: "Cortex Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.snowflake/cortex/skills"],
    projectRootPatterns: [".cortex/skills"],
  },
  {
    id: "crush",
    displayName: "Crush",
    category: "coding",
    globalRootTemplates: ["$HOME/.config/crush/skills"],
    projectRootPatterns: [".crush/skills"],
  },
  {
    id: "devin",
    displayName: "Devin for Terminal",
    category: "coding",
    globalRootTemplates: ["$HOME/.config/devin/skills"],
    projectRootPatterns: [".devin/skills"],
  },
  {
    id: "forgecode",
    displayName: "ForgeCode",
    category: "coding",
    globalRootTemplates: ["$HOME/.forge/skills"],
    projectRootPatterns: [".forge/skills"],
  },
  {
    id: "goose",
    displayName: "Goose",
    category: "coding",
    globalRootTemplates: ["$HOME/.config/goose/skills"],
    projectRootPatterns: [".goose/skills"],
  },
  {
    id: "iflow-cli",
    displayName: "iFlow CLI",
    category: "coding",
    globalRootTemplates: ["$HOME/.iflow/skills"],
    projectRootPatterns: [".iflow/skills"],
  },
  {
    id: "kode",
    displayName: "Kode",
    category: "coding",
    globalRootTemplates: ["$HOME/.kode/skills"],
    projectRootPatterns: [".kode/skills"],
  },
  {
    id: "mcpjam",
    displayName: "MCPJam",
    category: "coding",
    globalRootTemplates: ["$HOME/.mcpjam/skills"],
    projectRootPatterns: [".mcpjam/skills"],
  },
  {
    id: "mistral-vibe",
    displayName: "Mistral Vibe",
    category: "coding",
    globalRootTemplates: ["$HOME/.vibe/skills"],
    projectRootPatterns: [".vibe/skills"],
  },
  {
    id: "mux",
    displayName: "Mux",
    category: "coding",
    globalRootTemplates: ["$HOME/.mux/skills"],
    projectRootPatterns: [".mux/skills"],
  },
  {
    id: "openhands",
    displayName: "OpenHands",
    category: "coding",
    globalRootTemplates: ["$HOME/.openhands/skills"],
    projectRootPatterns: [".openhands/skills"],
  },
  {
    id: "pi",
    displayName: "Pi",
    category: "coding",
    globalRootTemplates: ["$HOME/.pi/agent/skills"],
    projectRootPatterns: [".pi/skills"],
  },
  {
    id: "rovodev",
    displayName: "Rovo Dev",
    category: "coding",
    globalRootTemplates: ["$HOME/.rovodev/skills"],
    projectRootPatterns: [".rovodev/skills"],
  },
  {
    id: "roo",
    displayName: "Roo Code",
    category: "coding",
    globalRootTemplates: ["$HOME/.roo/skills"],
    projectRootPatterns: [".roo/skills"],
  },
  {
    id: "tabnine-cli",
    displayName: "Tabnine CLI",
    category: "coding",
    globalRootTemplates: ["$HOME/.tabnine/agent/skills"],
    projectRootPatterns: [".tabnine/agent/skills"],
  },
  {
    id: "zencoder",
    displayName: "Zencoder",
    category: "coding",
    globalRootTemplates: ["$HOME/.zencoder/skills"],
    projectRootPatterns: [".zencoder/skills"],
  },
  {
    id: "neovate",
    displayName: "Neovate",
    category: "coding",
    globalRootTemplates: ["$HOME/.neovate/skills"],
    projectRootPatterns: [".neovate/skills"],
  },
  {
    id: "pochi",
    displayName: "Pochi",
    category: "coding",
    globalRootTemplates: ["$HOME/.pochi/skills"],
    projectRootPatterns: [".pochi/skills"],
  },
  {
    id: "adal",
    displayName: "AdaL",
    category: "coding",
    globalRootTemplates: ["$HOME/.adal/skills"],
    projectRootPatterns: [".adal/skills"],
  },
  {
    id: "copilot",
    displayName: "GitHub Copilot",
    category: "coding",
    globalRootTemplates: ["$HOME/.copilot/skills"],
    projectRootPatterns: [".copilot/skills"],
  },
  {
    id: "warp",
    displayName: "Warp",
    category: "coding",
    globalRootTemplates: ["$HOME/.agents/skills"],
    projectRootPatterns: [".agents/skills"],
    sharedRootGroup: AGENTS_SHARED_ROOT_GROUP,
  },
  {
    id: "aider",
    displayName: "Aider",
    category: "coding",
    globalRootTemplates: ["$HOME/.aider/skills"],
    projectRootPatterns: [".aider/skills"],
  },
  // --- lobster (54-59) ---
  {
    id: "hermes",
    displayName: "Hermes",
    category: "lobster",
    globalRootTemplates: ["$HOME/.hermes/skills"],
    projectRootPatterns: [".hermes/skills"],
  },
  {
    id: "openclaw",
    displayName: "OpenClaw",
    category: "lobster",
    globalRootTemplates: ["$HOME/.openclaw/skills"],
    projectRootPatterns: ["skills", ".openclaw/skills"],
  },
  {
    id: "qclaw",
    displayName: "QClaw",
    category: "lobster",
    globalRootTemplates: ["$HOME/.qclaw/skills"],
    projectRootPatterns: [".qclaw/skills"],
  },
  {
    id: "easyclaw",
    displayName: "EasyClaw",
    category: "lobster",
    globalRootTemplates: ["$HOME/.easyclaw/skills"],
    projectRootPatterns: [".easyclaw/skills"],
  },
  {
    id: "autoclaw",
    displayName: "AutoClaw",
    category: "lobster",
    globalRootTemplates: ["$HOME/.openclaw-autoclaw/skills"],
    projectRootPatterns: [".openclaw-autoclaw/skills"],
  },
  {
    id: "workbuddy",
    displayName: "WorkBuddy",
    category: "lobster",
    globalRootTemplates: ["$HOME/.workbuddy/skills-marketplace/skills"],
    projectRootPatterns: [".workbuddy/skills-marketplace/skills"],
  },
];

/**
 * Known shared roots observed by multiple platforms. "Central Skills" is a
 * shared source, not a platform (plan Appendix A), so it lives here instead
 * of in the platform list.
 */
export interface SharedRootGroupDefinition {
  id: string;
  displayName: string;
  template: string;
}

export const SHARED_ROOT_GROUPS: readonly SharedRootGroupDefinition[] = [
  {
    id: AGENTS_SHARED_ROOT_GROUP,
    displayName: "Central Skills",
    template: "$HOME/.agents/skills",
  },
];
