import { randomUUID } from "node:crypto";
import type { JournalRecord } from "../../src/shared/contracts/operations.js";

/** The record of an operation whose process ended while it was changing files. */
export function pendingRecord(): JournalRecord {
  const at = "2026-12-30T00:00:00.000Z";
  return {
    schemaVersion: 1,
    operationId: `op-${randomUUID()}`,
    planId: "plan-1",
    planDigest: "a".repeat(64),
    kind: "archive",
    state: "APPLYING",
    createdAt: at,
    updatedAt: at,
    items: [],
    completedSteps: [],
    backupMappings: [],
    error: null,
    history: [{ state: "APPLYING", at }],
  };
}
