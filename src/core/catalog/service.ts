import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CatalogAcceptCurrentRequest,
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportRequest,
  CatalogImportResult,
  CatalogListResponse,
  CatalogRevisionDto,
  CatalogRevisionManifestDto,
  CatalogSkillDetailDto,
  CatalogSkillDto,
  CatalogVerifyResult,
  ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import type { JournalRecord, OperationPermission } from "../../shared/contracts/operations.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { JournalSuspendedError, OperationJournal } from "../operations/journal.js";
import { isPathInside, normalizePathForId } from "../paths.js";
import {
  classifyOwnership,
  detectHubManagedMarker,
  findDeepestApprovedRoot,
  isProtectedOwnership,
  type OwnershipClassification,
  type OwnershipInput,
} from "../policy/ownership.js";
import {
  hasPermission,
  type PermissionPolicy,
  type PermissionPolicyStore,
} from "../policy/permissions.js";
import type { AppContext } from "../storage/app-context.js";
import { FileLockTimeoutError, type FileLockOptions } from "../storage/atomic.js";
import {
  resolveLiveBoundaries,
  verifyPathWithinBoundaries,
  type BoundarySet,
} from "../storage/boundary.js";
import {
  CatalogAdoptError,
  cleanupStaleStagingDirs,
  importDirectoryToCatalog,
  loadExpectedContent,
  MAX_NOTE_CHARS,
  requireActiveSkill,
  stripControlChars,
  verifyDirectoryMatchesManifest,
  type CatalogAdoptErrorCode,
  type ExpectedContent,
  type ImportDirectoryOptions,
  type ImportDirectoryResult,
} from "./adopt.js";
import {
  CatalogDbError,
  CatalogSuspendedError,
  openCatalogDatabase,
  withCatalogLock,
  type CatalogDatabase,
} from "./db.js";
import {
  CATALOG_DIGEST_EXCLUSIONS,
  CATALOG_VERIFICATION_DIGEST_EXCLUSIONS,
  verifyInstallations,
} from "./drift.js";
import { runCatalogFsck } from "./fsck.js";
import { writeHubManagedMarker } from "./marker.js";
import { ObjectStore, ObjectStoreError, type ObjectStoreErrorCode } from "./object-store.js";
import { CatalogStore, CatalogStoreError, type CatalogStoreErrorCode } from "./store.js";

/** What went wrong below the service keeps its own code. */
export type CatalogServiceErrorCode =
  | "confirm-required"
  | "instance-not-found"
  /** The instance is a link, a file or broken, so there is nothing to capture. */
  | "unsupported-instance"
  /** The location no longer is what the snapshot or the catalog recorded. */
  | "instance-changed"
  | "permission-denied"
  | "protected-source"
  /** The database refuses every mutation until its problem is resolved. */
  | "catalog-suspended"
  /** An unfinished operation may still change the directory or its record. */
  | "operation-pending"
  /** Another process holds the lock or the database; trying again may help. */
  | "catalog-busy"
  | "catalog-unavailable"
  | CatalogStoreErrorCode
  | CatalogAdoptErrorCode
  | ObjectStoreErrorCode;

export class CatalogServiceError extends Error {
  constructor(
    readonly code: CatalogServiceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CatalogServiceError";
  }
}

/** Gives every known failure one type; anything unexpected passes through. */
function toServiceError(error: unknown): unknown {
  const wrap = (code: CatalogServiceErrorCode, message: string) =>
    new CatalogServiceError(code, message, { cause: error });
  if (
    error instanceof CatalogStoreError ||
    error instanceof CatalogAdoptError ||
    error instanceof ObjectStoreError
  ) {
    return wrap(error.code, error.message);
  }
  if (error instanceof CatalogSuspendedError) {
    return wrap("catalog-suspended", error.message);
  }
  if (error instanceof JournalSuspendedError) {
    // A record that cannot be read may be of an operation that is not finished.
    return wrap("operation-pending", error.message);
  }
  if (error instanceof FileLockTimeoutError) {
    return wrap("catalog-busy", error.message);
  }
  if (error instanceof CatalogDbError) {
    return wrap(error.code === "busy" ? "catalog-busy" : "catalog-unavailable", error.message);
  }
  return error;
}

async function withServiceErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toServiceError(error);
  }
}

interface RefreshableList<T> {
  list(): readonly T[];
  /** Rereads the list from disk; without it, `list()` has to be current already. */
  refresh?(): Promise<void>;
}

export interface CatalogServiceDeps {
  context: AppContext;
  permissions: Pick<PermissionPolicyStore, "load">;
  /** `ProjectsManager` and `ApprovedRootStore` satisfy these. */
  projects: RefreshableList<{ id: string; path: string }>;
  approvedRoots: RefreshableList<{ path: string; realPath: string }>;
  getSnapshot: () => ScanSnapshot | null | Promise<ScanSnapshot | null>;
  /** Limits for one package; the catalog defaults when omitted. */
  maxBytes?: number;
  maxEntries?: number;
  lock?: FileLockOptions;
}

