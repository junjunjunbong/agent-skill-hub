import { useMemo, useState } from "react";
import type { HealthProblemDto } from "../../shared/contracts/problems.js";
import { EmptyScanState } from "../components/EmptyScanState.js";
import { RescanButton } from "../components/RescanButton.js";
import { VirtualList } from "../components/VirtualList.js";
import { useProblemsQuery } from "../features/inventory/useInventory.js";
import {
  EMPTY_PROBLEM_FILTERS,
  filterProblems,
  sortProblems,
  type ProblemFilters,
  type ProblemRuleFilter,
  type ProblemSortKey,
} from "../features/problems/model.js";
import { formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

const GRID =
  "grid grid-cols-[90px_76px_minmax(220px,1.2fr)_minmax(320px,1.7fr)_minmax(130px,.7fr)] items-center gap-x-3 px-3";

const SEVERITY_STYLES = {
  error: "border-red-200 bg-red-50 text-red-700",
  warning: "border-amber-200 bg-amber-50 text-amber-700",
  info: "border-sky-200 bg-sky-50 text-sky-700",
} as const;

function SeverityBadge({ severity }: { severity: HealthProblemDto["severity"] }) {
  return (
    <span
      className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${SEVERITY_STYLES[severity]}`}
    >
      {severity}
    </span>
  );
}

export function ProblemRow({ problem }: { problem: HealthProblemDto }) {
  return (
    <div role="row" className={`${GRID} h-full border-b border-zinc-100 text-[13px]`}>
      <span role="cell">
        <SeverityBadge severity={problem.severity} />
      </span>
      <span role="cell" className="font-mono text-[11px] font-semibold text-zinc-600">
        {problem.ruleId ?? "scan"}
      </span>
      <span role="cell" className="min-w-0">
        <span className="block truncate font-semibold text-zinc-800">{problem.title}</span>
        <span className="block truncate text-[11px] text-zinc-500" title={problem.message}>
          {problem.message}
        </span>
      </span>
      <span role="cell" className="min-w-0">
        {problem.target.kind === "instance" ? (
          <a
            href={hrefTo(["instances", problem.target.id])}
            className="block truncate font-mono text-[12px] text-indigo-800 hover:underline"
          >
            {problem.target.path}
          </a>
        ) : (
          <span className="block truncate font-mono text-[12px] text-zinc-700">
            {problem.target.path}
          </span>
        )}
        <span className="block truncate text-[11px] text-zinc-500">
          {problem.target.kind} · {problem.target.label}
        </span>
      </span>
      <span
        role="cell"
        className="truncate text-[11px] text-zinc-600"
        title={problem.target.platformIds.join(", ")}
      >
        {problem.target.platformIds.length === 0 ? "—" : problem.target.platformIds.join(", ")}
      </span>
    </div>
  );
}

function SummaryCard({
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
      aria-pressed={active}
      onClick={onClick}
      className={`rounded-lg border px-3 py-2 text-left ${
        active ? "border-indigo-400 bg-indigo-50" : "border-zinc-200 bg-white hover:bg-zinc-50"
      }`}
    >
      <span className="block text-[10px] font-semibold text-zinc-500 uppercase">{label}</span>
      <span className="mt-0.5 block text-lg font-bold tabular-nums text-zinc-900">{count}</span>
    </button>
  );
}

export function ProblemsPage({ initialFilters }: { initialFilters?: Partial<ProblemFilters> }) {
  const query = useProblemsQuery();
  const [filters, setFilters] = useState({ ...EMPTY_PROBLEM_FILTERS, ...initialFilters });
  const [sort, setSort] = useState<ProblemSortKey>("severity");

  const visible = useMemo(
    () => sortProblems(filterProblems(query.data?.problems ?? [], filters), sort),
    [query.data, filters, sort],
  );
  const ruleOptions = useMemo(() => {
    const labels = new Map<string, string>();
    for (const problem of query.data?.problems ?? []) {
      labels.set(problem.ruleId ?? "operational", problem.title);
    }
    return [...labels].sort(([left], [right]) => left.localeCompare(right));
  }, [query.data]);

  if (query.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading problems…</p>;
  }
  if (query.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load problems: {query.error.message}
      </p>
    );
  }

  const data = query.data;
  return (
    <div className="flex h-full flex-col p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Problems</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {data.summary.total} findings · showing {visible.length}
            {data.generatedAt !== null && ` · scanned ${formatDate(data.generatedAt)}`}
          </p>
        </div>
        <RescanButton />
      </header>

      {data.scanId === null ? (
        <EmptyScanState subject="Health findings for skill instances and platform roots" />
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <SummaryCard
              label="All"
              count={data.summary.total}
              active={filters.severity === ""}
              onClick={() => setFilters((current) => ({ ...current, severity: "" }))}
            />
            <SummaryCard
              label="Errors"
              count={data.summary.errorCount}
              active={filters.severity === "error"}
              onClick={() => setFilters((current) => ({ ...current, severity: "error" }))}
            />
            <SummaryCard
              label="Warnings"
              count={data.summary.warningCount}
              active={filters.severity === "warning"}
              onClick={() => setFilters((current) => ({ ...current, severity: "warning" }))}
            />
            <SummaryCard
              label="Info"
              count={data.summary.infoCount}
              active={filters.severity === "info"}
              onClick={() => setFilters((current) => ({ ...current, severity: "info" }))}
            />
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 bg-white p-2">
            <label className="min-w-[220px] flex-1">
              <span className="sr-only">Search problems</span>
              <input
                type="search"
                value={filters.search}
                onChange={(event) =>
                  setFilters((current) => ({ ...current, search: event.target.value }))
                }
                placeholder="Search rule, message, path or platform…"
                className="w-full rounded border border-zinc-300 px-2.5 py-1.5 text-[12px]"
              />
            </label>
            <select
              aria-label="Filter by rule"
              value={filters.ruleId}
              onChange={(event) =>
                setFilters((current) => ({
                  ...current,
                  ruleId: event.target.value as ProblemRuleFilter,
                }))
              }
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="">All rules</option>
              {ruleOptions.map(([id, title]) => (
                <option key={id} value={id}>
                  {id === "operational" ? "Scan" : id} · {title}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by target"
              value={filters.targetKind}
              onChange={(event) =>
                setFilters((current) => ({
                  ...current,
                  targetKind: event.target.value as ProblemFilters["targetKind"],
                }))
              }
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="">All targets</option>
              <option value="instance">Instances</option>
              <option value="root">Roots</option>
            </select>
            <select
              aria-label="Sort problems"
              value={sort}
              onChange={(event) => setSort(event.target.value as ProblemSortKey)}
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="severity">Sort: severity</option>
              <option value="rule">Sort: rule</option>
              <option value="path">Sort: path</option>
            </select>
          </div>

          <div className="mt-3 flex min-h-0 flex-1 flex-col overflow-x-auto rounded-lg border border-zinc-200 bg-white">
            {data.summary.total === 0 ? (
              <div className="m-auto p-8 text-center">
                <h3 className="text-sm font-bold text-emerald-700">No problems detected</h3>
                <p className="mt-1 text-[12px] text-zinc-500">
                  The latest snapshot has no health or scan findings.
                </p>
              </div>
            ) : (
              <div
                role="table"
                aria-label="Health problems"
                className="flex min-h-0 min-w-[980px] flex-1 flex-col"
              >
                <div
                  role="row"
                  className={`${GRID} shrink-0 border-b border-zinc-200 py-2 text-[11px] font-semibold text-zinc-500 uppercase`}
                >
                  <span role="columnheader">Severity</span>
                  <span role="columnheader">Rule</span>
                  <span role="columnheader">Problem</span>
                  <span role="columnheader">Target</span>
                  <span role="columnheader">Platforms</span>
                </div>
                {visible.length === 0 ? (
                  <p className="p-4 text-sm text-zinc-500">
                    No problems match the current filters.
                  </p>
                ) : (
                  <VirtualList
                    items={visible}
                    rowHeight={58}
                    label="Problem rows"
                    renderRow={(problem) => <ProblemRow problem={problem} />}
                  />
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
