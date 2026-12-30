import { randomUUID } from "node:crypto";
import type { CatalogEventType } from "../../shared/contracts/catalog.js";
import type { CatalogDb } from "./db.js";

/**
 * Tables describing the catalog itself. They may leave this machine in a
 * future remote sync, except for the columns in `CATALOG_LOCAL_ONLY_COLUMNS`,
 * so none of them may reference a local table.
 */
export const CATALOG_PORTABLE_TABLES = ["skills", "skill_revisions", "sources"] as const;

/** Tables that only make sense on this machine and must never be synced. */
export const CATALOG_LOCAL_TABLES = [
  "schema_migrations",
  "catalog_meta",
  "managed_installations",
  "object_refs",
  "catalog_events",
] as const;

/** Columns of portable tables that hold local state; strip them before any sync. */
export const CATALOG_LOCAL_ONLY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  sources: ["local_origin"],
};

export interface CatalogMigration {
  /** Contiguous, starting at 1. */
  version: number;
  description: string;
  /**
   * Runs inside the migration transaction. The runner records the version, so
   * `up` must neither do that nor begin or commit a transaction.
   */
  up(db: CatalogDb): void;
}

// STRICT makes SQLite enforce the declared types. Without it a text value
// passes `CHECK (total_bytes >= 0)`, and a TEXT primary key accepts NULL.
const SCHEMA_V1 = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE catalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- head_revision_id has no foreign key because skills and skill_revisions would
-- then reference each other; fsck verifies it instead.
CREATE TABLE skills (
  skill_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('active', 'retired')),
  head_revision_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_skills_slug ON skills (slug);

-- local_origin is local-only: strip it before any remote sync.
CREATE TABLE sources (
  source_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'hub-managed', 'local-unmanaged', 'external-repository', 'vendor-managed',
    'plugin-managed', 'system-builtin', 'unknown'
  )),
  upstream_ref TEXT,
  local_origin TEXT,
  trust_state TEXT NOT NULL CHECK (trust_state IN ('local-trusted', 'quarantined', 'reviewed')),
  created_at TEXT NOT NULL
) STRICT;

-- parent_revision_ids is a sorted JSON string array.
CREATE TABLE skill_revisions (
  revision_id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL REFERENCES skills (skill_id) ON DELETE RESTRICT,
  parent_revision_ids TEXT NOT NULL,
  tree_digest TEXT NOT NULL,
  manifest_format INTEGER NOT NULL CHECK (manifest_format = 1),
  skill_md_hash TEXT NOT NULL,
  file_count INTEGER NOT NULL CHECK (file_count >= 0),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  entry_name TEXT NOT NULL,
  has_scripts INTEGER NOT NULL CHECK (has_scripts IN (0, 1)),
  has_hooks INTEGER NOT NULL CHECK (has_hooks IN (0, 1)),
  has_mcp_config INTEGER NOT NULL CHECK (has_mcp_config IN (0, 1)),
  source_id TEXT REFERENCES sources (source_id),
  note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (skill_id, tree_digest, parent_revision_ids)
) STRICT;
CREATE INDEX idx_revisions_skill ON skill_revisions (skill_id, created_at DESC);
CREATE INDEX idx_revisions_digest ON skill_revisions (tree_digest);

-- INSERT OR REPLACE fires the delete trigger only with recursive_triggers on,
-- which every connection opened by db.ts enables.
CREATE TRIGGER skill_revisions_no_update BEFORE UPDATE ON skill_revisions
BEGIN
  SELECT RAISE(ABORT, 'skill_revisions is immutable');
END;
CREATE TRIGGER skill_revisions_no_delete BEFORE DELETE ON skill_revisions
BEGIN
  SELECT RAISE(ABORT, 'skill_revisions is immutable');
END;

CREATE TABLE managed_installations (
  installation_id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL REFERENCES skills (skill_id) ON DELETE RESTRICT,
  installed_revision_id TEXT NOT NULL
    REFERENCES skill_revisions (revision_id) ON DELETE RESTRICT,
  installed_tree_digest TEXT NOT NULL,
  lexical_path TEXT NOT NULL,
  real_path TEXT NOT NULL,
  root_id TEXT,
  platform_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'project', 'custom')),
  deploy_mode TEXT NOT NULL CHECK (deploy_mode IN ('copy', 'adopted-in-place')),
  marker_nonce TEXT,
  drift_state TEXT NOT NULL CHECK (drift_state IN (
    'current', 'drifted', 'missing', 'unverified', 'replaced'
  )),
  last_verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (real_path)
) STRICT;
CREATE INDEX idx_installations_skill ON managed_installations (skill_id);

CREATE TABLE object_refs (
  blob_digest TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE catalog_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  skill_id TEXT,
  revision_id TEXT,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`;

/** Appends one audit event; call it in the transaction that makes the change. */
export function insertCatalogEvent(
  db: CatalogDb,
  event: {
    eventType: CatalogEventType;
    skillId?: string | null;
    revisionId?: string | null;
    detail?: Record<string, unknown>;
  },
): void {
  db.run(
    `INSERT INTO catalog_events (event_type, skill_id, revision_id, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    event.eventType,
    event.skillId ?? null,
    event.revisionId ?? null,
    JSON.stringify(event.detail ?? {}),
    new Date().toISOString(),
  );
}

/** Ordered and append-only: a released migration must never be edited. */
export const CATALOG_MIGRATIONS: readonly CatalogMigration[] = [
  {
    version: 1,
    description: "initial managed catalog schema",
    up(db) {
      db.exec(SCHEMA_V1);
      const seed: Record<string, string> = {
        catalog_format_version: "1",
        device_id: randomUUID(),
        suspended: "false",
        suspend_reason: "",
      };
      for (const [key, value] of Object.entries(seed)) {
        db.run("INSERT INTO catalog_meta (key, value) VALUES (?, ?)", key, value);
      }
      insertCatalogEvent(db, { eventType: "catalog_initialized", detail: { schemaVersion: 1 } });
    },
  },
  {
    version: 2,
    description: "track last auxiliary marker status on managed installations",
    up(db) {
      db.exec(`
        ALTER TABLE managed_installations
          ADD COLUMN last_marker_status TEXT
          CHECK (last_marker_status IS NULL OR last_marker_status IN (
            'verified', 'missing', 'mismatch', 'not-expected'
          ));
      `);
    },
  },
];