/** Targets are named by the instance ids of the snapshot, never by path. */
export interface CatalogAdoptRequest {
  instanceId: string;
  /** Adds to this skill, or attaches to its revision that already has the content. */
  skillId?: string;
  slug?: string;
  displayName?: string;
  note?: string;
  /** Also write `.hub-managed.json` into the directory; nothing is written by default. */
  writeMarker?: boolean;
  /** Defaults to the platform observing the instance, if there is exactly one. */
  platformId?: string;
  confirm: boolean;
}

export interface CatalogAdoptResult extends CatalogImportResult {
  installation: ManagedInstallationDto;
  /** True when the skill already had a revision with this content. */
  reusedRevision: boolean;
}

/** Installations are named by their id in the catalog, never by path. */
export interface CatalogForgetRequest {
  installationId: string;
  confirm: boolean;
}

export interface CatalogAcceptRequest extends Omit<CatalogAcceptCurrentRequest, "confirm"> {
  installationId: string;
  confirm: boolean;
}

/** An open, writable catalog and the object store that belongs to it. */
export interface LockedCatalog {
  db: CatalogDatabase;
  store: CatalogStore;
  objectStore: ObjectStore;
}

/** What the user approved, as it is on disk right now. */
interface LiveAuthority {
  policy: PermissionPolicy;
  permissionsRecovered: boolean;
  projects: readonly { id: string; path: string }[];
  approvedRoots: readonly { path: string; realPath: string }[];
  boundaries: BoundarySet;
  homeRealPath: string | null;
}

interface LiveSource {
  lexicalPath: string;
  realPath: string;
  authority: LiveAuthority;
}

/**
 * The one way to use the catalog, shared by operations, the HTTP API and the
 * CLI so that all enforce the same rules. Permissions and approved locations
 * are read from disk again for every call, since another process sharing this
 * home may have revoked them.
 *
 * Every change holds `catalog.lock`. LOCK ORDER: whoever also needs the
 * `operations.lock` of `OperationJournal` MUST take that one FIRST and only then
 * call into this service. The locks are not reentrant either, so nothing that
 * runs inside `withLockedCatalog` may call another locking method.
 *
 * `forgetInstallation` and `acceptCurrentContent` take both locks themselves, in
 * that order, and so must not be called by anyone who holds either of them.
 *
 * Reads take no lock. Only an authorized import or adoption, and
 * `withLockedCatalog`, create a catalog that does not exist yet.
 */
export class CatalogService {
  private readonly objectStore: ObjectStore;
  /** Only read here, to stay out of the way of operations. */
  private readonly journal: OperationJournal;

  constructor(private readonly deps: CatalogServiceDeps) {
    this.journal = new OperationJournal(deps.context);
    this.objectStore = new ObjectStore({
      objectsDir: deps.context.catalogObjectsDir,
      manifestsDir: deps.context.catalogManifestsDir,
    });
  }

  // --- reading ---

  getHealth(): Promise<CatalogHealthDto> {
    return this.read(async ({ health }) => health);
  }

  /** Includes retired skills. A damaged catalog lists nothing but says why. */
  listSkills(): Promise<CatalogListResponse> {
    return this.read(async ({ db, store, health }) => {
      if (!health.initialized) {
        return { health, skills: [] };
      }
      try {
        return { health, skills: store.listSkillSummaries() };
      } catch (error) {
        if (error instanceof CatalogDbError && db.suspended) {
          return { health: db.getHealth(), skills: [] };
        }
        throw error;
      }
    });
  }

  getSkillDetail(skillId: string): Promise<CatalogSkillDetailDto> {
    return this.read(async ({ store, health }) => {
      const skill = health.initialized || health.suspended ? store.getSkill(skillId) : null;
      if (skill === null) {
        throw new CatalogServiceError("skill-not-found", `no such skill: ${skillId}`);
      }
      return {
        skill,
        revisions: store.listRevisionsForSkill(skillId),
        installations: store.listInstallations({ skillId }),
        sources: store.listSourcesForSkill(skillId),
      };
    });
  }

  /** The manifest is verified against its digest before it is returned. */
  getRevisionDetail(
    revisionId: string,
  ): Promise<{ revision: CatalogRevisionDto; manifest: CatalogRevisionManifestDto }> {
    return this.read(async ({ store, health }) => {
      const revision =
        health.initialized || health.suspended ? store.getRevision(revisionId) : null;
      if (revision === null) {
        throw new CatalogServiceError("revision-not-found", `no such revision: ${revisionId}`);
      }
      return { revision, manifest: await this.objectStore.readManifest(revision.treeDigest) };
    });
  }

  /**
   * The record that makes a directory hub-managed, for ownership checks. Null
   * means that it is not managed. A suspended catalog cannot tell and refuses
   * with `catalog-suspended`, so that a managed directory never passes for an
   * unmanaged one. Safe to call under any lock.
   */
  lookupInstallationByRealPath(realPath: string): Promise<ManagedInstallationDto | null> {
    return this.read(async ({ store, health }) => {
      assertNotSuspended(health);
      return health.initialized ? store.findInstallationByRealPath(realPath) : null;
    });
  }

