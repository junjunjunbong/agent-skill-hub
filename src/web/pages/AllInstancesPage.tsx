import { useMemo, useState } from "react";
import { EmptyScanState } from "../components/EmptyScanState.js";
import { FilterBar, type FilterOption } from "../components/FilterBar.js";
import { HealthBadge, LinkTypeBadge } from "../components/InventoryBadges.js";
import { RescanButton } from "../components/RescanButton.js";
import { VirtualList } from "../components/VirtualList.js";
import {
  buildInstanceRows,
  EMPTY_FILTERS,
  filterInstanceRows,
  sortInstanceRows,
  type InstanceRow,
  type InstanceSortKey,
  type InventoryFilters,
} from "../features/inventory/joins.js";
import {
  useCurrentScanQuery,
  useInstancesQuery,
  useSkillVariantsQuery,
} from "../features/inventory/useInventory.js";
import { downloadCsv, downloadJson } from "../lib/export.js";
import { copyToClipboard, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

const GRID =
  "grid grid-cols-[minmax(260px,2.6fr)_minmax(120px,1.1fr)_86px_56px_70px_80px_96px_128px_36px] items-center gap-x-3 px-3";

function InstanceRowView({ row }: { row: InstanceRow }) {
  const { instance } = row;
  const aliased = instance.resolvedPath !== null && instance.resolvedPath !== instance.lexicalPath;
  return (
    <div
      role="row"
      className={`${GRID} h-full border-b border-zinc-100 text-[13px] hover:bg-zinc-50`}
    >
      <span role="cell" className="min-w-0">
        <a
          href={hrefTo(["instances", instance.id])}
          className="block truncate font-mono text-[12px] text-indigo-800 hover:underline"
        >
          {instance.lexicalPath}
        </a>
        <span className="block truncate text-[11px] text-zinc-500">
          {aliased ? `→ ${instance.resolvedPath ?? ""}` : " "}
        </span>
      </span>
      <span role="cell" className="truncate font-medium">
        {row.skillName}
      </span>
      <span role="cell">
        <LinkTypeBadge linkType={instance.linkType} />
      </span>
      <span role="cell" className="text-right tabular-nums" title={row.platformIds.join(", ")}>
        {row.platformIds.length}
      </span>
      <span role="cell" className="text-[12px] text-zinc-600">
        {instance.readOnly ? "read-only" : "writable"}
      </span>
      <span role="cell" className="font-mono text-[11px] text-zinc-500">
        {shortHash(row.contentHash)}
      </span>
      <span role="cell">
        <HealthBadge severity={row.worstSeverity} count={instance.issues.length} />
      </span>
      <span role="cell" className="text-[12px] whitespace-nowrap text-zinc-600">
        {formatDate(instance.modifiedAt)}
      </span>
      <span role="cell">
        <button
          type="button"
          title="Copy path"
          aria-label={`Copy path ${instance.lexicalPath}`}
          onClick={() => void copyToClipboard(instance.lexicalPath)}
          className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100"
        >
          ⧉
        </button>
      </span>
    </div>
  );
}

export function AllInstancesPage({
  initialFilters,
}: {
  /** Pre-applied filters from the URL query (e.g. a platform page link). */
  initialFilters?: Partial<InventoryFilters>;
}) {
  const variantsQuery = useSkillVariantsQuery();
  const instancesQuery = useInstancesQuery();
  const currentScan = useCurrentScanQuery();
  const [filters, setFilters] = useState({ ...EMPTY_FILTERS, ...initialFilters });
  const [sort, setSort] = useState<InstanceSortKey>("path");

  const rows = useMemo(() => {
    if (variantsQuery.data === undefined || instancesQuery.data === undefined) {
      return [];
    }
    return buildInstanceRows(
      variantsQuery.data.variants,
      instancesQuery.data.instances,
      instancesQuery.data.observations,
    );
  }, [variantsQuery.data, instancesQuery.data]);

  const visible = useMemo(
    () => sortInstanceRows(filterInstanceRows(rows, filters), sort),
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
    return <p className="p-6 text-sm text-zinc-500">Loading instances…</p>;
  }
  if (instancesQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load instances: {instancesQuery.error.message}
      </p>
    );
  }
  if (variantsQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load skills: {variantsQuery.error.message}
      </p>
    );
  }

  const exportRows = visible.map((row) => ({
    lexicalPath: row.instance.lexicalPath,
    resolvedPath: row.instance.resolvedPath ?? "",
    skillName: row.skillName,
    linkType: row.instance.linkType,
    platforms: row.platformIds,
    readOnly: row.instance.readOnly,
    scope: row.instance.scope,
    projectId: row.instance.projectId ?? "",
    variantId: row.instance.variantId,
    contentHash: row.contentHash,
    issues: row.instance.issues.map((issue) => issue.code),
    modifiedAt: row.instance.modifiedAt ?? "",
    sizeBytes: row.instance.sizeBytes ?? "",
  }));

  return (
    <div className="flex h-full flex-col p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">All Instances</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {rows.length} filesystem entries · showing {visible.length}
            {instancesQuery.data.generatedAt !== null &&
              ` · scanned ${formatDate(instancesQuery.data.generatedAt)}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[12px] text-zinc-600">
            <span className="sr-only">Sort</span>
            <select
              aria-label="Sort instances"
              value={sort}
              onChange={(event) => setSort(event.target.value as InstanceSortKey)}
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="path">Sort: path</option>
              <option value="name">Sort: skill name</option>
              <option value="modified">Sort: modified</option>
            </select>
          </label>
          <button
            type="button"
            onClick={() => downloadJson("instances.json", exportRows)}
            className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-100"
          >
            Export JSON
          </button>
          <button
            type="button"
            onClick={() =>
              downloadCsv(
                "instances.csv",
                Object.keys(exportRows[0] ?? { lexicalPath: "" }),
                exportRows,
              )
            }
            className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-100"
          >
            Export CSV
          </button>
          <RescanButton />
        </div>
      </header>

      {instancesQuery.data.scanId === null ? (
        <EmptyScanState subject="Every real skill directory, link and problem entry" />
      ) : (
        <>
          <div className="mt-3">
            <FilterBar
              filters={filters}
              onChange={setFilters}
              platformOptions={platformOptions}
              projectOptions={projectOptions}
              searchPlaceholder="Search path or skill name…"
            />
          </div>
          <div className="mt-3 flex min-h-0 flex-1 flex-col overflow-x-auto rounded-lg border border-zinc-200 bg-white">
            <div
              role="table"
              aria-label="All instances"
              className="flex min-h-0 min-w-[1120px] flex-1 flex-col"
            >
              <div
                role="row"
                className={`${GRID} shrink-0 border-b border-zinc-200 py-2 text-[11px] font-semibold text-zinc-500 uppercase`}
              >
                <span role="columnheader">Instance path</span>
                <span role="columnheader">Skill</span>
                <span role="columnheader">Link</span>
                <span role="columnheader" className="text-right">
                  Plat
                </span>
                <span role="columnheader">Access</span>
                <span role="columnheader">Content</span>
                <span role="columnheader">Status</span>
                <span role="columnheader">Modified</span>
                <span role="columnheader">
                  <span className="sr-only">Actions</span>
                </span>
              </div>
              {visible.length === 0 ? (
                <p className="p-4 text-sm text-zinc-500">No instances match the current filters.</p>
              ) : (
                <VirtualList
                  items={visible}
                  rowHeight={46}
                  label="Instance rows"
                  renderRow={(row) => <InstanceRowView row={row} />}
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
