import fs from "node:fs/promises";
import YAML from "yaml";
import type { SkillIssue } from "../../shared/contracts/skills.js";

/** Default per-file read limit (plan §9.3): larger files are cut, not loaded. */
export const MAX_SKILL_MD_BYTES = 1024 * 1024;

/** Length of the raw-text preview kept for invalid frontmatter (plan §9.4). */
const RAW_PREVIEW_CHARS = 2048;

export interface SkillMdRead {
  /** UTF-8 text, cut at the read limit when the file is larger. */
  content: string;
  /** The raw bytes behind `content` (for hashing without decode loss). */
  buffer: Buffer;
  sizeBytes: number;
  truncated: boolean;
}

/**
 * Reads a SKILL.md respecting the read limit: at most `maxBytes` are ever
 * loaded into memory, and an oversized file is reported, never hidden.
 */
export async function readSkillMd(
  filePath: string,
  maxBytes = MAX_SKILL_MD_BYTES,
): Promise<SkillMdRead> {
  const handle = await fs.open(filePath, "r");
  try {
    const stats = await handle.stat();
    const readBytes = Math.min(stats.size, maxBytes);
    const buffer = Buffer.alloc(readBytes);
    let offset = 0;
    while (offset < readBytes) {
      const { bytesRead } = await handle.read(buffer, offset, readBytes - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const raw = buffer.subarray(0, offset);
    return {
      content: raw.toString("utf8"),
      buffer: raw,
      sizeBytes: stats.size,
      truncated: stats.size > maxBytes,
    };
  } finally {
    await handle.close();
  }
}

export interface ParsedSkillMd {
  /** All frontmatter fields preserved as a raw map (plan §9.4). */
  frontmatter: Record<string, unknown>;
  /** Frontmatter name when valid, otherwise the fallback (directory) name. */
  name: string;
  description: string | null;
  /** False when YAML parsing failed or produced a non-map document. */
  frontmatterValid: boolean;
  /** Raw head of the file, kept only when the frontmatter is invalid. */
  rawPreview: string | null;
  issues: SkillIssue[];
}

function frontmatterBlock(content: string): { yamlText: string; found: boolean } {
  // A frontmatter block is `---` on the very first line, closed by a `---`
  // (or `...`) line. CRLF endings and a UTF-8 BOM are tolerated.
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = text.split("\n");
  if ((lines[0] ?? "").trimEnd() !== "---") {
    return { yamlText: "", found: false };
  }
  for (let i = 1; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trimEnd();
    if (line === "---" || line === "...") {
      return { yamlText: lines.slice(1, i).join("\n"), found: true };
    }
  }
  // Opened but never closed: treat the block as invalid rather than absent.
  return { yamlText: "\0unterminated", found: true };
}

function isPlainMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the value survives being persisted with a snapshot. YAML can express
 * what JSON cannot, e.g. a self-referencing anchor (`a: &a [*a]`).
 */
function isSerializable(value: unknown): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses SKILL.md frontmatter (plan §9.4). Parsing failures never discard the
 * skill: the directory name becomes the temporary name, an invalid-frontmatter
 * issue is attached, and a raw preview is kept for the UI.
 */
export function parseSkillMd(content: string, fallbackName: string): ParsedSkillMd {
  const issues: SkillIssue[] = [];
  const block = frontmatterBlock(content);

  // A file without any frontmatter block is not *invalid* (nothing failed to
  // parse) — it just has no name, so the directory-name fallback applies.
  let frontmatter: Record<string, unknown> = {};
  let frontmatterValid = true;
  if (!block.found) {
    issues.push({
      code: "missing-name",
      severity: "warning",
      message: "SKILL.md has no frontmatter block; using the directory name",
    });
  } else if (block.yamlText === "\0unterminated") {
    frontmatterValid = false;
    issues.push({
      code: "invalid-frontmatter",
      severity: "warning",
      message: "frontmatter block is never closed (missing --- terminator)",
    });
  } else {
    try {
      const parsed: unknown = YAML.parse(block.yamlText);
      if (parsed === null || parsed === undefined) {
        frontmatter = {};
      } else if (isPlainMap(parsed) && isSerializable(parsed)) {
        frontmatter = parsed;
      } else if (isPlainMap(parsed)) {
        frontmatterValid = false;
        issues.push({
          code: "invalid-frontmatter",
          severity: "warning",
          message: "frontmatter cannot be represented as JSON (self-referencing YAML anchor?)",
        });
      } else {
        frontmatterValid = false;
        issues.push({
          code: "invalid-frontmatter",
          severity: "warning",
          message: `frontmatter is not a YAML map (got ${Array.isArray(parsed) ? "array" : typeof parsed})`,
        });
      }
    } catch (error) {
      frontmatterValid = false;
      issues.push({
        code: "invalid-frontmatter",
        severity: "warning",
        message: `frontmatter YAML failed to parse: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`,
      });
    }
  }

  let name: string | null = null;
  const rawName = frontmatter["name"];
  if (typeof rawName === "string" && rawName.trim().length > 0) {
    name = rawName.trim();
  } else if (frontmatterValid && block.found) {
    // Invalid frontmatter already explains the fallback; only a *valid* block
    // that simply lacks a usable name gets its own missing-name issue.
    issues.push({
      code: "missing-name",
      severity: "warning",
      message:
        rawName === undefined
          ? "frontmatter has no name field; using the directory name"
          : "frontmatter name is not a non-empty string; using the directory name",
    });
  }

  const rawDescription = frontmatter["description"];
  const description =
    typeof rawDescription === "string" && rawDescription.trim().length > 0
      ? rawDescription.trim()
      : null;

  return {
    frontmatter,
    name: name ?? fallbackName,
    description,
    frontmatterValid,
    rawPreview: frontmatterValid ? null : content.slice(0, RAW_PREVIEW_CHARS),
    issues,
  };
}
