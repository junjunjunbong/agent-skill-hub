import { z } from "zod";
import {
  platformDefinitionSchema,
  type PlatformDefinition,
} from "../../shared/schemas/platform.js";
import { SUPPORTED_OS } from "../../shared/os.js";
import { parentTemplate } from "../paths.js";
import { BUILTIN_PLATFORM_ENTRIES, type BuiltinPlatformEntry } from "./builtin-platforms.data.js";

const ALL_OS = [...SUPPORTED_OS];

/**
 * Expands one compact registry entry into a full PlatformDefinition:
 * - candidates get descending priority in declaration order (100, 90, ...)
 * - every candidate applies to all OS families until a platform needs
 *   OS-specific paths (the schema already supports per-candidate `os`)
 * - detection signals default to the parent directory of each skills root
 *   (the product's own config directory, e.g. $HOME/.claude for Claude Code)
 */
function expandEntry(entry: BuiltinPlatformEntry): PlatformDefinition {
  const signals = new Map<string, { kind: "directory"; path: string }>();
  for (const template of entry.globalRootTemplates) {
    const parent = parentTemplate(template);
    if (parent !== null) {
      signals.set(parent, { kind: "directory", path: parent });
    }
  }
  return platformDefinitionSchema.parse({
    id: entry.id,
    displayName: entry.displayName,
    category: entry.category,
    globalRootCandidates: entry.globalRootTemplates.map((template, index) => ({
      path: template,
      os: ALL_OS,
      priority: 100 - index * 10,
    })),
    projectRootPatterns: entry.projectRootPatterns,
    ...(entry.sharedRootGroup === undefined ? {} : { sharedRootGroup: entry.sharedRootGroup }),
    detectionSignals: [...signals.values()],
    enabledByDefault: true,
  });
}

const builtinListSchema = z
  .array(platformDefinitionSchema)
  .refine((defs) => new Set(defs.map((d) => d.id)).size === defs.length, {
    message: "builtin platform ids must be unique",
  });

let cache: readonly PlatformDefinition[] | null = null;

/** Loads and validates the 59 built-in platforms. Throws if the data file is invalid. */
export function loadBuiltinPlatforms(): readonly PlatformDefinition[] {
  if (cache === null) {
    cache = Object.freeze(builtinListSchema.parse(BUILTIN_PLATFORM_ENTRIES.map(expandEntry)));
  }
  return cache;
}
