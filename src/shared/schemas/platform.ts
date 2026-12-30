import { z } from "zod";
import { SUPPORTED_OS } from "../os.js";

export const osSchema = z.enum(SUPPORTED_OS);

export const platformIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "platform ids must be kebab-case (a-z, 0-9, -)");

/**
 * Global root candidates are path templates, not fixed truths (plan §8.1).
 * Phase 1 only accepts $HOME-rooted templates so the app never scans an
 * arbitrary absolute path without the approved-roots flow (plan §14.2).
 */
export const pathTemplateSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => /^(\$HOME|\$\{HOME\}|~)(\/|$)/.test(value), {
    message: "path templates must be rooted at $HOME",
  })
  .refine((value) => !value.split("/").includes(".."), {
    message: "path templates must not traverse upward",
  });

export const pathCandidateSchema = z.object({
  path: pathTemplateSchema,
  os: z.array(osSchema).min(1),
  priority: z.number().int().min(0).max(1000).default(100),
});

/** Project patterns are resolved relative to a user-selected project root. */
export const projectRootPatternSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !value.startsWith("/") && !value.startsWith("\\") && !/^[A-Za-z]:/.test(value),
    { message: "project root patterns must be relative paths" },
  )
  .refine((value) => !value.split(/[\\/]/).includes(".."), {
    message: "project root patterns must not traverse upward",
  });

export const detectionSignalSchema = z.object({
  kind: z.enum(["directory", "file"]),
  path: pathTemplateSchema,
  /** Optional flag marking signals tied only to a shared cross-tool root (e.g. $HOME/.agents). */
  sharedRootOnly: z.boolean().optional(),
});

export const platformCategorySchema = z.enum(["coding", "lobster", "custom"]);

export const platformDefinitionSchema = z.object({
  id: platformIdSchema,
  displayName: z.string().min(1).max(120),
  category: platformCategorySchema,
  globalRootCandidates: z.array(pathCandidateSchema).max(16).default([]),
  projectRootPatterns: z.array(projectRootPatternSchema).max(16).default([]),
  pluginRootResolvers: z.array(z.string().min(1)).optional(),
  sharedRootGroup: z.string().min(1).optional(),
  detectionSignals: z.array(detectionSignalSchema).default([]),
  aliases: z.array(z.string().min(1).max(64)).optional(),
  supportsSymlinks: z.union([z.boolean(), z.literal("unknown")]).optional(),
  nativeDisableSupport: z.union([z.boolean(), z.literal("unknown")]).optional(),
  docsVerified: z.boolean().optional(),
  needsRuntimeVerification: z.boolean().optional(),
  enabledByDefault: z.boolean().default(true),
});

export type SupportedOsList = z.infer<typeof osSchema>[];
export type PathCandidate = z.infer<typeof pathCandidateSchema>;
export type DetectionSignal = z.infer<typeof detectionSignalSchema>;
export type PlatformCategory = z.infer<typeof platformCategorySchema>;
export type PlatformDefinition = z.infer<typeof platformDefinitionSchema>;