  /**
   * The real path of every managed installation, as `normalizePathForId` writes
   * it, for callers that would otherwise look up one path after the other. Null
   * without a catalog; refuses like `lookupInstallationByRealPath`.
   */
  listManagedRealPaths(): Promise<Set<string> | null> {
    return this.read(async ({ store, health }) => {
      assertNotSuspended(health);
      return health.initialized
        ? new Set(
            store
              .listInstallations()
              .map(({ realPath }) => normalizePathForId(realPath, this.deps.context.os)),
          )
        : null;
    });
  }

  // --- changing ---

  /** Copies an observed skill into the catalog. The directory itself stays as it is. */
  importFromInstance(req: CatalogImportRequest): Promise<CatalogImportResult> {
    return withServiceErrors(async () => {
      assertConfirmed(req.confirm);
      const { instance, snapshot } = await this.findDirectoryInstance(req.instanceId);
      return withCatalogLock(
        this.deps.context,
        async () => {
          const source = await this.verifySource(instance);
          this.requirePermission(source, "read-content");
          return this.openWritable(async (catalog) => {
            const isManaged = catalog.store.findInstallationByRealPath(source.realPath) !== null;
            const { ownership } = await this.classify(instance, snapshot, source, isManaged);
            const imported = await this.runImport(catalog, source, req, { sourceKind: ownership });
            return {
              skill: imported.skill,
              revision: imported.revision,
              source: imported.source,
              storedObjectCount: imported.storedObjectCount,
              reusedObjectCount: imported.reusedObjectCount,
              warnings: imported.warnings,
            };
          });
        },
        this.deps.lock,
      );
    });
  }

  /**
   * Imports an observed skill and records its directory as managed, both in
   * one transaction. The files stay where they are and are not changed, apart
   * from the marker when `writeMarker` asks for it.
   *
   * The record in the database alone makes the directory managed. A marker that
   * could not be written afterwards is therefore only reported as a warning.
   */
  adoptInPlace(req: CatalogAdoptRequest): Promise<CatalogAdoptResult> {
    return withServiceErrors(async () => {
      assertConfirmed(req.confirm);
      const { instance, snapshot } = await this.findDirectoryInstance(req.instanceId);
      return withCatalogLock(
        this.deps.context,
        async () => {
          const source = await this.verifySource(instance);
          const classification = await this.classify(instance, snapshot, source, false);
          if (isProtectedOwnership(classification.ownership)) {
            throw new CatalogServiceError(
              "protected-source",
              `${source.lexicalPath} is managed by someone else (${classification.ownership}) ` +
                "and cannot be adopted; import a copy instead",
            );
          }
          this.requirePermission(source, "read-content");
          this.requirePermission(source, "install-managed");
          return this.openWritable((catalog) =>
            this.adopt(catalog, instance, snapshot, source, req, classification),
          );
        },
        this.deps.lock,
      );
    });
  }

  /** Compares managed installations with the disk and records what was found. */
  verifyInstallations(
    opts: { installationIds?: readonly string[] } = {},
  ): Promise<CatalogVerifyResult> {
    const { installationIds } = opts;
    return this.withExistingCatalog(
      () => {
        const [unknown] = installationIds ?? [];
        if (unknown !== undefined) {
          throw installationNotFound(unknown);
        }
        return { checkedAt: new Date().toISOString(), results: [] };
      },
      async ({ store, objectStore }) => {
        const { os } = this.deps.context;
        const { policy, homeRealPath, boundaries } = await this.loadAuthority();
        return verifyInstallations(store, {
          os,
          objectStore,
          boundaryRealDirs: boundaries.real,
          canRead: (realPath) =>
            hasPermission(policy, realPath, "read-content", os, { homeRealPath }),
          ...(installationIds === undefined ? {} : { installationIds }),
        });
      },
    );
  }

  /**
   * Stops managing a directory, whatever state it is in. Only the record goes:
   * nothing on disk is looked at, changed or removed, and an auxiliary marker
   * that stays behind proves nothing without the record.
   *
   * Refused as `operation-pending` while an unfinished operation involves the
   * directory: recovering or undoing it relies on the record.
   */
  async forgetInstallation({
    installationId,
    confirm,
  }: CatalogForgetRequest): Promise<CatalogForgetInstallationResult> {
    assertConfirmed(confirm);
    return this.withSettledInstallation(installationId, async ({ store }, installation) =>
      store.transaction(() => {
        const { skillId, lexicalPath, driftState, installedRevisionId } = installation;
        const forgottenAt = new Date().toISOString();
        store.deleteInstallation(installationId);
        store.recordEvent({
          eventType: "installation_forgotten",
          skillId,
          revisionId: installedRevisionId,
          detail: {
            installationId,
            lexicalPath,
            previousDriftState: driftState,
            previousRevisionId: installedRevisionId,
          },
          now: forgottenAt,
        });
        return { installationId, skillId, lexicalPath, forgottenAt };
      }),
    );
  }

