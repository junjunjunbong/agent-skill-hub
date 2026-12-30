import { timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  CatalogInstallationCheckDto,
  HubManagedMarkerPayload,
} from "../../shared/contracts/catalog.js";
import { HUB_MANAGED_MARKER, OWNERSHIP_REASON } from "../policy/ownership.js";
import { writeFileAtomic } from "../storage/atomic.js";

/**
 * The `.hub-managed.json` marker is auxiliary: `managed_installations` in the
 * catalog DB alone decides what is hub-managed. A downloaded skill can ship a
 * marker and a user can delete one, so it only ever serves as a cross-check.
 */
export { HUB_MANAGED_MARKER };

/** Far above any marker that satisfies {@link hubManagedMarkerSchema}. */
export const MAX_HUB_MARKER_BYTES = 16 * 1024;

export const hubManagedMarkerSchema = z
  .object({
    schemaVersion: z.literal(1),
    skillId: z.string().min(1).max(128),
    installationId: z.string().min(1).max(128),
    markerNonce: z.string().min(16).max(256),
    installedTreeDigest: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: z.string().min(1).max(64),
  })
  .strict() satisfies z.ZodType<HubManagedMarkerPayload>;

export type HubManagedMarkerInvalidReason =
  | "not-regular-file"
  | "too-large"
  | "invalid-json"
  | "invalid-schema"
  /** Any other I/O error, such as EACCES; whether a marker exists may be unknown. */
  | "unreadable";

export type HubManagedMarkerReadResult =
  | { status: "ok"; payload: HubManagedMarkerPayload }
  | { status: "missing" }
  | { status: "invalid"; reason: HubManagedMarkerInvalidReason };

// A marker swapped for a symlink or FIFO after the lstat must neither be
// followed nor block the open. Windows defines neither flag.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function invalid(reason: HubManagedMarkerInvalidReason): HubManagedMarkerReadResult {
  return { status: "invalid", reason };
}

function resultForIoError(error: unknown): HubManagedMarkerReadResult {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : invalid("unreadable");
}

/** Reads at most `limit` bytes from the start of the file. */
async function readUpTo(handle: fs.FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let offset = 0;
  while (offset < limit) {
    const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
    if (bytesRead === 0) {
      break;
    }
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

function parseMarker(text: string): HubManagedMarkerReadResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return invalid("invalid-json");
  }
  const parsed = hubManagedMarkerSchema.safeParse(json);
  return parsed.success ? { status: "ok", payload: parsed.data } : invalid("invalid-schema");
}

/**
 * Reads the marker inside `dirPath` as untrusted input. Never throws for
 * filesystem states: whatever is not a well-formed marker is named instead.
 * `dirPath` itself may be a symlink; the marker may not.
 */
