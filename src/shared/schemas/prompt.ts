import { z } from "zod";

export const PROMPT_ACTIONS = [
  "inspect",
  "edit",
  "disable",
  "unlink",
  "archive",
  "delete",
  "repair-link",
] as const;

export const PROMPT_AGENT_FLAVORS = ["generic", "codex", "claude-code"] as const;
export const PROMPT_MODES = ["safe", "advanced"] as const;

export const promptActionSchema = z.enum(PROMPT_ACTIONS);
export const promptAgentFlavorSchema = z.enum(PROMPT_AGENT_FLAVORS);
export const promptModeSchema = z.enum(PROMPT_MODES);

const issuedIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes("\0"), {
    message: "id must not contain NUL bytes",
  });

/** Server-issued IDs only; no raw path is accepted (plan sections 13.5 and 14.2). */
export const promptRequestSchema = z
  .strictObject({
    action: promptActionSchema,
    targetVariantId: issuedIdSchema,
    selectedInstanceIds: z.array(issuedIdSchema).min(1).max(100),
    selectedPlatformIds: z.array(issuedIdSchema).max(100).default([]),
    userInstruction: z.string().trim().max(8_000).optional(),
    mode: promptModeSchema,
    agentFlavor: promptAgentFlavorSchema,
    saveHistory: z.boolean().default(false),
  })
  .superRefine((value, context) => {
    if (value.action === "edit" && !value.userInstruction) {
      context.addIssue({
        code: "custom",
        path: ["userInstruction"],
        message: "an edit prompt requires a user instruction",
      });
    }
  });

export type PromptAction = z.infer<typeof promptActionSchema>;
export type PromptAgentFlavor = z.infer<typeof promptAgentFlavorSchema>;
export type PromptMode = z.infer<typeof promptModeSchema>;
export type PromptRequest = z.infer<typeof promptRequestSchema>;