  /**
   * Makes what is in a managed directory right now the revision that is
   * installed there, for keeping an edit instead of undoing it. The directory
   * stays as it is, apart from its marker if it is meant to have one.
   *
   * The new revision descends from the installed one, even when the head of the
   * skill has moved on, which it then keeps. Environments such as `.venv` are no
   * content: they are left out, and a warning names them.
   *
   * Refused as `operation-pending` like `forgetInstallation`: what is there may be
   * the work of an operation that is not finished, and not an edit of the user.
   */
  async acceptCurrentContent(req: CatalogAcceptRequest): Promise<CatalogAcceptCurrentResult> {
    assertConfirmed(req.confirm);
    return this.withSettledInstallation(req.installationId, (catalog, installation) =>
      this.accept(catalog, installation, req),
    );
  }

  /** Revisions and installations of a retired skill stay as they are. */
  async retireSkill(req: { skillId: string; confirm: boolean }): Promise<CatalogSkillDto> {
    assertConfirmed(req.confirm);
    return this.withExistingCatalog(
      () => {
        throw new CatalogServiceError("skill-not-found", `no such skill: ${req.skillId}`);
      },
      async ({ store }) => store.retireSkill(req.skillId, new Date().toISOString()),
    );
  }

  /**
   * Verifies the database and everything it refers to without repairing
   * anything. Works on a suspended catalog too, which is when it is needed
   * most; only a healthy one records that the check took place.
   */
  runFsck(): Promise<CatalogFsckReportDto> {
    return withServiceErrors(() =>
      withCatalogLock(
        this.deps.context,
        async () => {
          const { report, health } = await this.open(
            { readonly: true },
            async ({ db, objectStore }) => {
              const health = db.getHealth();
              return health.initialized || health.suspended
                ? { report: await runCatalogFsck(db, objectStore), health }
                : { report: await this.fsckWithoutDatabase(), health };
            },
          );
          if (health.initialized && !health.suspended) {
            await this.open({ readonly: false }, async ({ db, store }) => {
              // A damaged file is suspended by now and must not be written to.
              if (!db.suspended) {
                recordFsck(store, report);
              }
            });
          }
          return report;
        },
        this.deps.lock,
      ),
    );
  }

  /**
   * Runs `fn` with the catalog open for writing, creating it if necessary,
   * while holding `catalog.lock`. Refused as `catalog-suspended` when nothing
   * could be written anyway. Errors thrown by `fn` reach the caller unchanged.
   *
   * An operation MUST already hold `operations.lock` when it calls this.
   */
  async withLockedCatalog<T>(fn: (ctx: LockedCatalog) => Promise<T>): Promise<T> {
    // Only failures around `fn` are translated, never what it throws itself.
    let failure: { error: unknown } | null = null;
    try {
      return await withCatalogLock(
        this.deps.context,
        () =>
          this.openWritable(async (catalog) => {
            try {
              return await fn(catalog);
            } catch (error) {
              failure = { error };
              throw error;
            }
          }),
        this.deps.lock,
      );
    } catch (error) {
      throw failure === null ? toServiceError(error) : error;
    }
  }

  // --- opening ---

  private async open<T>(
    { readonly }: { readonly: boolean },
    fn: (ctx: LockedCatalog) => Promise<T>,
  ): Promise<T> {
    const { catalogDbFile, catalogBackupsDir, catalogObjectsDir, catalogManifestsDir, os } =
      this.deps.context;
    const db = await openCatalogDatabase({
      dbFile: catalogDbFile,
      backupsDir: catalogBackupsDir,
      objectsDir: catalogObjectsDir,
      manifestsDir: catalogManifestsDir,
      readonly,
    });
    try {
      return await fn({ db, store: new CatalogStore(db, os), objectStore: this.objectStore });
    } finally {
      db.close();
    }
  }

  /** Only under `catalog.lock`: opening may create or upgrade the database. */
  private openWritable<T>(fn: (ctx: LockedCatalog) => Promise<T>): Promise<T> {
    return this.open({ readonly: false }, async (catalog) => {
      catalog.db.assertWritable();
      return fn(catalog);
    });
  }

  private read<T>(fn: (ctx: LockedCatalog & { health: CatalogHealthDto }) => Promise<T>) {
    return withServiceErrors(() =>
      this.open({ readonly: true }, async (catalog) => {
        const { db } = catalog;
        try {
          return await fn({ ...catalog, health: db.getHealth() });
        } catch (error) {
          // Whatever a query on a suspended catalog trips over, this is why.
          throw error instanceof CatalogDbError && db.suspendReason !== null
            ? new CatalogSuspendedError(db.suspendReason)
            : error;
        }
      }),
    );
  }

  /** A locked change that has no reason to create a catalog. */
  private withExistingCatalog<T>(
    uninitialized: () => T,
    fn: (ctx: LockedCatalog) => Promise<T>,
  ): Promise<T> {
    return withServiceErrors(() =>
      withCatalogLock(
        this.deps.context,
        async () => {
          const { initialized, suspended } = await this.open({ readonly: true }, async ({ db }) =>
            db.getHealth(),
          );
          return initialized || suspended ? this.openWritable(fn) : uninitialized();
        },
        this.deps.lock,
      ),
    );
  }

