import type { SnapshotDiffDto } from "../../../shared/contracts/changes.js";
import type { IssueSeverity } from "../../../shared/contracts/skills.js";

export type ChangeRowKind =
  | "added"
  | "removed"
  | "modified"
  | "moved"
  | "link-added"
  | "link-removed"
  | "problem-new"
  | "problem-resolved"
  | "visibility";

export type ChangeFilter =
  "" | "added" | "removed" | "modified" | "moved" | "links" | "problems" | "visibility";

export interface ChangeRow {
  id: string;
  kind: ChangeRowKind;
  label: string;
  path: string;
  beforePath: string | null;
  afterPath: string | null;
  detail: string;
  severity: IssueSeverity | null;
  targetInstanceId: string | null;
}

function rowFilterGroup(row: ChangeRow): Exclude<ChangeFilter, ""> {
  if (row.kind === "link-added" || row.kind === "link-removed") {
    return "links";
  }
  if (row.kind === "problem-new" || row.kind === "problem-resolved") {
    return "problems";
  }
  return row.kind;
}

export function changeRows(diff: SnapshotDiffDto): ChangeRow[] {
  const rows: ChangeRow[] = [];
  for (const instance of diff.added) {
    rows.push({
      id: `added:${instance.id}`,
      kind: "added",
      label: instance.name,
      path: instance.path,
      beforePath: null,
      afterPath: instance.path,
      detail: `${instance.scope} · ${instance.linkType}`,
      severity: null,
      targetInstanceId: instance.id,
    });
  }
  for (const instance of diff.removed) {
    rows.push({
      id: `removed:${instance.id}`,
      kind: "removed",
      label: instance.name,
      path: instance.path,
      beforePath: instance.path,
      afterPath: null,
      detail: `${instance.scope} · ${instance.linkType}`,
      severity: null,
      targetInstanceId: null,
    });
  }
  for (const entry of diff.modified) {
    rows.push({
      id: `modified:${entry.after.id}`,
      kind: "modified",
      label: entry.after.name,
      path: entry.after.path,
      beforePath: entry.before.path,
      afterPath: entry.after.path,
      detail: entry.fields.join(", "),
      severity: null,
      targetInstanceId: entry.after.id,
    });
  }
  for (const entry of diff.moved) {
    rows.push({
      id: `moved:${entry.before.id}:${entry.after.id}`,
      kind: "moved",
      label: entry.after.name,
      path: entry.after.path,
      beforePath: entry.before.path,
      afterPath: entry.after.path,
      detail: `${entry.confidence} confidence${entry.contentModified ? " · content also changed" : ""}`,
      severity: null,
      targetInstanceId: entry.after.id,
    });
  }
  for (const entry of diff.linksAdded) {
    rows.push({
      id: `link-added:${entry.instance.id}:${entry.target ?? ""}`,
      kind: "link-added",
      label: entry.instance.name,
      path: entry.instance.path,
      beforePath: null,
      afterPath: entry.instance.path,
      detail: `target ${entry.target ?? "unresolved"}`,
      severity: null,
      targetInstanceId: entry.instance.id,
    });
  }
  for (const entry of diff.linksRemoved) {
    rows.push({
      id: `link-removed:${entry.instance.id}:${entry.target ?? ""}`,
      kind: "link-removed",
      label: entry.instance.name,
      path: entry.instance.path,
      beforePath: entry.instance.path,
      afterPath: null,
      detail: `target ${entry.target ?? "unresolved"}`,
      severity: null,
      targetInstanceId: null,
    });
  }
  for (const problem of diff.newProblems) {
    rows.push({
      id: `problem-new:${problem.id}`,
      kind: "problem-new",
      label: problem.title,
      path: problem.target.path,
      beforePath: null,
      afterPath: problem.target.path,
      detail: `${problem.ruleId ?? "scan"} · ${problem.message}`,
      severity: problem.severity,
      targetInstanceId: problem.target.kind === "instance" ? problem.target.id : null,
    });
  }
  for (const problem of diff.resolvedProblems) {
    rows.push({
      id: `problem-resolved:${problem.id}`,
      kind: "problem-resolved",
      label: problem.title,
      path: problem.target.path,
      beforePath: problem.target.path,
      afterPath: null,
      detail: `${problem.ruleId ?? "scan"} · ${problem.message}`,
      severity: problem.severity,
      targetInstanceId: null,
    });
  }
  for (const entry of diff.platformVisibilityChanges) {
    const ref = entry.after ?? entry.before;
    if (ref === null) {
      continue;
    }
    rows.push({
      id: `visibility:${ref.id}:${entry.platformId}:${entry.visible}`,
      kind: "visibility",
      label: ref.name,
      path: ref.path,
      beforePath: entry.before?.path ?? null,
      afterPath: entry.after?.path ?? null,
      detail: `${entry.platformId} · ${entry.visible ? "became visible" : "became hidden"}`,
      severity: null,
      targetInstanceId: entry.visible ? (entry.after?.id ?? null) : null,
    });
  }
  return rows.sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.kind.localeCompare(right.kind) ||
      left.id.localeCompare(right.id),
  );
}

export function filterChangeRows(
  rows: readonly ChangeRow[],
  filter: ChangeFilter,
  search: string,
): ChangeRow[] {
  const needle = search.trim().toLocaleLowerCase();
  return rows.filter((row) => {
    if (filter !== "" && rowFilterGroup(row) !== filter) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    return [row.kind, row.label, row.path, row.beforePath, row.afterPath, row.detail]
      .filter((value): value is string => value !== null)
      .some((value) => value.toLocaleLowerCase().includes(needle));
  });
}
