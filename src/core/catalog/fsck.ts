import type { CatalogFsckIssueDto, CatalogFsckReportDto } from "../../shared/contracts/catalog.js";
import type { CatalogDb } from "./db.js";
import { isValidDigest, type ObjectStore } from "./object-store.js";

export interface CatalogFsckOptions {
  now?: () => Date;
}

interface CatalogRows {
  /** Rows whose foreign key leads nowhere; `rowid` is null without one. */
  danglingReferences: { table: string; rowid: number | null; parent: string }[];
  headMismatches: { skillId: string; headRevisionId: string }[];
  revisions: { revisionId: string; treeDigest: string }[];
  objectRefs: { blobDigest: string; sizeBytes: number }[];
}

/** What the catalog expects of one blob, and where that expectation comes from. */
interface BlobExpectation {
  sizes: Set<number>;
  firstReference: string;
}

function readRows(db: CatalogDb): CatalogRows {
  return {
    // `integrity_check` does not cover these, and a connection that does not
    // enforce foreign keys can leave them behind.
    danglingReferences: db.all("PRAGMA foreign_key_check"),
    headMismatches: db.all(
      `SELECT s.skill_id AS skillId, s.head_revision_id AS headRevisionId
       FROM skills s
       LEFT JOIN skill_revisions r
         ON r.revision_id = s.head_revision_id AND r.skill_id = s.skill_id
       WHERE s.head_revision_id IS NOT NULL AND r.revision_id IS NULL
       ORDER BY s.skill_id`,
    ),
    revisions: db.all(
      `SELECT revision_id AS revisionId, tree_digest AS treeDigest
       FROM skill_revisions ORDER BY tree_digest, revision_id`,
    ),
    objectRefs: db.all(
      `SELECT blob_digest AS blobDigest, size_bytes AS sizeBytes
       FROM object_refs ORDER BY blob_digest`,
    ),
  };
}

/**
 * Verifies the catalog end to end: the database file, the head revisions, and
 * every manifest and blob the rows refer to.
 *
 * Strictly read-only: it reports damage and orphans but never deletes, repairs
 * or records anything. Hold `withCatalogLock` while it runs, because an import
 * in progress stores its files before its rows and would show up as orphans.
 *
 * Each manifest and blob is read once and reported once, however many
 * revisions share it. `subject` is a digest for storage issues, the skill id
 * for a wrong head, and "catalog.db" for the database itself.
 */
