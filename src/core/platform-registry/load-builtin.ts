import { z } from "zod";
import {
  platformDefinitionSchema,
  type DetectionSignal,
  type PlatformDefinition,
} from "../../shared/schemas/platform.js";
import { SUPPORTED_OS } from "../../shared/os.js";
import { parentTemplate } from "../paths.js";
import {
  BUILTIN_PLATFORM_ENTRIES,
  SHARED_ROOT_GROUPS,
  type BuiltinPlatformEntry,
} from "./builtin-platforms.data.js";

const ALL_OS = [...SUPPORTED_OS];

/**
 * Parent directories of the known shared roots ($HOME/.agents). They belong to
 * no single product, so their existence never proves that one is installed.
 */
const SHARED_PARENT_TEMPLATES: ReadonlySet<string | null> = new Set(
  SHARED_ROOT_GROUPS.map((group) => parentTemplate(group.template)),
);

/**
 * Expands one compact registry entry into a full PlatformDefinition:
 * - candidates get descending priority in declaration order (100, 90, ...)
 * - every candidate applies to all OS families until a platform needs
 *   OS-specific paths (the schema already supports per-candidate `os`)
 * - detection signals default to the parent directory of each skills root
 *   (the product's own config directory, e.g. $HOME/.claude for Claude Code);
 *   a shared cross-tool parent ($HOME/.agents) is flagged `sharedRootOnly`
 * - optional metadata is forwarded only when the entry declares it, so an
 *   absent field keeps meaning "not reviewed"
 */
function expandEntry(entry: BuiltinPlatformEntry): PlatformDefinition {
  const signals = new Map<string, DetectionSignal>();
  for (const template of entry.globalRootTemplates) {
    const parent = parentTemplate(template);
    if (parent !== null) {
      signals.set(parent, {
        kind: "directory",
        path: parent,
        ...(SHARED_PARENT_TEMPLATES.has(parent) ? { sharedRootOnly: true } : {}),
      });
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
    ...(entry.aliases === undefined ? {} : { aliases: entry.aliases }),
    ...(entry.supportsSymlinks === undefined ? {} : { supportsSymlinks: entry.supportsSymlinks }),
    ...(entry.nativeDisableSupport === undefined
      ? {}
      : { nativeDisableSupport: entry.nativeDisableSupport }),
    ...(entry.docsVerified === undefined ? {} : { docsVerified: entry.docsVerified }),
    ...(entry.needsRuntimeVerification === undefined
      ? {}
      : { needsRuntimeVerification: entry.needsRuntimeVerification }),
    enabledByDefault: true,
  });
}

const builtinListSchema = z
  .array(platformDefinitionSchema)
  .refine((defs) => new Set(defs.map((d) => d.id)).size === defs.length, {
    message: "builtin platform ids must be unique",
  });

let cache: readonly PlatformDefinition[] | null = null;

/** Loads and validates the 60 built-in platforms. Throws if the data file is invalid. */
export function loadBuiltinPlatforms(): readonly PlatformDefinition[] {
  if (cache === null) {
    cache = Object.freeze(builtinListSchema.parse(BUILTIN_PLATFORM_ENTRIES.map(expandEntry)));
  }
  return cache;
}
