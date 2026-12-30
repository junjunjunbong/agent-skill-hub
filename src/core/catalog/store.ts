import type {
  CatalogEventDto,
  CatalogEventType,
  CatalogLifecycleState,
  CatalogRevisionDto,
  CatalogSkillDto,
  CatalogSkillSummaryDto,
  CatalogSourceDto,
  CatalogSourceKind,
  CatalogTrustState,
  InstallationDriftState,
  InstallationMarkerStatus,
  ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { normalizePathForId } from "../paths.js";
import { CatalogDbError, type CatalogDb } from "./db.js";
import { isValidDigest } from "./object-store.js";

export type CatalogStoreErrorCode =
  | "skill-not-found"
  | "skill-retired"
  | "revision-not-found"
  | "revision-skill-mismatch"
  | "duplicate-revision"
  | "installation-not-found"
  | "installation-exists"
  | "invalid-object-ref"
  | "event-detail-too-large"
  | "corrupt-row";

export class CatalogStoreError extends Error {
  constructor(
    readonly code: CatalogStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CatalogStoreError";
  }
}

export const INSTALLATION_DRIFT_STATES: readonly InstallationDriftState[] = [
  "current",
  "drifted",
  "missing",
  "unverified",
  "replaced",
];

/** An event names what happened; anything this long would be content. */
export const MAX_EVENT_DETAIL_CHARS = 8 * 1024;
const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 1_000;

type ColumnMap<T> = { readonly [K in keyof T]-?: string };

const SKILL_COLUMNS: ColumnMap<CatalogSkillDto> = {
  skillId: "skill_id",
  slug: "slug",
  displayName: "display_name",
  lifecycleState: "lifecycle_state",
  headRevisionId: "head_revision_id",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const SOURCE_COLUMNS: ColumnMap<CatalogSourceDto> = {
  sourceId: "source_id",
  kind: "kind",
  upstreamRef: "upstream_ref",
  localOrigin: "local_origin",
  trustState: "trust_state",
  createdAt: "created_at",
};

const REVISION_COLUMNS: ColumnMap<CatalogRevisionDto> = {
  revisionId: "revision_id",
  skillId: "skill_id",
  parentRevisionIds: "parent_revision_ids",
  treeDigest: "tree_digest",
  manifestFormat: "manifest_format",
  skillMdHash: "skill_md_hash",
  fileCount: "file_count",
  totalBytes: "total_bytes",
  entryName: "entry_name",
  hasScripts: "has_scripts",
  hasHooks: "has_hooks",
  hasMcpConfig: "has_mcp_config",
  sourceId: "source_id",
  note: "note",
  createdAt: "created_at",
};

const INSTALLATION_COLUMNS: ColumnMap<ManagedInstallationDto> = {
  installationId: "installation_id",
  skillId: "skill_id",
  installedRevisionId: "installed_revision_id",
  installedTreeDigest: "installed_tree_digest",
  lexicalPath: "lexical_path",
  realPath: "real_path",
  rootId: "root_id",
  platformId: "platform_id",
  scope: "scope",
  deployMode: "deploy_mode",
  markerNonce: "marker_nonce",
  lastMarkerStatus: "last_marker_status",
  driftState: "drift_state",
  lastVerifiedAt: "last_verified_at",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

/** `t.skill_id AS "skillId", ...`, so that rows come back keyed like the DTO. */
function select(columns: Record<string, string>, table: string, prefix = ""): string {
  return Object.entries(columns)
    .map(([key, column]) => `${table}.${column} AS "${prefix}${key}"`)
    .join(", ");
}

/** `node:sqlite` returns rows without a prototype; callers get ordinary objects. */
const plain = <T extends object>(row: T): T => ({ ...row });

const plainOrNull = <T extends object>(row: T | undefined): T | null =>
  row === undefined ? null : plain(row);

/** How SQLite returns a revision: flags as 0 or 1, the parents as JSON text. */
type RevisionRow = Omit<
  CatalogRevisionDto,
  "parentRevisionIds" | "hasScripts" | "hasHooks" | "hasMcpConfig"
> & {
  parentRevisionIds: string;
  hasScripts: number;
  hasHooks: number;
  hasMcpConfig: number;
};

type EventRow = Omit<CatalogEventDto, "detail"> & { detailJson: string };

function parseJsonColumn<T>(text: string, isValid: (value: unknown) => value is T): T {
  try {
    const value: unknown = JSON.parse(text);
    if (isValid(value)) {
      return value;
    }
  } catch {
    // Reported below like any other unexpected content.
  }
  throw new CatalogStoreError("corrupt-row", "a catalog row holds malformed JSON");
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function toRevision(row: RevisionRow): CatalogRevisionDto {
  return {
    ...row,
    parentRevisionIds: parseJsonColumn(row.parentRevisionIds, isStringArray),
    hasScripts: row.hasScripts === 1,
    hasHooks: row.hasHooks === 1,
    hasMcpConfig: row.hasMcpConfig === 1,
  };
}

/** Whether a statement failed on the uniqueness of exactly this column. */
function violatesUnique(error: unknown, column: string): boolean {
  return (
    error instanceof CatalogDbError &&
    error.code === "constraint" &&
    error.message.includes("UNIQUE constraint failed") &&
    error.message.includes(column)
  );
}

export interface CreateSkillInput {
  skillId: string;
  slug: string;
  displayName: string;
  now: string;
}

export interface CreateSourceInput {
  sourceId: string;
  kind: CatalogSourceKind;
  upstreamRef: string | null;
  /** Local-only; never leaves this machine. */
  localOrigin: string | null;
  trustState: CatalogTrustState;
  now: string;
}

export interface InstallationRevisionUpdate {
  installedRevisionId: string;
  installedTreeDigest: string;
  markerNonce: string | null;
  driftState: InstallationDriftState;
  /** Null when a marker has yet to be checked; left as it is when omitted. */
  lastMarkerStatus?: InstallationMarkerStatus | null;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

/** What one check of an installation found. */
export interface InstallationCheckUpdate {
  driftState: InstallationDriftState;
  lastMarkerStatus: InstallationMarkerStatus | null;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

export interface RecordEventInput {
  eventType: CatalogEventType;
  skillId?: string | null;
  revisionId?: string | null;
  /** Ids, paths, counts, states and digests only: NEVER file contents, tokens or prompts. */
  detail?: Record<string, unknown>;
  now: string;
}

/**
 * Everything the catalog reads from and writes to its tables. All methods are
 * synchronous, so they can be combined inside one transaction; timestamps are
 * ISO strings supplied by the caller, so that one change carries one time.
 *
 * Skills are retired and revisions superseded, but neither is ever deleted.
 */
export class CatalogStore {
  /** `os` decides how paths are compared; defaults to the running platform. */
  constructor(
    private readonly db: CatalogDb & { suspended?: boolean; suspendReason?: string | null },
    private readonly os: SupportedOs = toSupportedOs(process.platform),
  ) {}

  /**
   * Runs `fn` atomically: in the transaction that is already open on this
   * connection, or else in one of its own. `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T {
    let started = false;
    try {
      return this.db.transaction(() => {
        started = true;
        return fn();
      });
    } catch (error) {
      if (!started && error instanceof CatalogDbError && error.code === "nested-transaction") {
        return fn();
      }
      throw error;
    }
  }

  // --- catalog_meta ---

  getMeta(key: string): string | null {
    return (
      this.db.get<{ value: string }>("SELECT value FROM catalog_meta WHERE key = ?", key)?.value ??
      null
    );
  }

  setMeta(key: string, value: string): void {
    this.db.run(
      `INSERT INTO catalog_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  getDeviceId(): string | null {
    return this.getMeta("device_id");
  }

  /** True for a recorded suspension and for one that only this handle knows of. */
  isSuspended(): boolean {
    return this.db.suspended === true || this.getMeta("suspended") === "true";
  }

  getSuspendReason(): string | null {
    if (!this.isSuspended()) {
      return null;
    }
    return this.db.suspendReason ?? (this.getMeta("suspend_reason") || null);
  }

  // --- skills ---

  /** A new skill is active and has no revision yet. */
  createSkill({ skillId, slug, displayName, now }: CreateSkillInput): CatalogSkillDto {
    const skill: CatalogSkillDto = {
      skillId,
      slug,
      displayName,
      lifecycleState: "active",
      headRevisionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.insert("skills", SKILL_COLUMNS, skill);
    return skill;
  }

  getSkill(skillId: string): CatalogSkillDto | null {
    return plainOrNull(
      this.db.get<CatalogSkillDto>(
        `SELECT ${select(SKILL_COLUMNS, "s")} FROM skills s WHERE s.skill_id = ?`,
        skillId,
      ),
    );
  }

  listSkills(opts: { includeRetired?: boolean } = {}): CatalogSkillDto[] {
    const states: CatalogLifecycleState[] =
      opts.includeRetired === true ? ["active", "retired"] : ["active"];
    return this.db
      .all<CatalogSkillDto>(
        `SELECT ${select(SKILL_COLUMNS, "s")} FROM skills s
       WHERE s.lifecycle_state IN (${states.map(() => "?").join(", ")})
       ORDER BY s.slug, s.skill_id`,
        ...states,
      )
      .map(plain);
  }

  /**
   * Every skill, retired ones included, with its head revision and counts. A
   * single statement, so the numbers agree even while another process writes.
   */
  listSkillSummaries(): CatalogSkillSummaryDto[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT ${select(SKILL_COLUMNS, "s")}, ${select(REVISION_COLUMNS, "r", "head.")},
              (SELECT COUNT(*) FROM skill_revisions c WHERE c.skill_id = s.skill_id)
                AS "revisionCount",
              ${INSTALLATION_DRIFT_STATES.map(
                (state) =>
                  `(SELECT COUNT(*) FROM managed_installations i
                    WHERE i.skill_id = s.skill_id AND i.drift_state = '${state}')
                   AS "drift.${state}"`,
              ).join(", ")}
       FROM skills s
       LEFT JOIN skill_revisions r
         ON r.revision_id = s.head_revision_id AND r.skill_id = s.skill_id
       ORDER BY s.slug, s.skill_id`,
    );
    const pick = (row: Record<string, unknown>, columns: object, prefix = "") =>
      Object.fromEntries(Object.keys(columns).map((key) => [key, row[`${prefix}${key}`]]));
    return rows.map((row) => {
      const driftCounts = Object.fromEntries(
        INSTALLATION_DRIFT_STATES.map((state) => [state, Number(row[`drift.${state}`])]),
      ) as Record<InstallationDriftState, number>;
      return {
        ...(pick(row, SKILL_COLUMNS) as unknown as CatalogSkillDto),
        headRevision:
          row["head.revisionId"] === null
            ? null
            : toRevision(pick(row, REVISION_COLUMNS, "head.") as unknown as RevisionRow),
        revisionCount: Number(row["revisionCount"]),
        installationCount: Object.values(driftCounts).reduce((sum, count) => sum + count, 0),
        driftCounts,
      };
    });
  }

  /**
   * Moves the head. The schema cannot express that a head belongs to its own
   * skill, so that is checked here, in the same transaction as the update.
   */
  setHeadRevision(skillId: string, revisionId: string, now: string): void {
    this.transaction(() => {
      this.requireRevisionOf(skillId, revisionId);
      this.db.run(
        "UPDATE skills SET head_revision_id = ?, updated_at = ? WHERE skill_id = ?",
        revisionId,
        now,
        skillId,
      );
    });
  }

  /**
   * Takes a skill out of use. Its revisions, sources and installations all
   * stay. Retiring it again changes nothing and records no second event.
   */
  retireSkill(skillId: string, now: string): CatalogSkillDto {
    return this.transaction(() => {
      const skill = this.requireSkill(skillId);
      if (skill.lifecycleState === "retired") {
        return skill;
      }
      this.db.run(
        "UPDATE skills SET lifecycle_state = 'retired', updated_at = ? WHERE skill_id = ?",
        now,
        skillId,
      );
      this.recordEvent({
        eventType: "skill_retired",
        skillId,
        revisionId: skill.headRevisionId,
        detail: { slug: skill.slug },
        now,
      });
      return this.requireSkill(skillId);
    });
  }

  // --- sources ---

  createSource({ now, ...input }: CreateSourceInput): CatalogSourceDto {
    const source: CatalogSourceDto = { ...input, createdAt: now };
    this.insert("sources", SOURCE_COLUMNS, source);
    return source;
  }

  getSource(sourceId: string): CatalogSourceDto | null {
    return plainOrNull(
      this.db.get<CatalogSourceDto>(
        `SELECT ${select(SOURCE_COLUMNS, "o")} FROM sources o WHERE o.source_id = ?`,
        sourceId,
      ),
    );
  }

  /** Where the revisions of a skill came from, newest first. */
  listSourcesForSkill(skillId: string): CatalogSourceDto[] {
    return this.db
      .all<CatalogSourceDto>(
        `SELECT ${select(SOURCE_COLUMNS, "o")} FROM sources o
       WHERE o.source_id IN (SELECT r.source_id FROM skill_revisions r WHERE r.skill_id = ?)
       ORDER BY o.created_at DESC, o.rowid DESC`,
        skillId,
      )
      .map(plain);
  }

  // --- skill_revisions (insert-only) ---

  /**
   * Adds an immutable revision and returns it as stored, with its parents
   * sorted: the uniqueness of a revision compares them as text.
   */
  insertRevision(rev: CatalogRevisionDto): CatalogRevisionDto {
    const parentRevisionIds = [...new Set(rev.parentRevisionIds)].sort();
    try {
      this.insert("skill_revisions", REVISION_COLUMNS, {
        ...rev,
        parentRevisionIds: JSON.stringify(parentRevisionIds),
        hasScripts: Number(rev.hasScripts),
        hasHooks: Number(rev.hasHooks),
        hasMcpConfig: Number(rev.hasMcpConfig),
      });
    } catch (error) {
      if (violatesUnique(error, "skill_revisions.tree_digest")) {
        throw new CatalogStoreError(
          "duplicate-revision",
          `skill ${rev.skillId} already has a revision with this content and these parents`,
          { cause: error },
        );
      }
      throw error;
    }
    return { ...rev, parentRevisionIds };
  }

  getRevision(revisionId: string): CatalogRevisionDto | null {
    const row = this.db.get<RevisionRow>(
      `SELECT ${select(REVISION_COLUMNS, "r")} FROM skill_revisions r WHERE r.revision_id = ?`,
      revisionId,
    );
    return row === undefined ? null : toRevision(row);
  }

  /** Newest first. */
  listRevisionsForSkill(skillId: string): CatalogRevisionDto[] {
    return this.db
      .all<RevisionRow>(
        `SELECT ${select(REVISION_COLUMNS, "r")} FROM skill_revisions r
         WHERE r.skill_id = ? ORDER BY r.created_at DESC, r.rowid DESC`,
        skillId,
      )
      .map(toRevision);
  }

  // --- object_refs ---

  /** Registers stored blobs. A blob already known keeps its row untouched. */
  upsertObjectRefs(refs: readonly { blobDigest: string; sizeBytes: number }[], now: string): void {
    this.transaction(() => {
      for (const { blobDigest, sizeBytes } of refs) {
        // OR IGNORE would also skip a row that violates a CHECK, without a word.
        if (!isValidDigest(blobDigest) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
          throw new CatalogStoreError(
            "invalid-object-ref",
            `not a valid object reference: ${JSON.stringify({ blobDigest, sizeBytes })}`,
          );
        }
        this.db.run(
          "INSERT OR IGNORE INTO object_refs (blob_digest, size_bytes, created_at) VALUES (?, ?, ?)",
          blobDigest,
          sizeBytes,
          now,
        );
      }
    });
  }

  // --- managed_installations ---

  /** Records a managed copy; one real path can only be managed once. */
  createInstallation(input: ManagedInstallationDto): ManagedInstallationDto {
    const inst = { ...input, lastMarkerStatus: input.lastMarkerStatus ?? null };
    return this.transaction(() => {
      this.requireRevisionOf(inst.skillId, inst.installedRevisionId);
      const exists = (cause?: unknown) =>
        new CatalogStoreError(
          "installation-exists",
          `this directory is already managed: ${inst.realPath}`,
          { cause },
        );
      if (this.findInstallationByRealPath(inst.realPath) !== null) {
        throw exists();
      }
      try {
        this.insert("managed_installations", INSTALLATION_COLUMNS, inst);
      } catch (error) {
        throw violatesUnique(error, "managed_installations.real_path") ? exists(error) : error;
      }
      return inst;
    });
  }

  getInstallation(installationId: string): ManagedInstallationDto | null {
    return this.selectInstallations("WHERE i.installation_id = ?", installationId)[0] ?? null;
  }

  findInstallationByRealPath(realPath: string): ManagedInstallationDto | null {
    return this.findInstallationByPath("realPath", realPath);
  }

  /** The most recent one, should the same path have led to several places. */
  findInstallationByLexicalPath(lexicalPath: string): ManagedInstallationDto | null {
    return this.findInstallationByPath("lexicalPath", lexicalPath);
  }

  /** Newest first. */
  listInstallations(opts: { skillId?: string } = {}): ManagedInstallationDto[] {
    return opts.skillId === undefined
      ? this.selectInstallations("")
      : this.selectInstallations("WHERE i.skill_id = ?", opts.skillId);
  }

  updateInstallationDrift(
    installationId: string,
    driftState: InstallationDriftState,
    lastVerifiedAt: string | null,
    updatedAt: string,
  ): void {
    const { changes } = this.db.run(
      `UPDATE managed_installations SET drift_state = ?, last_verified_at = ?, updated_at = ?
       WHERE installation_id = ?`,
      driftState,
      lastVerifiedAt,
      updatedAt,
      installationId,
    );
    if (changes === 0) {
      throw installationNotFound(installationId);
    }
  }

  /** Like `updateInstallationDrift`, for a check that also looked at the marker. */
  updateInstallationCheck(installationId: string, update: InstallationCheckUpdate): void {
    this.transaction(() => {
      this.updateInstallationDrift(
        installationId,
        update.driftState,
        update.lastVerifiedAt,
        update.updatedAt,
      );
      this.setLastMarkerStatus(installationId, update.lastMarkerStatus);
    });
  }

  /** Points an installation at another revision of the same skill. */
  updateInstallationRevision(installationId: string, update: InstallationRevisionUpdate): void {
    this.transaction(() => {
      const installation = this.getInstallation(installationId);
      if (installation === null) {
        throw installationNotFound(installationId);
      }
      this.requireRevisionOf(installation.skillId, update.installedRevisionId);
      this.db.run(
        `UPDATE managed_installations
         SET installed_revision_id = ?, installed_tree_digest = ?, marker_nonce = ?,
             drift_state = ?, last_verified_at = ?, updated_at = ?
         WHERE installation_id = ?`,
        update.installedRevisionId,
        update.installedTreeDigest,
        update.markerNonce,
        update.driftState,
        update.lastVerifiedAt,
        update.updatedAt,
        installationId,
      );
      if (update.lastMarkerStatus !== undefined) {
        this.setLastMarkerStatus(installationId, update.lastMarkerStatus);
      }
    });
  }

  /** Forgets the record, not the files; returns whether there was one. */
  deleteInstallation(installationId: string): boolean {
    return (
      this.db.run("DELETE FROM managed_installations WHERE installation_id = ?", installationId)
        .changes > 0
    );
  }

  // --- catalog_events ---

  /**
   * Appends to the audit log. Call it in the transaction that makes the
   * change. `detail` must NEVER hold file contents, tokens or prompts; the size
   * limit is only a backstop against doing so by accident.
   */
  recordEvent(event: RecordEventInput): void {
    const detailJson = JSON.stringify(event.detail ?? {});
    if (detailJson.length > MAX_EVENT_DETAIL_CHARS) {
      throw new CatalogStoreError(
        "event-detail-too-large",
        `the detail of a ${event.eventType} event has ${detailJson.length} characters`,
      );
    }
    this.db.run(
      `INSERT INTO catalog_events (event_type, skill_id, revision_id, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      event.eventType,
      event.skillId ?? null,
      event.revisionId ?? null,
      detailJson,
      event.now,
    );
  }

  /** Newest first; at most 100 unless `limit` says otherwise, and never over 1000. */
  listEvents(opts: { limit?: number; skillId?: string } = {}): CatalogEventDto[] {
    const requested = Math.trunc(opts.limit ?? DEFAULT_EVENT_LIMIT) || 0;
    const limit = Math.min(Math.max(requested, 0), MAX_EVENT_LIMIT);
    const filter = opts.skillId === undefined ? [] : [opts.skillId];
    return this.db
      .all<EventRow>(
        `SELECT event_id AS eventId, event_type AS eventType, skill_id AS skillId,
                revision_id AS revisionId, detail_json AS detailJson, created_at AS createdAt
         FROM catalog_events ${filter.length === 0 ? "" : "WHERE skill_id = ?"}
         ORDER BY event_id DESC LIMIT ?`,
        ...filter,
        limit,
      )
      .map(({ detailJson, ...event }) => ({
        ...event,
        detail: parseJsonColumn(detailJson, isRecord),
      }));
  }

  // --- helpers ---

  private insert<K extends string>(
    table: string,
    columns: Readonly<Record<K, string>>,
    values: Readonly<Record<K, string | number | null>>,
  ): void {
    const keys = Object.keys(columns) as K[];
    this.db.run(
      `INSERT INTO ${table} (${keys.map((key) => columns[key]).join(", ")})
       VALUES (${keys.map(() => "?").join(", ")})`,
      ...keys.map((key) => values[key]),
    );
  }

  private requireSkill(skillId: string): CatalogSkillDto {
    const skill = this.getSkill(skillId);
    if (skill === null) {
      throw new CatalogStoreError("skill-not-found", `no such skill: ${skillId}`);
    }
    return skill;
  }

  private requireRevisionOf(skillId: string, revisionId: string): void {
    const owner = this.db.get<{ skillId: string }>(
      "SELECT skill_id AS skillId FROM skill_revisions WHERE revision_id = ?",
      revisionId,
    );
    if (owner === undefined) {
      throw new CatalogStoreError("revision-not-found", `no such revision: ${revisionId}`);
    }
    if (owner.skillId !== skillId) {
      throw new CatalogStoreError(
        "revision-skill-mismatch",
        `revision ${revisionId} does not belong to skill ${skillId}`,
      );
    }
  }

  private setLastMarkerStatus(
    installationId: string,
    status: InstallationMarkerStatus | null,
  ): void {
    this.db.run(
      "UPDATE managed_installations SET last_marker_status = ? WHERE installation_id = ?",
      status,
      installationId,
    );
  }

  /**
   * False on a catalog of schema version 1. Only a writable open upgrades it, so
   * until then, and for as long as it is suspended, reads have to do without.
   */
  private hasMarkerStatus(): boolean {
    return (
      this.db.get(
        "SELECT 1 FROM pragma_table_info('managed_installations') WHERE name = ?",
        INSTALLATION_COLUMNS.lastMarkerStatus,
      ) !== undefined
    );
  }

  private selectInstallations(where: string, ...params: string[]): ManagedInstallationDto[] {
    const { lastMarkerStatus, ...sinceV1 } = INSTALLATION_COLUMNS;
    const markerStatus = this.hasMarkerStatus() ? `i.${lastMarkerStatus}` : "NULL";
    return this.db
      .all<ManagedInstallationDto>(
        `SELECT ${select(sinceV1, "i")}, ${markerStatus} AS "lastMarkerStatus"
       FROM managed_installations i ${where}
       ORDER BY i.created_at DESC, i.rowid DESC`,
        ...params,
      )
      .map(plain);
  }

  private findInstallationByPath(
    key: "realPath" | "lexicalPath",
    value: string,
  ): ManagedInstallationDto | null {
    const [exact] = this.selectInstallations(`WHERE i.${INSTALLATION_COLUMNS[key]} = ?`, value);
    if (exact !== undefined) {
      return exact;
    }
    // Another spelling of the same path, such as other casing on Windows.
    const identity = normalizePathForId(value, this.os);
    return (
      this.listInstallations().find(
        (entry) => normalizePathForId(entry[key], this.os) === identity,
      ) ?? null
    );
  }
}

function installationNotFound(installationId: string): CatalogStoreError {
  return new CatalogStoreError(
    "installation-not-found",
    `no such managed installation: ${installationId}`,
  );
}