export async function runCatalogFsck(
  db: CatalogDb,
  objectStore: ObjectStore,
  opts: CatalogFsckOptions = {},
): Promise<CatalogFsckReportDto> {
  const issues: CatalogFsckIssueDto[] = [];
  const report: Omit<CatalogFsckReportDto, "ok"> = {
    checkedAt: (opts.now?.() ?? new Date()).toISOString(),
    checkedRevisions: 0,
    checkedManifests: 0,
    checkedObjects: 0,
    orphanObjectDigests: [],
    orphanManifestDigests: [],
    issues,
  };
  const add = (
    severity: CatalogFsckIssueDto["severity"],
    code: CatalogFsckIssueDto["code"],
    subject: string,
    message: string,
  ) => issues.push({ code, severity, subject, message });
  const finish = (): CatalogFsckReportDto => ({
    ok: issues.every((issue) => issue.severity !== "error"),
    ...report,
  });

  const integrity = db.integrityCheck();
  if (!integrity.ok) {
    add("error", "db-integrity-failed", "catalog.db", integrity.problems.join("; "));
  }
  let rows: CatalogRows;
  try {
    rows = readRows(db);
  } catch (error) {
    if (integrity.ok) {
      throw error;
    }
    return finish();
  }

  for (const { table, rowid, parent } of rows.danglingReferences) {
    add(
      "error",
      "db-integrity-failed",
      "catalog.db",
      `${rowid === null ? "a row" : `row ${rowid}`} of ${table} refers to a row of ${parent} ` +
        "that does not exist",
    );
  }
  for (const { skillId, headRevisionId } of rows.headMismatches) {
    add(
      "error",
      "head-revision-mismatch",
      skillId,
      `head revision ${headRevisionId} is not a revision of this skill`,
    );
  }

  const revisionsByTree = new Map<string, string[]>();
  for (const { revisionId, treeDigest } of rows.revisions) {
    revisionsByTree.set(treeDigest, [...(revisionsByTree.get(treeDigest) ?? []), revisionId]);
  }
  report.checkedRevisions = rows.revisions.length;

  const blobs = new Map<string, BlobExpectation>();
  const expectBlob = (digest: string, sizeBytes: number, reference: string): void => {
    const known = blobs.get(digest);
    if (known === undefined) {
      blobs.set(digest, { sizes: new Set([sizeBytes]), firstReference: reference });
    } else {
      known.sizes.add(sizeBytes);
    }
  };

  for (const [treeDigest, revisionIds] of revisionsByTree) {
    const usedBy = `used by revision ${revisionIds.join(", ")}`;
    report.checkedManifests += 1;
    if (!isValidDigest(treeDigest)) {
      add("error", "manifest-invalid", treeDigest, `not a valid tree digest; ${usedBy}`);
      continue;
    }
    const found = await objectStore.inspectManifest(treeDigest);
    if (found.status === "missing") {
      add("error", "missing-manifest", treeDigest, `the manifest is missing; ${usedBy}`);
    } else if (found.status === "unreadable") {
      add(
        "error",
        "missing-manifest",
        treeDigest,
        `the manifest cannot be read (${found.reason}); ${usedBy}`,
      );
    } else if (found.manifest === null) {
      add(
        "error",
        "manifest-invalid",
        treeDigest,
        `not a valid v1 manifest (${found.invalidReason}); ${usedBy}`,
      );
    } else if (found.actualDigest !== treeDigest) {
      // What an altered manifest lists says nothing about the revision.
      add(
        "error",
        "manifest-digest-mismatch",
        treeDigest,
        `the manifest hashes to ${found.actualDigest}; ${usedBy}`,
      );
    } else {
      for (const entry of found.manifest.entries) {
        expectBlob(entry.digest, entry.sizeBytes, `${entry.path} of manifest ${treeDigest}`);
      }
    }
  }
  for (const { blobDigest, sizeBytes } of rows.objectRefs) {
    expectBlob(blobDigest, sizeBytes, "object_refs");
  }

  for (const [digest, { sizes, firstReference }] of blobs) {
    const usedBy = `referenced by ${firstReference}`;
    report.checkedObjects += 1;
    if (!isValidDigest(digest)) {
      add("error", "object-digest-mismatch", digest, `not a valid digest; ${usedBy}`);
      continue;
    }
    const found = await objectStore.inspectObject(digest);
    if (found.status === "missing") {
      add("error", "missing-object", digest, `the object is missing; ${usedBy}`);
      continue;
    }
    if (found.status === "unreadable") {
      add(
        "error",
        "missing-object",
        digest,
        `the object cannot be read (${found.reason}); ${usedBy}`,
      );
      continue;
    }
    const wrongSizes = [...sizes].filter((size) => size !== found.sizeBytes);
    if (wrongSizes.length > 0) {
      add(
        "error",
        "object-size-mismatch",
        digest,
        `the object has ${found.sizeBytes} bytes instead of ${wrongSizes.join(" or ")}; ${usedBy}`,
      );
    }
    if (found.actualDigest !== digest) {
      add(
        "error",
        "object-digest-mismatch",
        digest,
        `the object hashes to ${found.actualDigest}; ${usedBy}`,
      );
    }
  }

  // A damaged database may have lost the very rows that explain a file.
  if (integrity.ok && rows.danglingReferences.length === 0) {
    report.orphanManifestDigests = (await objectStore.listManifestDigests()).filter(
      (digest) => !revisionsByTree.has(digest),
    );
    report.orphanObjectDigests = (await objectStore.listObjectDigests()).filter(
      (digest) => !blobs.has(digest),
    );
    for (const digest of report.orphanManifestDigests) {
      add("warning", "orphan-manifest", digest, "no revision uses this manifest");
    }
    for (const digest of report.orphanObjectDigests) {
      add("warning", "orphan-object", digest, "no revision or object_refs row uses this object");
    }
  }
  return finish();
}