  /**
   * Changes the record of one installation while no operation is running and none
   * that involves it is unfinished. Holds `operations.lock` around `catalog.lock`,
   * so that none can start in between either.
   */
  private withSettledInstallation<T>(
    installationId: string,
    fn: (catalog: LockedCatalog, installation: ManagedInstallationDto) => Promise<T>,
  ): Promise<T> {
    return withServiceErrors(() =>
      this.journal.withOperationLock(async () => {
        const unfinished = (await this.journal.list({ strict: true })).filter(isUnfinished);
        return this.withExistingCatalog(
          () => {
            throw installationNotFound(installationId);
          },
          (catalog) => {
            const installation = requireInstallation(catalog.store, installationId);
            const pending = unfinished.find((record) =>
              involvesInstallation(record, installation, this.deps.context.os),
            );
            if (pending !== undefined) {
              throw new CatalogServiceError(
                "operation-pending",
                `operation ${pending.operationId} (${pending.kind}) on ${installation.lexicalPath} ` +
                  `is unfinished (${pending.state}); recover it or roll it back first`,
              );
            }
            return fn(catalog, installation);
          },
        );
      }, this.deps.lock),
    );
  }

  /** Before the first import: a database that is gone although content is left suspends. */
  private async fsckWithoutDatabase(): Promise<CatalogFsckReportDto> {
    const empty = await openCatalogDatabase({
      dbFile: ":memory:",
      backupsDir: this.deps.context.catalogBackupsDir,
    });
    try {
      return await runCatalogFsck(empty, this.objectStore);
    } finally {
      empty.close();
    }
  }

  // --- authorizing ---

  private async findDirectoryInstance(
    instanceId: string,
  ): Promise<{ instance: SkillInstanceDto; snapshot: ScanSnapshot }> {
    const snapshot = await this.deps.getSnapshot();
    const instance = snapshot?.instances.find((entry) => entry.id === instanceId);
    if (snapshot === null || instance === undefined) {
      throw new CatalogServiceError(
        "instance-not-found",
        snapshot === null
          ? "no scan snapshot is available; run a scan first"
          : `unknown instance in the current snapshot: ${instanceId}`,
      );
    }
    if (instance.linkType !== "directory") {
      throw new CatalogServiceError(
        "unsupported-instance",
        `${instance.lexicalPath} is a ${instance.linkType}; only a real directory can be imported`,
      );
    }
    return { instance, snapshot };
  }

  private async loadAuthority(): Promise<LiveAuthority> {
    const { context, permissions, projects, approvedRoots } = this.deps;
    await projects.refresh?.();
    await approvedRoots.refresh?.();
    const { policy, recoveredFromCorruption } = await permissions.load();
    const records = { projects: projects.list(), approvedRoots: approvedRoots.list() };
    return {
      policy,
      permissionsRecovered: recoveredFromCorruption,
      ...records,
      boundaries: await resolveLiveBoundaries({
        homeDir: context.homeDir,
        os: context.os,
        ...records,
      }),
      homeRealPath: await fs.realpath(context.homeDir).catch(() => null),
    };
  }

  /** Confirms on the live filesystem that the instance is still what was scanned. */
  private async verifySource(instance: SkillInstanceDto): Promise<LiveSource> {
    const { os } = this.deps.context;
    const { lexicalPath, resolvedPath } = instance;
    const authority = await this.loadAuthority();
    const changed = (detail: string) =>
      new CatalogServiceError("instance-changed", `${lexicalPath} ${detail}; scan again`);
    const live = await verifyPathWithinBoundaries(lexicalPath, authority.boundaries, os);
    if (!live.allowed) {
      throw live.reason === "not-found"
        ? changed("no longer exists")
        : new CatalogServiceError(
            "outside-boundary",
            `${lexicalPath} is not inside an approved directory`,
          );
    }
    const stats = await fs.lstat(lexicalPath).catch(() => null);
    if (!stats?.isDirectory()) {
      throw changed("is no longer a real directory");
    }
    const { realPath } = live;
    if (
      resolvedPath === null ||
      normalizePathForId(resolvedPath, os) !== normalizePathForId(realPath, os)
    ) {
      throw changed("leads to another place than when it was scanned");
    }
    return { lexicalPath, realPath, authority };
  }

