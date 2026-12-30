import { useMemo, useState } from "react";
import { EmptyScanState } from "../components/EmptyScanState.js";
import { FilterBar, type FilterOption } from "../components/FilterBar.js";
import { HealthBadge, PlatformChips, ScopeBadge } from "../components/InventoryBadges.js";
import { RescanButton } from "../components/RescanButton.js";
import { VirtualList } from "../components/VirtualList.js";
import {
  buildSkillRows,
  EMPTY_FILTERS,
  filterSkillRows,
  sortSkillRows,
  type InventoryFilters,
  type SkillRow,
  type SkillSortKey,
} from "../features/inventory/joins.js";
import {
  useCurrentScanQuery,
  useInstancesQuery,
  useSkillVariantsQuery,
} from "../features/inventory/useInventory.js";
import { downloadCsv, downloadJson } from "../lib/export.js";
import { copyToClipboard, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

// One shared grid template keeps the header and virtualized rows aligned.
const GRID =
  "grid grid-cols-[minmax(220px,2.2fr)_76px_minmax(150px,1.4fr)_110px_52px_84px_minmax(176px,1.2fr)_minmax(170px,1.6fr)_36px] items-center gap-x-3 px-3";

function SkillRowView({ row }: { row: SkillRow }) {
  const issueCount = row.instances.reduce((sum, instance) => sum + instance.issues.length, 0);
  return (
    <div
      role="row"
      className={`${GRID} h-full border-b border-zinc-100 text-[13px] hover:bg-zinc-50`}
    >
      <span role="cell" className="min-w-0">
        <a
          href={hrefTo(["skills", row.variant.id])}
          className="block truncate font-semibold text-indigo-800 hover:underline"
        >
          {row.variant.name}
        </a>
        <span className="block truncate text-[11px] text-zinc-500">
          {row.variant.description ?? "—"}
        </span>
      </span>
      <span role="cell" className="font-mono text-[11px] text-zinc-500">
        {shortHash(row.variant.skillMdHash)}
      </span>
      <span role="cell" className="min-w-0">
        <PlatformChips platformIds={row.platformIds} />
      </span>
      <span role="cell" className="flex flex-wrap gap-1">
        {row.scopes.map((scope) => (
          <ScopeBadge key={scope} scope={scope} />
        ))}
      </span>
      <span role="cell" className="text-right font-semibold tabular-nums">
        {row.instances.length}
      </span>
      <span role="cell">
        <HealthBadge severity={row.worstSeverity} count={issueCount} />
      </span>
      <span
        role="cell"
        title={row.latestModifiedAt !== null ? formatDate(row.latestModifiedAt) : undefined}
        className="min-w-0 truncate text-[12px] text-zinc-600"
      >
        {formatDate(row.latestModifiedAt)}
      </span>
      <span role="cell" className="truncate font-mono text-[11px] text-zinc-500">
        {row.originPath ?? "—"}
      </span>
      <span role="cell">
        {row.originPath !== null && (
          <button
            type="button"
            title="Copy origin path"
            aria-label={`Copy path of ${row.variant.name}`}
            onClick={() => void copyToClipboard(row.originPath ?? "")}
            className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100"
          >
            ⧉
          </button>
        )}
      </span>
    </div>
  );
}

export function AllSkillsPage({
  initialFilters,
}: {
  /** Pre-applied filters from the URL query (e.g. a platform page link). */
  initialFilters?: Partial<InventoryFilters>;
}) {
  const variantsQuery = useSkillVariantsQuery();
  const instancesQuery = useInstancesQuery();
  const currentScan = useCurrentScanQuery();
  const [filters, setFilters] = useState({ ...EMPTY_FILTERS, ...initialFilters });
  const [sort, setSort] = useState<SkillSortKey>("name");

  const rows = useMemo(() => {
    if (variantsQuery.data === undefined || instancesQuery.data === undefined) {
      return [];
    }
    return buildSkillRows(
      variantsQuery.data.variants,
      instancesQuery.data.instances,
      instancesQuery.data.observations,
    );
  }, [variantsQuery.data, instancesQuery.data]);

  const visible = useMemo(
    () => sortSkillRows(filterSkillRows(rows, filters), sort),
    [rows, filters, sort],
  );

  const platformOptions = useMemo<FilterOption[]>(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      for (const platformId of row.platformIds) {
        ids.add(platformId);
      }
    }
    return [...ids].sort().map((id) => ({ value: id, label: id }));
  }, [rows]);

  const projectOptions = useMemo<FilterOption[]>(() => {
    const projects = currentScan.data?.summary.projects ?? [];
    return projects.map((project) => ({ value: project.id, label: project.name }));
  }, [currentScan.data]);

  if (variantsQuery.isPending || instancesQuery.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading skills…</p>;
  }
  if (variantsQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load skills: {variantsQuery.error.message}
      </p>
    );
  }
  if (instancesQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load instances: {instancesQuery.error.message}
      </p>
    );
  }

  const exportRows = visible.map((row) => ({
    name: row.variant.name,
    description: row.variant.description ?? "",
    variantId: row.variant.id,
    groupId: row.variant.groupId,
    skillMdHash: row.variant.skillMdHash,
    manifestHash: row.variant.manifestHash,
    platforms: row.platformIds,
    scopes: row.scopes,
    instanceCount: row.instances.length,
    issues: row.issueCodes,
    modifiedAt: row.latestModifiedAt ?? "",
    originPath: row.originPath ?? "",
  }));

  return (
    <div className="flex h-full flex-col p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">All Skills</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {rows.length} skill variants · showing {visible.length}
            {variantsQuery.data.generatedAt !== null &&
              ` · scanned ${formatDate(variantsQuery.data.generatedAt)}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[12px] text-zinc-600">
            <span className="sr-only">Sort</span>
            <select
              aria-label="Sort skills"
              value={sort}
              onChange={(event) => setSort(event.target.value as SkillSortKey)}
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="name">Sort: name</option>
              <option value="modified">Sort: modified</option>
              <option value="instances">Sort: instances</option>
            </select>
          </label>
          <button
            type="button"
            onClick={() => downloadJson("skills.json", exportRows)}
            className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-100"
          >
            Export JSON
          </button>
          <button
            type="button"
            onClick={() =>
              downloadCsv("skills.csv", Object.keys(exportRows[0] ?? { name: "" }), exportRows)
            }
            className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-100"
          >
            Export CSV
          </button>
          <RescanButton />
        </div>
      </header>

      {variantsQuery.data.scanId === null ? (
        <EmptyScanState subject="Every logical skill variant found on this machine" />
      ) : (
        <>
          <div className="mt-3">
            <FilterBar
              filters={filters}
              onChange={setFilters}
              platformOptions={platformOptions}
              projectOptions={projectOptions}
              searchPlaceholder="Search name, description, path…"
            />
          </div>
          <div className="mt-3 flex min-h-0 flex-1 flex-col overflow-x-auto rounded-lg border border-zinc-200 bg-white">
            <div
              role="table"
              aria-label="All skills"
              className="flex min-h-0 min-w-[1160px] flex-1 flex-col"
            >
              <div
                role="row"
                className={`${GRID} shrink-0 border-b border-zinc-200 py-2 text-[11px] font-semibold text-zinc-500 uppercase`}
              >
                <span role="columnheader">Skill</span>
                <span role="columnheader">Variant</span>
                <span role="columnheader">Platforms</span>
                <span role="columnheader">Scope</span>
                <span role="columnheader" className="text-right">
                  Inst
                </span>
                <span role="columnheader">Health</span>
                <span role="columnheader">Modified</span>
                <span role="columnheader">Origin path</span>
                <span role="columnheader">
                  <span className="sr-only">Actions</span>
                </span>
              </div>
              {visible.length === 0 ? (
                <p className="p-4 text-sm text-zinc-500">No skills match the current filters.</p>
              ) : (
                <VirtualList
                  items={visible}
                  rowHeight={46}
                  label="Skill rows"
                  renderRow={(row) => <SkillRowView row={row} />}
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
