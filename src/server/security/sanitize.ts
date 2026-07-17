import fs from "node:fs/promises";
import type { FastifyServerOptions } from "fastify";

/**
 * One shared sanitation policy for everything the server logs (Phase 6
 * §3.4): secret-bearing fields are redacted by key name, and the user's
 * home directory (lexical and real form) is replaced by "~" in every
 * logged string. Client-facing error bodies never carry stacks or paths —
 * see the error handler in app.ts.
 */

export const REDACTED = "[REDACTED]";

/** Key names whose values must never reach a log line. */
const SECRET_KEY_PATTERN = /token|cookie|authorization|csrf|secret|session|password/i;

/** How deep sanitizeLogArgument walks nested log objects. */
const MAX_DEPTH = 6;

export type HomeMasker = (value: string) => string;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds the home-path masker. Both the lexical home and its realpath are
 * masked (macOS keeps homes behind /var -> /private/var style links), and
 * Windows paths match case-insensitively with either separator.
 */
export async function createHomeMasker(homeDir: string): Promise<HomeMasker> {
  const forms = new Set<string>([homeDir]);
  try {
    forms.add(await fs.realpath(homeDir));
  } catch {
    // Unresolvable home: mask the lexical form only.
  }
  const patterns = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) => new RegExp(escapeRegExp(form).replaceAll("\\\\", "[\\\\/]"), "gi"));
  return (value: string): string => {
    let masked = value;
    for (const pattern of patterns) {
      masked = masked.replace(pattern, "~");
    }
    return masked;
  };
}

/** Deep-sanitizes one log argument: redact secret keys, mask home paths. */
export function sanitizeLogArgument(value: unknown, mask: HomeMasker, depth = 0): unknown {
  if (typeof value === "string") {
    return mask(value);
  }
  if (value === null || typeof value !== "object" || depth >= MAX_DEPTH) {
    return value;
  }
  if (value instanceof Error) {
    // Error fields are enumerable-hostile; rebuild the loggable shape.
    return {
      name: value.name,
      message: mask(value.message),
      stack: value.stack === undefined ? undefined : mask(value.stack),
    };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeLogArgument(entry, mask, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = SECRET_KEY_PATTERN.test(key)
      ? REDACTED
      : sanitizeLogArgument(entry, mask, depth + 1);
  }
  return result;
}

/**
 * Logger options wiring the shared policy into pino: header redaction for
 * the request serializer plus a logMethod hook so every app.log call —
 * including objects like { file: <path under home> } — is sanitized.
 */
export function buildLoggerOptions(
  mask: HomeMasker,
  stream?: NodeJS.WritableStream,
): FastifyServerOptions["logger"] {
  const options = {
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.headers["x-agent-skill-hub-csrf"]',
        'res.headers["set-cookie"]',
      ],
      censor: REDACTED,
    },
    hooks: {
      logMethod(this: unknown, args: unknown[], method: (...call: unknown[]) => void): void {
        method.apply(
          this,
          args.map((argument) => sanitizeLogArgument(argument, mask)),
        );
      },
    },
  };
  return (stream === undefined ? options : { ...options, stream }) as FastifyServerOptions["logger"];
}
