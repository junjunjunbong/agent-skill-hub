import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createHomeMasker,
  REDACTED,
  sanitizeLogArgument,
} from "../../src/server/security/sanitize.js";
import { makeTmpHome } from "../helpers/tmp-home.js";

describe("sanitizeLogArgument", () => {
  it("masks the home directory in strings, nested objects, arrays and errors", async () => {
    const home = await makeTmpHome();
    try {
      const mask = await createHomeMasker(home.homeDir);
      const skillPath = path.join(home.homeDir, ".claude", "skills", "x");

      expect(sanitizeLogArgument(`file ${skillPath} missing`, mask)).toBe(
        `file ${path.join("~", ".claude", "skills", "x")} missing`,
      );
      expect(sanitizeLogArgument({ nested: { file: skillPath } }, mask)).toEqual({
        nested: { file: path.join("~", ".claude", "skills", "x") },
      });
      expect(sanitizeLogArgument([skillPath], mask)).toEqual([
        path.join("~", ".claude", "skills", "x"),
      ]);

      const sanitizedError = sanitizeLogArgument(new Error(`broke at ${skillPath}`), mask) as {
        message: string;
        stack?: string;
      };
      expect(sanitizedError.message).toContain("~");
      expect(sanitizedError.message).not.toContain(home.homeDir);
      expect(sanitizedError.stack ?? "").not.toContain(home.homeDir);
    } finally {
      await home.cleanup();
    }
  });

  it("redacts secret-bearing keys regardless of nesting", async () => {
    const home = await makeTmpHome();
    try {
      const mask = await createHomeMasker(home.homeDir);
      const sanitized = sanitizeLogArgument(
        {
          csrfToken: "secret-1",
          headers: { cookie: "agent_skill_hub_session=abc", authorization: "Bearer x" },
          bootstrapToken: "secret-2",
          sessionId: "secret-3",
          password: "secret-4",
          safe: "kept",
        },
        mask,
      ) as Record<string, unknown>;
      expect(sanitized["csrfToken"]).toBe(REDACTED);
      expect((sanitized["headers"] as Record<string, unknown>)["cookie"]).toBe(REDACTED);
      expect((sanitized["headers"] as Record<string, unknown>)["authorization"]).toBe(REDACTED);
      expect(sanitized["bootstrapToken"]).toBe(REDACTED);
      expect(sanitized["sessionId"]).toBe(REDACTED);
      expect(sanitized["password"]).toBe(REDACTED);
      expect(sanitized["safe"]).toBe("kept");
    } finally {
      await home.cleanup();
    }
  });

  it("passes primitives through and stops at the depth bound without throwing", async () => {
    const home = await makeTmpHome();
    try {
      const mask = await createHomeMasker(home.homeDir);
      expect(sanitizeLogArgument(42, mask)).toBe(42);
      expect(sanitizeLogArgument(null, mask)).toBeNull();
      expect(sanitizeLogArgument(undefined, mask)).toBeUndefined();

      // Self-referencing object: the depth bound prevents infinite descent.
      const cyclic: Record<string, unknown> = { name: "loop" };
      cyclic["self"] = cyclic;
      expect(() => sanitizeLogArgument(cyclic, mask)).not.toThrow();
    } finally {
      await home.cleanup();
    }
  });
});
