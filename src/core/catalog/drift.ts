import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  CATALOG_EXCLUDED_DIR_NAMES,
  CATALOG_EXCLUDED_FILE_NAMES,
  CATALOG_EXCLUDED_ROOT_FILE_NAMES,
  CATALOG_RUNTIME_DIR_NAMES,
  type CatalogInstallationCheckDto,
  type CatalogVerifyResult,
  type ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId } from "../paths.js";
import { loadExpectedContent, verifyDirectoryMatchesManifest } from "./adopt.js";
import {
  MARKER_DIGEST_STALE,
  readHubManagedMarker,
  verifyMarkerAgainstAuthority,
} from "./marker.js";
import { findDirectoriesNamed, type ObjectStore } from "./object-store.js";
import { CatalogStoreError, type CatalogStore } from "./store.js";

/**
 * What the catalog leaves out of the digest of a package, for storing one and
 * for checking a copy that nobody can have used yet.
 */
export const CATALOG_DIGEST_EXCLUSIONS = {
  excludedDirNames: CATALOG_EXCLUDED_DIR_NAMES,
  excludedFileNames: CATALOG_EXCLUDED_FILE_NAMES,
  excludedRootFileNames: CATALOG_EXCLUDED_ROOT_FILE_NAMES,
} as const;

const EXCLUDED_AND_RUNTIME_DIR_NAMES: ReadonlySet<string> = new Set([
  ...CATALOG_EXCLUDED_DIR_NAMES,
  ...CATALOG_RUNTIME_DIR_NAMES,
]);

/**
 * What is left out when an installed copy is compared with its revision: also
 * the environments that a skill creates when it is used. The digests stay
 * comparable because import refuses these directories, so that no revision has
 * one. `.git` is refused as well but not left out here: a repository that
 * appears in a managed copy is a change.
 */
export const CATALOG_VERIFICATION_DIGEST_EXCLUSIONS = {
  ...CATALOG_DIGEST_EXCLUSIONS,
  excludedDirNames: EXCLUDED_AND_RUNTIME_DIR_NAMES,
  // Import refuses every spelling, so none of them can be content.
  excludedDirNamesAnyCase: CATALOG_RUNTIME_DIR_NAMES,
} as const;

/** Whether import refuses such a directory although an installed copy may have it. */
export function isRuntimeDirName(name: string): boolean {
  return CATALOG_RUNTIME_DIR_NAMES.has(name.toLowerCase());
}

/**
 * Posix relative paths, sorted, of the directories that only
 * `CATALOG_VERIFICATION_DIGEST_EXCLUSIONS` leaves out. A link of that name is
 * none of them: like every link, it leaves the content unverified.
 */
export function findRuntimeDirs(rootDir: string): Promise<string[]> {
  return findDirectoriesNamed(rootDir, isRuntimeDirName);
}

/** Reason codes besides the `incompleteReasons` of an unfinished digest. */
export const DRIFT_REASON = {
  pathMissing: "path-missing",
  notADirectory: "not-a-directory",
  realPathMismatch: "real-path-mismatch",
  pathUnreadable: "path-unreadable",
  outsideBoundary: "outside-boundary",
  readNotPermitted: "read-not-permitted",
  treeDigestMismatch: "tree-digest-mismatch",
  markerUnreadable: "marker-unreadable",
} as const;

/** Reasons named in an event; a directory full of links would name thousands. */
const MAX_EVENT_REASONS = 10;
const MAX_EVENT_REASON_CHARS = 200;

export interface InspectInstallationOptions {
  os: SupportedOs;
  /**
   * Realpath'd directories that may be read right now. When supplied, an
   * installation outside all of them is reported unverified and not opened.
   */
  boundaryRealDirs?: readonly string[];
  /** Whether policy still allows reading this real path; everything by default. */
  canRead?: (realPath: string) => boolean;
  /**
   * Has the manifests of the installed revisions, which Windows needs to accept
   * a copy without its executable bits. Without it only an identical digest is
   * accepted there.
   */
  objectStore?: Pick<ObjectStore, "readManifest">;
  now?: () => Date;
}

interface Finding extends Pick<
  CatalogInstallationCheckDto,
  "driftState" | "observedTreeDigest" | "markerStatus" | "runtimeDirsPresent" | "reasons"
> {
  /** False when `markerStatus` is only what has to be assumed without looking. */
  markerInspected: boolean;
}

