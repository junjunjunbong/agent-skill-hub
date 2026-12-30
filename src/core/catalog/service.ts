import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import type {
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
import type { OperationPermission } from "../../shared/contracts/operations.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { computeTreeDigest } from "../identity/tree-digest.js";
import { normalizePathForId } from "../paths.js";
import {
  classifyOwnership,
  detectHubManagedMarker,
  findDeepestApprovedRoot,
  isProtectedOwnership,
  type OwnershipClassification,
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
  stripControlChars,
  type CatalogAdoptErrorCode,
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
import { CATALOG_DIGEST_EXCLUSIONS, verifyInstallations } from "./drift.js";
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
  /** The location no longer is what the snapshot recorded; scan again. */
  | "instance-changed"
  | "permission-denied"
  | "protected-source"
  /** The database refuses every mutation until its problem is resolved. */
  | "catalog-suspended"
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
 * Reads take no lock. Only an authorized import or adoption, and
 * `withLockedCatalog`, create a catalog that does not exist yet.
 */
export class CatalogService {
  private readonly objectStore: ObjectStore;

  constructor(private readonly deps: CatalogServiceDeps) {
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
          throw new CatalogServiceError(
            "installation-not-found",
            `no such managed installation: ${unknown}`,
          );
        }
        return { checkedAt: new Date().toISOString(), results: [] };
      },
      async ({ store }) => {
        const { os } = this.deps.context;
        const { policy, homeRealPath, boundaries } = await this.loadAuthority();
        return verifyInstallations(store, {
          os,
          boundaryRealDirs: boundaries.real,
          canRead: (realPath) =>
            hasPermission(policy, realPath, "read-content", os, { homeRealPath }),
          ...(installationIds === undefined ? {} : { installationIds }),
        });
      },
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
    { lexicalPath, realPath, authority }: LiveSource,
    hubManagedVerified: boolean,
  ): Promise<OwnershipClassification> {
    const { os } = this.deps.context;
    const live = classifyOwnership({
      ...findDeepestApprovedRoot(lexicalPath, { ...authority, os }),
      ...(instance.scope === "plugin" ? { scope: "plugin" as const } : {}),
      lexicalPath,
      resolvedPath: realPath,
      linkType: "directory",
      sourceKinds: snapshot.observations
        .filter((entry) => entry.instanceId === instance.id)
        .map((entry) => entry.sourceKind),
      issues: [],
      os,
      fsWritable: await isWritableDirectory(realPath, os),
      hasHubManagedMarker: await detectHubManagedMarker(realPath),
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

  // --- importing ---

  private async runImport(
    { db, store, objectStore }: LockedCatalog,
    { lexicalPath, authority }: LiveSource,
    req: Omit<CatalogImportRequest, "confirm">,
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
        const live = await computeTreeDigest(sourceReal, { ...CATALOG_DIGEST_EXCLUSIONS, os });
        if (live.digest !== treeDigest) {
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

    const warnings = [...imported.warnings];
    if (markerNonce !== null) {
      try {
        // By real path: a link swapped in meanwhile must not receive the marker.
        await writeHubManagedMarker(managed.realPath, {
          schemaVersion: 1,
          skillId: managed.skillId,
          installationId: managed.installationId,
          markerNonce,
          installedTreeDigest: managed.installedTreeDigest,
          createdAt: managed.createdAt,
        });
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        warnings.push(
          `The directory is managed, but its marker file could not be written (${code ?? message}).`,
        );
      }
    } else if (hadMarker) {
      warnings.push(
        "The directory holds a Hub marker that this catalog did not write; it was ignored.",
      );
    }
    return { ...imported, warnings, installation: managed };
  }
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
