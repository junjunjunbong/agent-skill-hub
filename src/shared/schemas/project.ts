import { z } from "zod";

/**
 * Body of POST /api/v1/projects. The path must be absolute; existence,
 * directory-ness and realpath resolution are checked server-side against the
 * filesystem (plan §14.2: adding a project is the user's approval act for
 * scanning that root).
 */
export const projectInputSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => !value.includes("\0"), { message: "path must not contain NUL bytes" }),
});

export type ProjectInput = z.infer<typeof projectInputSchema>;
