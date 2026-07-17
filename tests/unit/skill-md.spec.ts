import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSkillMd, readSkillMd } from "../../src/core/scanner/skill-md.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

function issueCodes(parsed: { issues: Array<{ code: string }> }): string[] {
  return parsed.issues.map((issue) => issue.code);
}

describe("parseSkillMd", () => {
  it("parses valid frontmatter and preserves unknown fields raw", () => {
    const parsed = parseSkillMd(
      [
        "---",
        "name: my-skill",
        "description: does things",
        "version: 1.2.3",
        "custom_field:",
        "  - a",
        "  - b",
        "---",
        "",
        "# body",
      ].join("\n"),
      "dir-name",
    );
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("does things");
    expect(parsed.frontmatterValid).toBe(true);
    expect(parsed.frontmatter["version"]).toBe("1.2.3");
    expect(parsed.frontmatter["custom_field"]).toEqual(["a", "b"]);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.rawPreview).toBeNull();
  });

  it("tolerates CRLF line endings and a UTF-8 BOM", () => {
    const parsed = parseSkillMd("﻿---\r\nname: crlf-skill\r\n---\r\n\r\nbody\r\n", "dir");
    expect(parsed.name).toBe("crlf-skill");
    expect(parsed.frontmatterValid).toBe(true);
  });

  it("keeps invalid YAML as an issue with a raw preview, name falls back", () => {
    const content = '---\nname: [unclosed\ndescription: "broken\n---\n\n# body\n';
    const parsed = parseSkillMd(content, "broken-dir");
    expect(parsed.name).toBe("broken-dir");
    expect(parsed.frontmatterValid).toBe(false);
    expect(issueCodes(parsed)).toEqual(["invalid-frontmatter"]);
    expect(parsed.rawPreview).toContain("[unclosed");
  });

  it("flags an unterminated frontmatter block as invalid", () => {
    const parsed = parseSkillMd("---\nname: never-closed\n\n# body\n", "dir");
    expect(parsed.frontmatterValid).toBe(false);
    expect(issueCodes(parsed)).toEqual(["invalid-frontmatter"]);
    expect(parsed.name).toBe("dir");
  });

  it("flags non-map frontmatter (array) as invalid", () => {
    const parsed = parseSkillMd("---\n- just\n- a-list\n---\nbody\n", "dir");
    expect(parsed.frontmatterValid).toBe(false);
    expect(issueCodes(parsed)).toEqual(["invalid-frontmatter"]);
  });

  it("uses the directory name when there is no frontmatter block at all", () => {
    const parsed = parseSkillMd("# plain markdown\n\nno frontmatter here\n", "plain-dir");
    expect(parsed.name).toBe("plain-dir");
    expect(parsed.frontmatterValid).toBe(true);
    expect(issueCodes(parsed)).toEqual(["missing-name"]);
    expect(parsed.rawPreview).toBeNull();
  });

  it("flags a valid block without a usable name (missing and non-string)", () => {
    const missing = parseSkillMd("---\ndescription: only description\n---\nbody\n", "dir-a");
    expect(missing.name).toBe("dir-a");
    expect(issueCodes(missing)).toEqual(["missing-name"]);

    const numeric = parseSkillMd("---\nname: 42\n---\nbody\n", "dir-b");
    expect(numeric.name).toBe("dir-b");
    expect(issueCodes(numeric)).toEqual(["missing-name"]);
    expect(numeric.frontmatter["name"]).toBe(42);
  });

  it("treats an empty frontmatter block as valid but nameless", () => {
    const parsed = parseSkillMd("---\n---\nbody\n", "empty-dir");
    expect(parsed.frontmatterValid).toBe(true);
    expect(parsed.name).toBe("empty-dir");
    expect(issueCodes(parsed)).toEqual(["missing-name"]);
  });
});

describe("readSkillMd", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  it("reads small files fully and cuts oversized files at the limit", async () => {
    const home = await makeTmpHome();
    homes.push(home);
    const small = path.join(home.homeDir, "small.md");
    await fs.writeFile(small, "---\nname: s\n---\nbody\n", "utf8");
    const smallRead = await readSkillMd(small, 1024);
    expect(smallRead.truncated).toBe(false);
    expect(smallRead.content).toContain("body");

    const big = path.join(home.homeDir, "big.md");
    await fs.writeFile(big, `---\nname: big\n---\n${"x".repeat(4096)}`, "utf8");
    const bigRead = await readSkillMd(big, 1024);
    expect(bigRead.truncated).toBe(true);
    expect(bigRead.sizeBytes).toBeGreaterThan(1024);
    expect(bigRead.buffer.length).toBe(1024);
  });
});
