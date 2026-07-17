import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  expandPathTemplate,
  isPathInside,
  normalizePathForId,
  parentTemplate,
  rootIdFor,
} from "../../src/core/paths.js";
import type { SupportedOs } from "../../src/shared/os.js";

interface ExpansionCase {
  name: string;
  os: SupportedOs;
  homeDir: string;
  template: string;
  expected: string;
}

const fixturePath = fileURLToPath(
  new URL("../../fixtures/path-cases/expansion-cases.json", import.meta.url),
);

describe("expandPathTemplate", () => {
  it("expands every fixture case for darwin, linux and win32", async () => {
    const raw = await fs.readFile(fixturePath, "utf8");
    const { cases } = JSON.parse(raw) as { cases: ExpansionCase[] };
    expect(cases.length).toBeGreaterThan(0);
    for (const testCase of cases) {
      expect(
        expandPathTemplate(testCase.template, testCase.homeDir, testCase.os),
        testCase.name,
      ).toBe(testCase.expected);
    }
  });

  it("rejects templates that are not $HOME-rooted", () => {
    expect(() => expandPathTemplate("/etc/passwd", "/home/test", "linux")).toThrow(
      /must be rooted at \$HOME/,
    );
    expect(() => expandPathTemplate("C:\\Windows", "C:\\Users\\test", "win32")).toThrow(
      /must be rooted at \$HOME/,
    );
  });

  it("rejects upward traversal inside templates", () => {
    expect(() => expandPathTemplate("$HOME/../etc/passwd", "/home/test", "linux")).toThrow(
      /must not traverse upward/,
    );
  });
});

describe("normalizePathForId / rootIdFor", () => {
  it("treats Windows separator and case variants as the same identity", () => {
    const a = rootIdFor("C:\\Users\\Test\\.claude\\skills", "win32");
    const b = rootIdFor("c:/users/test/.claude/skills", "win32");
    expect(a).toBe(b);
  });

  it("keeps POSIX paths case-sensitive but drops trailing separators", () => {
    expect(normalizePathForId("/home/test/.claude/skills/", "linux")).toBe(
      "/home/test/.claude/skills",
    );
    expect(rootIdFor("/home/Test/skills", "linux")).not.toBe(
      rootIdFor("/home/test/skills", "linux"),
    );
  });

  it("produces a 64-char hex SHA-256", () => {
    expect(rootIdFor("/home/test/.claude/skills", "linux")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("isPathInside", () => {
  it("accepts the base itself and nested paths", () => {
    expect(isPathInside("/home/test", "/home/test", "linux")).toBe(true);
    expect(isPathInside("/home/test", "/home/test/.agents/skills", "linux")).toBe(true);
  });

  it("rejects siblings and parents", () => {
    expect(isPathInside("/home/test", "/home/other", "linux")).toBe(false);
    expect(isPathInside("/home/test", "/home", "linux")).toBe(false);
    expect(isPathInside("/home/test", "/etc", "linux")).toBe(false);
  });

  it("works with Windows paths", () => {
    expect(isPathInside("C:\\Users\\test", "C:\\Users\\test\\.claude", "win32")).toBe(true);
    expect(isPathInside("C:\\Users\\test", "D:\\other", "win32")).toBe(false);
  });
});

describe("parentTemplate", () => {
  it("returns the $HOME-rooted parent", () => {
    expect(parentTemplate("$HOME/.claude/skills")).toBe("$HOME/.claude");
    expect(parentTemplate("$HOME/.workbuddy/skills-marketplace/skills")).toBe(
      "$HOME/.workbuddy/skills-marketplace",
    );
  });

  it("returns null when the parent would be $HOME itself", () => {
    expect(parentTemplate("$HOME/.claude")).toBeNull();
    expect(parentTemplate("$HOME")).toBeNull();
  });
});
