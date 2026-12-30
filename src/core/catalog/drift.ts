import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  CATALOG_EXCLUDED_DIR_NAMES,
  CATALOG_EXCLUDED_FILE_NAMES,
  CATALOG_EXCLUDED_ROOT_FILE_NAMES,
  type CatalogInstallationCheckDto,
  type CatalogVerifyResult,
  type ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import type { SupportedOs } from "../../shared/os.js";
import { computeTreeDigest } from "../identity/tree-digest.js";
import { isPathInside, normalizePathForId } from "../paths.js";
import { readHubManagedMarker, verifyMarkerAgainstAuthority } from "./marker.js";
import { CatalogStoreError, type CatalogStore } from "./store.js";

/**
 * What the catalog leaves out of a digest. A digest is only comparable with
 * one computed under the same exclusions, so import, extraction and drift
 * checks all have to pass exactly these.
 */
export const CATALOG_DIGEST_EXCLUSIONS = {
  excludedDirNames: CATALOG_EXCLUDED_DIR_NAMES,
  excludedFileNames: CATALOG_EXCLUDED_FILE_NAMES,
  excludedRootFileNames: CATALOG_EXCLUDED_ROOT_FILE_NAMES,
} as const;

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
  now?: () => Date;
}

type Finding = Pick<
  CatalogInstallationCheckDto,
  "driftState" | "observedTreeDigest" | "markerStatus" | "reasons"
>;

/**
 * Compares one managed installation with its record. Read-only, and never
 * throws for filesystem states.
 *
 * Only `current` means the content was read completely and matches. What could
 * not be read is `unverified`, which claims neither a match nor a change. The
 * marker never influences `driftState`: it is a diagnostic beside it, and it
 * is not looked at when the directory is not the one on record.
 */
export async function inspectManagedInstallation(
  inst: ManagedInstallationDto,
  opts: InspectInstallationOptions,
): Promise<CatalogInstallationCheckDto> {
  const finding = await findDrift(inst, opts);
  return {
    installationId: inst.installationId,
    skillId: inst.skillId,
    lexicalPath: inst.lexicalPath,
    previousState: inst.driftState,
    ...finding,
    checkedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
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
  const verification =
    marker.status === "invalid" && marker.reason === "unreadable"
      ? // A permission problem is no evidence of a fake marker.
        { markerStatus: unseenMarker, reason: DRIFT_REASON.markerUnreadable }
      : verifyMarkerAgainstAuthority(marker, inst);
  const { markerStatus } = verification;
  const markerReasons = verification.reason === null ? [] : [verification.reason];

  const live = await computeTreeDigest(inst.lexicalPath, {
    ...CATALOG_DIGEST_EXCLUSIONS,
    os,
    ...(opts.boundaryRealDirs === undefined ? {} : { boundaryRealDirs: opts.boundaryRealDirs }),
  });
  if (!live.complete || live.digest === null) {
    return {
      driftState: "unverified",
      observedTreeDigest: null,
      markerStatus,
      reasons: [...live.incompleteReasons, ...markerReasons],
    };
  }
  const isCurrent = live.digest === inst.installedTreeDigest;
  return {
    driftState: isCurrent ? "current" : "drifted",
    observedTreeDigest: live.digest,
    markerStatus,
    reasons: [...(isCurrent ? [] : [DRIFT_REASON.treeDigestMismatch]), ...markerReasons],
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
 * `current`, not again while it stays there. `fake_marker_detected` is recorded
 * by every check that finds a marker contradicting the record, because marker
 * findings are not stored and so cannot be compared with the previous ones.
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
    const check = await inspectManagedInstallation(inst, opts);
    recordCheck(store, inst, check);
    results.push(check);
  }
  return { checkedAt: (opts.now?.() ?? new Date()).toISOString(), results };
}

function recordCheck(
  store: CatalogStore,
  inst: ManagedInstallationDto,
  check: CatalogInstallationCheckDto,
): void {
  const { driftState, previousState, markerStatus, checkedAt } = check;
  const changed = driftState !== previousState;
  const event = {
    skillId: inst.skillId,
    revisionId: inst.installedRevisionId,
    now: checkedAt,
  };
  store.transaction(() => {
    store.updateInstallationDrift(
      inst.installationId,
      driftState,
      checkedAt,
      changed ? checkedAt : inst.updatedAt,
    );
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
    if (markerStatus === "mismatch") {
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