export async function readHubManagedMarker(dirPath: string): Promise<HubManagedMarkerReadResult> {
  const markerPath = path.join(dirPath, HUB_MANAGED_MARKER);
  let handle: fs.FileHandle | undefined;
  try {
    // Merely opening a FIFO or device can block or have side effects.
    if (!(await fs.lstat(markerPath)).isFile()) {
      return invalid("not-regular-file");
    }
    try {
      handle = await fs.open(markerPath, READ_FLAGS);
    } catch (error) {
      // O_NOFOLLOW hit a symlink that was swapped in after the lstat.
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        return invalid("not-regular-file");
      }
      throw error;
    }
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return invalid("not-regular-file");
    }
    if (stats.size > MAX_HUB_MARKER_BYTES) {
      return invalid("too-large");
    }
    // One byte more than allowed reveals a file that grew after the stat.
    const bytes = await readUpTo(handle, MAX_HUB_MARKER_BYTES + 1);
    if (bytes.length > MAX_HUB_MARKER_BYTES) {
      return invalid("too-large");
    }
    return parseMarker(bytes.toString("utf8"));
  } catch (error) {
    return resultForIoError(error);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Writes the marker into an existing, real skill directory. Rejects an invalid
 * payload, and a `dirPath` that is missing or itself a symlink, before anything
 * is written. An existing marker is replaced, never written through.
 */
export async function writeHubManagedMarker(
  dirPath: string,
  payload: HubManagedMarkerPayload,
): Promise<void> {
  const validated = hubManagedMarkerSchema.parse(payload);
  if (!path.isAbsolute(dirPath)) {
    throw new Error(`refusing to write a hub marker to a non-absolute path: ${dirPath}`);
  }
  // Drops trailing separators, with which lstat would follow a symlink.
  const dir = path.resolve(dirPath);
  // Checked here because writeFileAtomic would create a missing directory.
  if (!(await fs.lstat(dir)).isDirectory()) {
    throw new Error(`refusing to write a hub marker: not a real directory: ${dir}`);
  }
  await writeFileAtomic(
    path.join(dir, HUB_MANAGED_MARKER),
    `${JSON.stringify(validated, null, 2)}\n`,
    { mode: 0o644 },
  );
}

/** What the catalog DB records about an installation; null when it has no record. */
export interface HubManagedMarkerAuthority {
  skillId: string;
  installationId: string;
  /** Null when no marker was ever deployed for this installation. */
  markerNonce: string | null;
  /** Also compared when supplied: a marker of an earlier deployment names another digest. */
  installedTreeDigest?: string;
}

/**
 * The marker is the Hub's own, down to the secret nonce, but names an earlier
 * content, as one does that could not be written again after a change.
 */
export const MARKER_DIGEST_STALE = "marker-digest-stale";

export interface HubManagedMarkerVerification {
  /** Pass on as `OwnershipInput.hubManagedVerified`. Follows the DB record alone. */
  hubManagedVerified: boolean;
  markerStatus: CatalogInstallationCheckDto["markerStatus"];
  reason:
    | "fake-or-untracked-hub-marker"
    | "marker-missing"
    | "marker-mismatch"
    | typeof MARKER_DIGEST_STALE
    | null;
}

function constantTimeEqual(left: string, right: string): boolean {
  const [a, b] = [Buffer.from(left, "utf8"), Buffer.from(right, "utf8")];
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Cross-checks the marker on disk against the DB record. The marker can only
 * raise a diagnostic: it never grants hub-managed status without a record, and
 * a missing or mismatching one never revokes it.
 */
export function verifyMarkerAgainstAuthority(
  markerResult: HubManagedMarkerReadResult,
  authority: HubManagedMarkerAuthority | null,
): HubManagedMarkerVerification {
  if (authority === null) {
    return markerResult.status === "missing"
      ? { hubManagedVerified: false, markerStatus: "not-expected", reason: null }
      : {
          hubManagedVerified: false,
          markerStatus: "mismatch",
          reason: OWNERSHIP_REASON.fakeOrUntrackedHubMarker,
        };
  }
  if (markerResult.status === "missing") {
    return authority.markerNonce === null
      ? { hubManagedVerified: true, markerStatus: "not-expected", reason: null }
      : { hubManagedVerified: true, markerStatus: "missing", reason: "marker-missing" };
  }
  const isOwn =
    markerResult.status === "ok" &&
    authority.markerNonce !== null &&
    constantTimeEqual(markerResult.payload.skillId, authority.skillId) &&
    constantTimeEqual(markerResult.payload.installationId, authority.installationId) &&
    constantTimeEqual(markerResult.payload.markerNonce, authority.markerNonce);
  if (!isOwn) {
    return { hubManagedVerified: true, markerStatus: "mismatch", reason: "marker-mismatch" };
  }
  return authority.installedTreeDigest === undefined ||
    markerResult.payload.installedTreeDigest === authority.installedTreeDigest
    ? { hubManagedVerified: true, markerStatus: "verified", reason: null }
    : { hubManagedVerified: true, markerStatus: "mismatch", reason: MARKER_DIGEST_STALE };
}
