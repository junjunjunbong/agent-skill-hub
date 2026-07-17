import type { InventoryFilters } from "../features/inventory/joins.js";

export interface FilterOption {
  value: string;
  label: string;
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: FilterOption[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="text-[12px] text-zinc-600">
      <span className="sr-only">{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="max-w-40 rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
      >
        <option value="">{label}: all</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Shared filter controls for the inventory tables (plan §6.2): search,
 * platform, scope, project, status, link type, source type — all combine.
 */
export function FilterBar({
  filters,
  onChange,
  platformOptions,
  projectOptions,
  searchPlaceholder,
}: {
  filters: InventoryFilters;
  onChange: (next: InventoryFilters) => void;
  platformOptions: FilterOption[];
  projectOptions: FilterOption[];
  searchPlaceholder: string;
}) {
  const set = (patch: Partial<InventoryFilters>) => onChange({ ...filters, ...patch });
  const active =
    filters.search !== "" ||
    filters.platformId !== "" ||
    filters.scope !== "" ||
    filters.projectId !== "" ||
    filters.status !== "" ||
    filters.linkType !== "" ||
    filters.sourceKind !== "";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="text-[12px] text-zinc-600">
        <span className="sr-only">Search</span>
        <input
          type="search"
          value={filters.search}
          onChange={(event) => set({ search: event.target.value })}
          placeholder={searchPlaceholder}
          className="w-52 rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
        />
      </label>
      <FilterSelect
        label="Platform"
        value={filters.platformId}
        options={platformOptions}
        onChange={(value) => set({ platformId: value })}
      />
      <FilterSelect
        label="Scope"
        value={filters.scope}
        options={[
          { value: "global", label: "global" },
          { value: "project", label: "project" },
          { value: "plugin", label: "plugin" },
          { value: "custom", label: "custom" },
        ]}
        onChange={(value) => set({ scope: value as InventoryFilters["scope"] })}
      />
      <FilterSelect
        label="Project"
        value={filters.projectId}
        options={projectOptions}
        onChange={(value) => set({ projectId: value })}
      />
      <FilterSelect
        label="Status"
        value={filters.status}
        options={[
          { value: "ok", label: "ok (no issues)" },
          { value: "error", label: "error" },
          { value: "warning", label: "warning" },
          { value: "info", label: "info" },
        ]}
        onChange={(value) => set({ status: value as InventoryFilters["status"] })}
      />
      <FilterSelect
        label="Link type"
        value={filters.linkType}
        options={[
          { value: "directory", label: "directory" },
          { value: "symlink", label: "symlink" },
          { value: "junction", label: "junction" },
          { value: "file", label: "file" },
          { value: "unknown", label: "unknown" },
        ]}
        onChange={(value) => set({ linkType: value as InventoryFilters["linkType"] })}
      />
      <FilterSelect
        label="Source"
        value={filters.sourceKind}
        options={[
          { value: "native", label: "native" },
          { value: "shared", label: "shared" },
          { value: "plugin", label: "plugin" },
          { value: "compatibility", label: "compatibility" },
          { value: "custom", label: "custom" },
        ]}
        onChange={(value) => set({ sourceKind: value as InventoryFilters["sourceKind"] })}
      />
      {active && (
        <button
          type="button"
          onClick={() =>
            onChange({
              search: "",
              platformId: "",
              scope: "",
              projectId: "",
              status: "",
              linkType: "",
              sourceKind: "",
            })
          }
          className="rounded border border-zinc-300 px-2 py-1.5 text-[12px] text-zinc-600 hover:bg-zinc-100"
        >
          Clear filters
        </button>
      )}
    </div>
  );
}
