import { useMemo, useState } from "react";
import { RescanButton } from "../components/RescanButton.js";
import { VirtualList } from "../components/VirtualList.js";
import {
  changeRows,
  filterChangeRows,
  type ChangeFilter,
  type ChangeRow,
} from "../features/changes/model.js";
import { useChangesQuery, useScanHistoryQuery } from "../features/inventory/useInventory.js";
import { downloadJson } from "../lib/export.js";
import { formatDate, shortHash } from "../lib/format.js";
import { hrefTo, navigateTo } from "../lib/router.js";

const GRID =
  "grid grid-cols-[110px_minmax(170px,.8fr)_minmax(260px,1.2fr)_minmax(260px,1.2fr)_minmax(220px,1fr)] items-center gap-x-3 px-3";

const KIND_LABELS: Record<ChangeRow["kind"], string> = {
  added: "Added",
  removed: "Removed",
  modified: "Modified",
  moved: "Moved",
  "link-added": "Link added",
  "link-removed": "Link removed",
  "problem-new": "New problem",
  "problem-resolved": "Resolved",
  visibility: "Visibility",
};

const KIND_STYLES: Record<ChangeRow["kind"], string> = {
  added: "border-emerald-200 bg-emerald-50 text-emerald-700",
  removed: "border-red-200 bg-red-50 text-red-700",
  modified: "border-amber-200 bg-amber-50 text-amber-700",
  moved: "border-indigo-200 bg-indigo-50 text-indigo-700",
  "link-added": "border-cyan-200 bg-cyan-50 text-cyan-700",
  "link-removed": "border-orange-200 bg-orange-50 text-orange-700",
  "problem-new": "border-rose-200 bg-rose-50 text-rose-700",
  "problem-resolved": "border-teal-200 bg-teal-50 text-teal-700",
  visibility: "border-violet-200 bg-violet-50 text-violet-700",
};

export function ChangeRowView({
  row,
  targetIsCurrent,
}: {
  row: ChangeRow;
  targetIsCurrent: boolean;
}) {
  const after = row.afterPath ?? "—";
  return (
    <div role="row" className={`${GRID} h-full border-b border-zinc-100 text-[12px]`}>
      <span role="cell">
        <span
          className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold ${KIND_STYLES[row.kind]}`}
        >
          {KIND_LABELS[row.kind]}
        </span>
      </span>
      <span role="cell" className="min-w-0">
        <span className="block truncate font-semibold text-zinc-800">{row.label}</span>
        {row.severity !== null && (
          <span className="block text-[10px] text-zinc-500">{row.severity}</span>
        )}
      </span>
      <span
        role="cell"
        className="truncate font-mono text-[11px] text-zinc-600"
        title={row.beforePath ?? undefined}
      >
        {row.beforePath ?? "—"}
      </span>
      <span role="cell" className="min-w-0 truncate font-mono text-[11px]">
        {targetIsCurrent && row.targetInstanceId !== null ? (
          <a
            href={hrefTo(["instances", row.targetInstanceId])}
            className="text-indigo-800 hover:underline"
            title={after}
          >
            {after}
          </a>
        ) : (
          <span className="text-zinc-700" title={after}>
            {after}
          </span>
        )}
      </span>
      <span role="cell" className="truncate text-[11px] text-zinc-500" title={row.detail}>
        {row.detail}
      </span>
    </div>
  );
}

function SummaryButton({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${label}: ${count} changes`}
      aria-pressed={active}
      onClick={onClick}
      className={`rounded-lg border px-2.5 py-2 text-left ${
        active ? "border-indigo-400 bg-indigo-50" : "border-zinc-200 bg-white hover:bg-zinc-50"
      }`}
    >
      <span className="block text-[9px] font-semibold text-zinc-500 uppercase">{label}</span>
      <span className="block text-base font-bold tabular-nums">{count}</span>
    </button>
  );
}