/**
 * Compares one managed installation with its record. Read-only, and never
 * throws for filesystem states.
 *
 * Only `current` means the content was read completely and matches. What could
 * not be read is `unverified`, which claims neither a match nor a change. The
 * marker never influences `driftState`: it is a diagnostic beside it, and it
 * is not looked at when the directory is not the one on record. Nor do the
 * `runtimeDirsPresent`, which are named because they were not compared.
 */
export async function inspectManagedInstallation(
  inst: ManagedInstallationDto,
  opts: InspectInstallationOptions,
): Promise<CatalogInstallationCheckDto> {
  return (await inspect(inst, opts)).check;
}

async function inspect(
  inst: ManagedInstallationDto,
  opts: InspectInstallationOptions,
): Promise<{ check: CatalogInstallationCheckDto; markerInspected: boolean }> {
  const { markerInspected, ...finding } = await findDrift(inst, opts);
  const check = {
    installationId: inst.installationId,
    skillId: inst.skillId,
    lexicalPath: inst.lexicalPath,
    previousState: inst.driftState,
    ...finding,
    checkedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  return { check, markerInspected };
}

async function findDrift(
  inst: ManagedInstallationDto,
  opts: InspectInstallationOptions,
): Promise<Finding> {
  const { os } = opts;
  /** The marker was not verified, and nothing suggests that it is a fake one. */
  const unseenMarker: Finding["markerStatus"] =
    inst.markerNonce === null ? "not-expected" : "missing";
  const withoutContent = (driftState: Finding["driftState"], reason: string): Finding => ({
    driftState,
    observedTreeDigest: null,
    markerStatus: unseenMarker,
    // Where there is no directory, there verifiably is no marker either.
    markerInspected: driftState === "missing",
    reasons: [reason],
  });
  const withoutPath = (error: unknown): Finding => {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return code === "ENOENT" || code === "ENOTDIR"
      ? withoutContent("missing", DRIFT_REASON.pathMissing)
      : withoutContent("unverified", `${DRIFT_REASON.pathUnreadable}:${code}`);
  };

  let stats: Stats;
  let realPath: string;
  try {
    // Resolved first: with a trailing separator lstat would follow a symlink.
    stats = await fs.lstat(path.resolve(inst.lexicalPath));
    if (!stats.isDirectory()) {
      return withoutContent("replaced", DRIFT_REASON.notADirectory);
    }
    realPath = await fs.realpath(inst.lexicalPath);
  } catch (error) {
    return withoutPath(error);
  }
  if (normalizePathForId(realPath, os) !== normalizePathForId(inst.realPath, os)) {
    return withoutContent("replaced", DRIFT_REASON.realPathMismatch);
  }
  if (opts.boundaryRealDirs?.some((dir) => isPathInside(dir, realPath, os)) === false) {
    return withoutContent("unverified", DRIFT_REASON.outsideBoundary);
  }
  if (opts.canRead?.(realPath) === false) {
    return withoutContent("unverified", DRIFT_REASON.readNotPermitted);
  }

  const marker = await readHubManagedMarker(inst.lexicalPath);
  const markerInspected = !(marker.status === "invalid" && marker.reason === "unreadable");
  const verification = markerInspected
    ? verifyMarkerAgainstAuthority(marker, inst)
    : // A permission problem is no evidence of a fake marker.
      { markerStatus: unseenMarker, reason: DRIFT_REASON.markerUnreadable };
  const markerReasons = verification.reason === null ? [] : [verification.reason];

  const { matches, live } = await verifyDirectoryMatchesManifest(
    inst.lexicalPath,
    await loadExpectedContent(inst.installedTreeDigest, os, opts.objectStore),
    {
      os,
      exclusions: CATALOG_VERIFICATION_DIGEST_EXCLUSIONS,
      ...(opts.boundaryRealDirs === undefined ? {} : { boundaryRealDirs: opts.boundaryRealDirs }),
    },
  );
  const runtimeDirsPresent = await findRuntimeDirs(inst.lexicalPath);
  const found = {
    observedTreeDigest: live.digest,
    markerStatus: verification.markerStatus,
    markerInspected,
    ...(runtimeDirsPresent.length === 0 ? {} : { runtimeDirsPresent }),
  };
  if (!live.complete) {
    return {
      ...found,
      driftState: "unverified",
      reasons: [...live.incompleteReasons, ...markerReasons],
    };
  }
  return {
    ...found,
    driftState: matches ? "current" : "drifted",
    reasons: [...(matches ? [] : [DRIFT_REASON.treeDigestMismatch]), ...markerReasons],
  };
}

export interface VerifyInstallationsOptions extends InspectInstallationOptions {
  /** Every installation when omitted; an unknown id is an error. */
  installationIds?: readonly string[];
}

/**
 * Checks installations against the filesystem and records the outcome.
 *
 * `drift_detected` is recorded when an installation enters a state other than
 * `current`, not again while it stays there. Likewise `fake_marker_detected` is
 * recorded when a marker starts to contradict the record. A check that could not
 * look at the marker neither ends nor starts that. The Hub's own marker with an
 * outdated digest is no fake one: it is reported in the check, but not stored as a
 * mismatch, which would keep a fake one that replaces it from being noticed.
 */
export async function verifyInstallations(
  store: CatalogStore,
  opts: VerifyInstallationsOptions,
): Promise<CatalogVerifyResult> {
  const installations =
    opts.installationIds === undefined
      ? store.listInstallations()
      : [...new Set(opts.installationIds)].map((installationId) => {
          const found = store.getInstallation(installationId);
          if (found === null) {
            throw new CatalogStoreError(
              "installation-not-found",
              `no such managed installation: ${installationId}`,
            );
          }
          return found;
        });

  const results: CatalogInstallationCheckDto[] = [];
  for (const inst of installations) {
    const { check, markerInspected } = await inspect(inst, opts);
    recordCheck(store, inst, check, markerInspected);
    results.push(check);
  }
  return { checkedAt: (opts.now?.() ?? new Date()).toISOString(), results };
}

function recordCheck(
  store: CatalogStore,
  inst: ManagedInstallationDto,
  check: CatalogInstallationCheckDto,
  markerInspected: boolean,
): void {
  const { driftState, previousState, markerStatus, checkedAt } = check;
  const changed = driftState !== previousState;
  const previousMarkerStatus = inst.lastMarkerStatus ?? null;
  const isStaleMarker = check.reasons.includes(MARKER_DIGEST_STALE);
  const event = {
    skillId: inst.skillId,
    revisionId: inst.installedRevisionId,
    now: checkedAt,
  };
  store.transaction(() => {
    store.updateInstallationCheck(inst.installationId, {
      driftState,
      lastMarkerStatus: isStaleMarker
        ? null
        : markerInspected
          ? markerStatus
          : previousMarkerStatus,
      lastVerifiedAt: checkedAt,
      updatedAt: changed ? checkedAt : inst.updatedAt,
    });
    if (changed && driftState !== "current") {
      store.recordEvent({
        ...event,
        eventType: "drift_detected",
        detail: {
          installationId: inst.installationId,
          from: previousState,
          to: driftState,
          observedTreeDigest: check.observedTreeDigest,
          reasonCount: check.reasons.length,
          reasons: check.reasons
            .slice(0, MAX_EVENT_REASONS)
            .map((reason) => reason.slice(0, MAX_EVENT_REASON_CHARS)),
        },
      });
    }
    if (markerStatus === "mismatch" && !isStaleMarker && previousMarkerStatus !== "mismatch") {
      store.recordEvent({
        ...event,
        eventType: "fake_marker_detected",
        detail: { installationId: inst.installationId },
      });
    }
  });
}

/**
 * Whether a directory carries a Hub marker the catalog knows nothing about,
 * be it shipped with a download or left over from another catalog. A marker
 * that merely cannot be read is not reported. Pass null for `store` when there
 * is no catalog yet: every marker is untracked then.
 */
export async function detectUntrackedMarker(
  dirPath: string,
  store: Pick<CatalogStore, "listInstallations"> | null,
  os: SupportedOs,
): Promise<boolean> {
  const marker = await readHubManagedMarker(dirPath);
  if (
    marker.status === "missing" ||
    (marker.status === "invalid" && marker.reason === "unreadable")
  ) {
    return false;
  }
  // Like ownership, a record counts for a real path, however it was reached.
  const identity = normalizePathForId(await fs.realpath(dirPath).catch(() => dirPath), os);
  return !store
    ?.listInstallations()
    .some((entry) => normalizePathForId(entry.realPath, os) === identity);
}
