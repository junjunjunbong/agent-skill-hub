import path from "node:path";
import type { SupportedOs } from "../shared/os.js";
import { sha256Hex } from "./ids.js";

export function pathModuleFor(os: SupportedOs): typeof path.posix {
  return os === "win32" ? path.win32 : path.posix;
}

const HOME_PREFIXES = ["$HOME/", "${HOME}/", "~/"];
const HOME_TOKENS = ["$HOME", "${HOME}", "~"];

/**
 * Expands a $HOME-rooted path template into an absolute path for the given
 * OS. Templates always use forward slashes; the result uses the target OS
 * separator. Only $HOME-rooted templates are supported in Phase 1 so no
 * arbitrary absolute path can enter the scan surface.
 */
export function expandPathTemplate(template: string, homeDir: string, os: SupportedOs): string {
  const p = pathModuleFor(os);
  let rest: string | null = null;
  if (HOME_TOKENS.includes(template)) {
    rest = "";
  } else {
    for (const prefix of HOME_PREFIXES) {
      if (template.startsWith(prefix)) {
        rest = template.slice(prefix.length);
        break;
      }
    }
  }
  if (rest === null) {
    throw new Error(`unsupported path template (must be rooted at $HOME): ${template}`);
  }
  const segments = rest.split("/").filter((segment) => segment.length > 0);
  if (segments.includes("..")) {
    throw new Error(`path template must not traverse upward: ${template}`);
  }
  return p.normalize(segments.length === 0 ? homeDir : p.join(homeDir, ...segments));
}

/**
 * Canonical string form used for hashing path identities. Windows paths are
 * case-insensitive and tolerate both separators, so they are lower-cased and
 * slash-normalized; POSIX paths only lose a trailing separator.
 */
export function normalizePathForId(value: string, os: SupportedOs): string {
  const p = pathModuleFor(os);
  let normalized = p.normalize(value);
  if (os === "win32") {
    normalized = normalized.replaceAll("\\", "/").toLowerCase();
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** Root ids follow the plan §7.6 rule: SHA-256 of the normalized lexical path. */
export function rootIdFor(value: string, os: SupportedOs): string {
  return sha256Hex(normalizePathForId(value, os));
}

/** True when `target` is the same as or contained in `base` (both absolute). */
export function isPathInside(base: string, target: string, os: SupportedOs): boolean {
  const p = pathModuleFor(os);
  const relative = p.relative(base, target);
  if (relative === "") {
    return true;
  }
  return !relative.startsWith("..") && !p.isAbsolute(relative);
}

/** Template for the parent directory of a template, staying $HOME-rooted. */
export function parentTemplate(template: string): string | null {
  const idx = template.lastIndexOf("/");
  if (idx <= 0) {
    return null;
  }
  const parent = template.slice(0, idx);
  return HOME_TOKENS.includes(parent) ? null : parent;
}