  /** Confirms on the live filesystem that an installation is where its record says. */
  private async verifyInstalledDirectory({
    lexicalPath,
    realPath: recordedPath,
  }: ManagedInstallationDto): Promise<LiveSource> {
    const { os } = this.deps.context;
    const authority = await this.loadAuthority();
    const live = await verifyPathWithinBoundaries(lexicalPath, authority.boundaries, os);
    if (!live.allowed) {
      throw live.reason === "not-found"
        ? new CatalogServiceError("source-not-found", `${lexicalPath} no longer exists`)
        : new CatalogServiceError(
            "outside-boundary",
            `${lexicalPath} is not inside an approved directory`,
          );
    }
    // Resolved first: with a trailing separator lstat would follow a link.
    const stats = await fs.lstat(path.resolve(lexicalPath)).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new CatalogServiceError(
        "source-not-directory",
        `${lexicalPath} is no longer a real directory`,
      );
    }
    const { realPath } = live;
    if (normalizePathForId(realPath, os) !== normalizePathForId(recordedPath, os)) {
      throw new CatalogServiceError(
        "instance-changed",
        `${lexicalPath} leads to another place than when it was recorded`,
      );
    }
    return { lexicalPath, realPath, authority };
  }

  private requirePermission(source: LiveSource, permission: OperationPermission): void {
    const { policy, homeRealPath, permissionsRecovered } = source.authority;
    if (
      !hasPermission(policy, source.realPath, permission, this.deps.context.os, { homeRealPath })
    ) {
      throw new CatalogServiceError(
        "permission-denied",
        `no grant on ${source.lexicalPath} allows ${permission}` +
          (permissionsRecovered
            ? "; permissions.json was corrupted and reset, so grants have to be recreated"
            : ""),
      );
    }
  }

  /** Who manages the source, from live evidence and every route it was seen through. */
  private async classify(
    instance: SkillInstanceDto,
    snapshot: ScanSnapshot,
    source: LiveSource,
    hubManagedVerified: boolean,
  ): Promise<OwnershipClassification> {
    const live = await this.classifyLive(source, {
      ...(instance.scope === "plugin" ? { scope: "plugin" as const } : {}),
      sourceKinds: snapshot.observations
        .filter((entry) => entry.instanceId === instance.id)
        .map((entry) => entry.sourceKind),
      hubManagedVerified,
    });
    // The scan may have known more, such as vendor paths. Believe it when it
    // protects a source, never when it would release one.
    return instance.ownership !== undefined &&
      isProtectedOwnership(instance.ownership) &&
      !isProtectedOwnership(live.ownership)
      ? { ...live, ownership: instance.ownership, writeAuthority: "protected", readOnly: true }
      : live;
  }

  /** The same from live evidence alone, for what no scan has to have seen. */
  private async classifyLive(
    { lexicalPath, realPath, authority }: LiveSource,
    known: Pick<OwnershipInput, "hubManagedVerified"> &
      Partial<Pick<OwnershipInput, "scope" | "sourceKinds">>,
  ): Promise<OwnershipClassification> {
    const { os } = this.deps.context;
    return classifyOwnership({
      ...findDeepestApprovedRoot(lexicalPath, { ...authority, os }),
      sourceKinds: [],
      ...known,
      lexicalPath,
      resolvedPath: realPath,
      linkType: "directory",
      issues: [],
      os,
      fsWritable: await isWritableDirectory(realPath, os),
      hasHubManagedMarker: await detectHubManagedMarker(realPath),
    });
  }

  // --- importing ---

  private async runImport(
    { db, store, objectStore }: LockedCatalog,
    { lexicalPath, authority }: LiveSource,
    req: Pick<CatalogImportRequest, "skillId" | "slug" | "displayName" | "note">,
    extra: Partial<ImportDirectoryOptions>,
  ): Promise<ImportDirectoryResult> {
    const { context, maxBytes, maxEntries } = this.deps;
    await cleanupStaleStagingDirs(context.catalogStagingDir);
    return importDirectoryToCatalog({
      sourceLexicalPath: lexicalPath,
      boundaryRealDirs: authority.boundaries.real,
      context,
      db,
      store,
      objectStore,
      os: context.os,
      ...(req.skillId === undefined ? {} : { skillId: req.skillId }),
      ...(req.slug === undefined ? {} : { slug: req.slug }),
      ...(req.displayName === undefined ? {} : { displayName: req.displayName }),
      ...(req.note === undefined ? {} : { note: req.note }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(maxEntries === undefined ? {} : { maxEntries }),
      ...extra,
    });
  }

  private async adopt(
    catalog: LockedCatalog,
    instance: SkillInstanceDto,
    snapshot: ScanSnapshot,
    source: LiveSource,
    req: CatalogAdoptRequest,
    classification: OwnershipClassification,
  ): Promise<CatalogAdoptResult> {
    const { store } = catalog;
    const { os } = this.deps.context;
    if (store.findInstallationByRealPath(source.realPath) !== null) {
      throw new CatalogServiceError(
        "installation-exists",
        `this directory is already managed: ${source.realPath}`,
      );
    }
    const markerNonce = req.writeMarker === true ? randomBytes(24).toString("hex") : null;
    const hadMarker = await detectHubManagedMarker(source.realPath);
    let installation: ManagedInstallationDto | null = null;

    const imported = await this.runImport(catalog, source, req, {
      sourceKind: classification.ownership,
      // Managing what was imported before is the normal case, not a duplicate.
      reuseExistingRevision: true,
      beforeCommit: async ({ sourceReal, treeDigest }) => {
        // The copy is verified; this makes sure that the original, which is what
        // will be managed, has that very content as well.
        const original = await verifyDirectoryMatchesManifest(
          sourceReal,
          { treeDigest },
          { os, exclusions: CATALOG_DIGEST_EXCLUSIONS },
        );
        if (!original.matches) {
          throw new CatalogAdoptError(
            "changed-during-import",
            `${source.lexicalPath} changed while it was being adopted`,
          );
        }
      },
      withinTransaction: ({ skill, revision }) => {
        const now = new Date().toISOString();
        installation = store.createInstallation({
          installationId: randomUUID(),
          skillId: skill.skillId,
          installedRevisionId: revision.revisionId,
          installedTreeDigest: revision.treeDigest,
          lexicalPath: source.lexicalPath,
          realPath: source.realPath,
          rootId: instance.sourceRootId,
          platformId: platformOf(instance, snapshot, req.platformId),
          scope: instance.scope === "plugin" ? "custom" : instance.scope,
          deployMode: "adopted-in-place",
          markerNonce,
          driftState: "current",
          lastVerifiedAt: now,
          createdAt: now,
          updatedAt: now,
        });
        store.recordEvent({
          eventType: "installation_managed",
          skillId: skill.skillId,
          revisionId: revision.revisionId,
          detail: {
            installationId: installation.installationId,
            deployMode: installation.deployMode,
            treeDigest: revision.treeDigest,
          },
          now,
        });
      },
    });
    // Assigned in a callback, which control flow analysis does not see.
    const managed = installation as ManagedInstallationDto | null;
    if (managed === null) {
      throw new Error("the import committed without recording an installation");
    }

    const warnings = [...imported.warnings, ...(await writeMarker(managed))];
    if (markerNonce === null && hadMarker) {
      warnings.push(
        "The directory holds a Hub marker that this catalog did not write; it was ignored.",
      );
    }
    return { ...imported, warnings, installation: managed };
  }

  private async accept(
    catalog: LockedCatalog,
    recorded: ManagedInstallationDto,
    { note }: Pick<CatalogAcceptRequest, "note">,
  ): Promise<CatalogAcceptCurrentResult> {
    const { store, objectStore } = catalog;
    const { os } = this.deps.context;
    const { installationId, skillId, installedRevisionId, installedTreeDigest, markerNonce } =
      recorded;
    requireActiveSkill(store, skillId);

    const source = await this.verifyInstalledDirectory(recorded);
    const { ownership } = await this.classifyLive(source, { hubManagedVerified: true });
    if (isProtectedOwnership(ownership)) {
      throw new CatalogServiceError(
        "protected-source",
        `${source.lexicalPath} is managed by someone else (${ownership})`,
      );
    }
    this.requirePermission(source, "read-content");
    this.requirePermission(source, "update-managed");

    const compare = (expected: ExpectedContent) =>
      verifyDirectoryMatchesManifest(source.realPath, expected, {
        os,
        exclusions: CATALOG_VERIFICATION_DIGEST_EXCLUSIONS,
        boundaryRealDirs: source.authority.boundaries.real,
      });
    // The import compares digests, which on Windows differ without any edit when
    // the revision has executable files.
    const installed = await loadExpectedContent(installedTreeDigest, os, objectStore);
    const { matches, live } = await compare(installed);
    if (matches) {
      throw new CatalogServiceError(
        "duplicate-revision",
        `${source.lexicalPath} already has the content of its installed revision`,
      );
    }
    if (!live.complete || live.digest === null) {
      // Not known to be an edit, even if the copy that follows could be read.
      throw incompleteContent(source.lexicalPath, live.incompleteReasons);
    }

    const recordedNote = stripControlChars(note ?? "", MAX_NOTE_CHARS);
    const imported = await this.runImport(
      catalog,
      source,
      { skillId, ...(note === undefined ? {} : { note }) },
      {
        sourceLexicalPath: source.realPath,
        editedFromRevisionId: installedRevisionId,
        skipRuntimeDirs: true,
        beforeCommit: async ({ sourceReal, treeDigest }) => {
          // What was copied must still be what is there, in the recorded place.
          const stored = await loadExpectedContent(treeDigest, os, objectStore);
          if (sourceReal !== source.realPath || !(await compare(stored)).matches) {
            throw new CatalogAdoptError(
              "changed-during-import",
              `${source.lexicalPath} changed while its content was being accepted`,
            );
          }
        },
        withinTransaction: ({ revision, reusedRevision }) => {
          const now = new Date().toISOString();
          store.updateInstallationRevision(installationId, {
            installedRevisionId: revision.revisionId,
            installedTreeDigest: revision.treeDigest,
            markerNonce,
            driftState: "current",
            // The marker names the previous content until it is written again below.
            ...(markerNonce === null ? {} : { lastMarkerStatus: null }),
            lastVerifiedAt: now,
            updatedAt: now,
          });
          store.recordEvent({
            eventType: "installation_accepted",
            skillId,
            revisionId: revision.revisionId,
            detail: {
              installationId,
              previousDriftState: recorded.driftState,
              previousRevisionId: installedRevisionId,
              previousTreeDigest: installedTreeDigest,
              treeDigest: revision.treeDigest,
              // Revisions are immutable, so one that is used again keeps its own note.
              ...(reusedRevision && recordedNote !== "" ? { note: recordedNote } : {}),
            },
            now,
          });
        },
      },
    );

    const accepted = requireInstallation(store, installationId);
    const markerWarnings = await writeMarker(accepted, () =>
      store.updateInstallationCheck(installationId, { ...accepted, lastMarkerStatus: "verified" }),
    );
    return {
      installation: requireInstallation(store, installationId),
      revision: imported.revision,
      source: imported.source,
      storedObjectCount: imported.storedObjectCount,
      reusedObjectCount: imported.reusedObjectCount,
      warnings: [
        ...imported.warnings,
        ...(imported.reusedRevision && recordedNote !== ""
          ? ["reused existing revision; note recorded in event only"]
          : []),
        ...markerWarnings,
      ],
    };
  }
}

