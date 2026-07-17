import { z } from "zod";
import { pathCandidateSchema, platformIdSchema, projectRootPatternSchema } from "./platform.js";

/** Body of POST /api/v1/custom-platforms. Category is always forced to "custom". */
export const customPlatformInputSchema = z.strictObject({
  id: platformIdSchema,
  displayName: z.string().min(1).max(120),
  globalRootCandidates: z.array(pathCandidateSchema).max(16).default([]),
  projectRootPatterns: z.array(projectRootPatternSchema).max(16).default([]),
  enabledByDefault: z.boolean().default(true),
});

/** Body of PATCH /api/v1/custom-platforms/:platformId. Ids are immutable. */
export const customPlatformPatchSchema = z
  .strictObject({
    displayName: z.string().min(1).max(120),
    globalRootCandidates: z.array(pathCandidateSchema).max(16),
    projectRootPatterns: z.array(projectRootPatternSchema).max(16),
    enabledByDefault: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: "patch body must contain at least one field",
  });

export type CustomPlatformInput = z.infer<typeof customPlatformInputSchema>;
export type CustomPlatformPatch = z.infer<typeof customPlatformPatchSchema>;