export function ChangesPage({
  initialFrom = "",
  initialTo = "",
  initialFilter = "",
}: {
  initialFrom?: string;
  initialTo?: string;
  initialFilter?: ChangeFilter;
}) {
  const historyQuery = useScanHistoryQuery();
  const scans = historyQuery.data?.scans ?? [];
  const knownIds = new Set(scans.map((scan) => scan.scanId));
  const from = knownIds.has(initialFrom) ? initialFrom : (scans[1]?.scanId ?? "");
  const to = knownIds.has(initialTo) ? initialTo : (scans[0]?.scanId ?? "");
  const changesQuery = useChangesQuery(from, to);
  const [filter, setFilter] = useState<ChangeFilter>(initialFilter);
  const [search, setSearch] = useState("");
  const diff = changesQuery.data?.diff ?? null;
  const rows = useMemo(() => (diff === null ? [] : changeRows(diff)), [diff]);
  const visibleRows = useMemo(() => filterChangeRows(rows, filter, search), [rows, filter, search]);

  if (historyQuery.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading snapshot history…</p>;
  }
  if (historyQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load snapshot history: {historyQuery.error.message}
      </p>
    );
  }

  const selectSnapshot = (nextFrom: string, nextTo: string): void => {
    navigateTo(["changes"], {
      from: nextFrom,
      to: nextTo,
      kind: filter,
    });
  };

  return (
    <div className="flex h-full flex-col p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Changes</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {scans.length} snapshots retained · compare any two scans
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={diff === null}
            onClick={() => {
              if (diff !== null) {
                downloadJson(
                  `agent-skill-hub-diff-${diff.base.scanId}-${diff.target.scanId}.json`,
                  diff,
                );
              }
            }}
            className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-40"
          >
            Export diff JSON
          </button>
          <RescanButton />
        </div>
      </header>

      <div className="mt-4 grid min-h-0 flex-1 gap-3 xl:grid-cols-[300px_minmax(0,1fr)]">
        <section className="min-h-0 overflow-y-auto rounded-lg border border-zinc-200 bg-white p-3">
          <h3 className="text-sm font-bold">Snapshot history</h3>
          <p className="mt-0.5 text-[11px] text-zinc-500">Newest first · maximum 20</p>
          {scans.length === 0 ? (
            <p className="mt-4 text-[12px] text-zinc-500">No snapshots yet. Run the first scan.</p>
          ) : (
            <ol aria-label="Snapshot history" className="mt-3 space-y-2">
              {scans.map((scan) => (
                <li key={scan.scanId} className="rounded border border-zinc-200 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] font-semibold text-zinc-700">
                      {shortHash(scan.scanId, 18)}
                    </span>
                    {scan.isCurrent && (
                      <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[9px] font-bold text-indigo-700">
                        CURRENT
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] text-zinc-500">{formatDate(scan.generatedAt)}</p>
                  <p className="mt-1 text-[10px] text-zinc-500">
                    {scan.stats.instanceCount} instances · {scan.stats.issueCount} issues ·{" "}
                    {scan.stats.durationMs}ms
                  </p>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="flex min-h-0 min-w-0 flex-col">
          {scans.length < 2 ? (
            <div className="m-auto rounded-lg border border-dashed border-zinc-300 bg-white p-8 text-center">
              <h3 className="text-sm font-bold">A second snapshot is needed</h3>
              <p className="mt-1 text-[12px] text-zinc-500">
                Change a skill, then rescan to create the first comparison.
              </p>
              <div className="mt-3">
                <RescanButton />
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-2 rounded-lg border border-zinc-200 bg-white p-3 sm:grid-cols-2">
                <label className="text-[11px] font-semibold text-zinc-600">
                  Base snapshot
                  <select
                    aria-label="Base snapshot"
                    value={from}
                    onChange={(event) => selectSnapshot(event.target.value, to)}
                    className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-1.5 font-normal"
                  >
                    {scans.map((scan) => (
                      <option key={scan.scanId} value={scan.scanId}>
                        {formatDate(scan.generatedAt)} · {shortHash(scan.scanId, 18)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-[11px] font-semibold text-zinc-600">
                  Target snapshot
                  <select
                    aria-label="Target snapshot"
                    value={to}
                    onChange={(event) => selectSnapshot(from, event.target.value)}
                    className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-1.5 font-normal"
                  >
                    {scans.map((scan) => (
                      <option key={scan.scanId} value={scan.scanId}>
                        {formatDate(scan.generatedAt)} · {shortHash(scan.scanId, 18)}
                        {scan.isCurrent ? " · current" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {changesQuery.isPending ? (
                <p className="m-auto text-sm text-zinc-500">Calculating snapshot diff…</p>
              ) : changesQuery.isError ? (
                <p className="m-auto text-sm text-red-700" role="alert">
                  Failed to load changes: {changesQuery.error.message}
                </p>
              ) : diff === null ? (
                <p className="m-auto text-sm text-zinc-500">No comparison is available.</p>
              ) : (
                <>
                  <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 2xl:grid-cols-8">
                    <SummaryButton
                      label="All"
                      count={diff.summary.total}
                      active={filter === ""}
                      onClick={() => setFilter("")}
                    />
                    <SummaryButton
                      label="Added"
                      count={diff.summary.added}
                      active={filter === "added"}
                      onClick={() => setFilter("added")}
                    />
                    <SummaryButton
                      label="Removed"
                      count={diff.summary.removed}
                      active={filter === "removed"}
                      onClick={() => setFilter("removed")}
                    />
                    <SummaryButton
                      label="Modified"
                      count={diff.summary.modified}
                      active={filter === "modified"}
                      onClick={() => setFilter("modified")}
                    />
                    <SummaryButton
                      label="Moved"
                      count={diff.summary.moved}
                      active={filter === "moved"}
                      onClick={() => setFilter("moved")}
                    />
                    <SummaryButton
                      label="Links"
                      count={diff.summary.linksAdded + diff.summary.linksRemoved}
                      active={filter === "links"}
                      onClick={() => setFilter("links")}
                    />
                    <SummaryButton
                      label="Problems"
                      count={diff.summary.newProblems + diff.summary.resolvedProblems}
                      active={filter === "problems"}
                      onClick={() => setFilter("problems")}
                    />
                    <SummaryButton
                      label="Visibility"
                      count={diff.summary.platformVisibilityChanges}
                      active={filter === "visibility"}
                      onClick={() => setFilter("visibility")}
                    />
                  </div>

                  <label className="mt-3 block">
                    <span className="sr-only">Search changes</span>
                    <input
                      type="search"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="Search change type, skill, path, rule or platform…"
                      className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[12px]"
                    />
                  </label>

                  <div className="mt-3 flex min-h-0 flex-1 overflow-x-auto rounded-lg border border-zinc-200 bg-white">
                    <div
                      role="table"
                      aria-label="Snapshot changes"
                      className="flex min-h-0 min-w-[1120px] flex-1 flex-col"
                    >
                      <div
                        role="row"
                        className={`${GRID} shrink-0 border-b border-zinc-200 py-2 text-[10px] font-semibold text-zinc-500 uppercase`}
                      >
                        <span role="columnheader">Change</span>
                        <span role="columnheader">Item</span>
                        <span role="columnheader">Before</span>
                        <span role="columnheader">After</span>
                        <span role="columnheader">Details</span>
                      </div>
                      {visibleRows.length === 0 ? (
                        <div className="m-auto p-8 text-center">
                          <h3 className="text-sm font-bold text-zinc-700">
                            {diff.summary.total === 0
                              ? "Snapshots are identical"
                              : "No matching changes"}
                          </h3>
                          <p className="mt-1 text-[11px] text-zinc-500">
                            {diff.summary.total === 0
                              ? "No inventory, link, problem or visibility changes were detected."
                              : "Adjust the category or search filter."}
                          </p>
                        </div>
                      ) : (
                        <VirtualList
                          items={visibleRows}
                          rowHeight={58}
                          label="Change rows"
                          renderRow={(row) => (
                            <ChangeRowView row={row} targetIsCurrent={diff.target.isCurrent} />
                          )}
                        />
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