/**
 * Writes the auxiliary marker of an installation that has one, and returns what
 * went wrong. The record is committed by then and alone decides that the
 * directory is managed, so nothing here is a reason to fail.
 */
async function writeMarker(
  installation: ManagedInstallationDto,
  onWritten?: () => void,
): Promise<string[]> {
  const { markerNonce } = installation;
  if (markerNonce === null) {
    return [];
  }
  try {
    // By real path: a link swapped in meanwhile must not receive the marker.
    await writeHubManagedMarker(installation.realPath, {
      schemaVersion: 1,
      skillId: installation.skillId,
      installationId: installation.installationId,
      markerNonce,
      installedTreeDigest: installation.installedTreeDigest,
      createdAt: installation.updatedAt,
    });
    onWritten?.();
    return [];
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return [
      `The directory is managed, but its marker file could not be written (${code ?? message}).`,
    ];
  }
}

function installationNotFound(installationId: string): CatalogServiceError {
  return new CatalogServiceError(
    "installation-not-found",
    `no such managed installation: ${installationId}`,
  );
}

function requireInstallation(store: CatalogStore, installationId: string): ManagedInstallationDto {
  const installation = store.getInstallation(installationId);
  if (installation === null) {
    throw installationNotFound(installationId);
  }
  return installation;
}

/**
 * Whether an operation can still change files or records. One that failed only
 * counts once its work had started, because recovery may then still commit it.
 */
function isUnfinished({ state, history }: JournalRecord): boolean {
  return state === "FAILED"
    ? history.some((entry) => entry.state === "JOURNAL_PREPARED")
    : state !== "COMMITTED" && state !== "ROLLED_BACK";
}

/** By its id, or because one of the places overlaps the directory. */
function involvesInstallation(
  { items }: JournalRecord,
  { installationId, lexicalPath, realPath }: ManagedInstallationDto,
  os: SupportedOs,
): boolean {
  return items.some(
    ({ catalogRef, destinationPath, target }) =>
      catalogRef?.installationId === installationId ||
      [target.lexicalPath, target.resolvedPath, destinationPath].some(
        (place) =>
          place !== null &&
          [lexicalPath, realPath].some(
            (dir) => isPathInside(dir, place, os) || isPathInside(place, dir, os),
          ),
      ),
  );
}

/** By the kind of an incomplete reason; everything else could not be read. */
const INCOMPLETE_CONTENT_CODES: Readonly<Record<string, CatalogAdoptErrorCode>> = {
  "internal-symlink": "internal-symlink",
  "special-file": "special-file",
  "outside-boundary": "outside-boundary",
  "max-depth-exceeded": "max-depth-exceeded",
  "changed-during-read": "changed-during-import",
};

function incompleteContent(lexicalPath: string, reasons: readonly string[]): CatalogServiceError {
  const [first = "unreadable"] = reasons;
  return new CatalogServiceError(
    INCOMPLETE_CONTENT_CODES[first.split(":", 1)[0] ?? ""] ?? "unreadable",
    `the content of ${lexicalPath} could not be read completely (${first})`,
  );
}

function assertConfirmed(confirm: unknown): void {
  if (confirm !== true) {
    throw new CatalogServiceError("confirm-required", "this change needs an explicit confirmation");
  }
}

function assertNotSuspended({ suspended, suspendReason }: CatalogHealthDto): void {
  if (suspended) {
    throw new CatalogSuspendedError(suspendReason ?? "unknown reason");
  }
}

function platformOf(
  instance: SkillInstanceDto,
  snapshot: ScanSnapshot,
  requested: string | undefined,
): string | null {
  if (requested !== undefined) {
    return stripControlChars(requested) || null;
  }
  const observing = new Set(
    snapshot.observations
      .filter((entry) => entry.instanceId === instance.id)
      .map((entry) => entry.platformId),
  );
  const [only] = observing;
  return observing.size === 1 && only !== undefined ? only : null;
}

function recordFsck(store: CatalogStore, report: CatalogFsckReportDto): void {
  store.recordEvent({
    eventType: "fsck_completed",
    detail: {
      ok: report.ok,
      errorCount: report.issues.filter((issue) => issue.severity === "error").length,
      warningCount: report.issues.filter((issue) => issue.severity === "warning").length,
      checkedRevisions: report.checkedRevisions,
      checkedManifests: report.checkedManifests,
      checkedObjects: report.checkedObjects,
    },
    now: report.checkedAt,
  });
}

/** The writability rules of the scanner, applied live; null when unknown. */
async function isWritableDirectory(realPath: string, os: SupportedOs): Promise<boolean | null> {
  try {
    if (os === "win32") {
      return ((await fs.stat(realPath)).mode & 0o222) !== 0;
    }
    await fs.access(realPath, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "EACCES" || code === "EPERM" || code === "EROFS" ? false : null;
  }
}
