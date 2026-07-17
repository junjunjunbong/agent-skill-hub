import { useMemo, useState } from "react";
import type { PlatformDto } from "../../shared/contracts/platforms.js";
import type { InstancesResponse } from "../../shared/contracts/scans.js";
import {
  useCreateCustomPlatform,
  useDeleteCustomPlatform,
  usePlatformsQuery,
} from "../features/platforms/usePlatforms.js";
import { CategoryBadge, DetectionBadge, RootStatusBadge } from "../components/StatusBadge.js";
import { useInstancesQuery } from "../features/inventory/useInventory.js";
import { formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

interface PlatformInventoryStats {
  globalCount: number;
  projectCount: number;
  sharedCount: number;
  readOnlyCount: number;
  problemCount: number;
}

const EMPTY_STATS: PlatformInventoryStats = {
  globalCount: 0,
  projectCount: 0,
  sharedCount: 0,
  readOnlyCount: 0,
  problemCount: 0,
};

function buildPlatformStats(inventory: InstancesResponse | undefined) {
  const stats = new Map<string, PlatformInventoryStats>();
  if (inventory === undefined) {
    return stats;
  }
  const instanceById = new Map(inventory.instances.map((instance) => [instance.id, instance]));
  const seen = new Map<string, Set<string>>();
  for (const observation of inventory.observations) {
    const instance = instanceById.get(observation.instanceId);
    if (instance === undefined) {
      continue;
    }
    let platformSeen = seen.get(observation.platformId);
    if (platformSeen === undefined) {
      platformSeen = new Set();
      seen.set(observation.platformId, platformSeen);
    }
    if (platformSeen.has(instance.id)) {
      continue;
    }
    platformSeen.add(instance.id);
    const current = stats.get(observation.platformId) ?? { ...EMPTY_STATS };
    if (instance.scope === "project") {
      current.projectCount += 1;
    } else {
      current.globalCount += 1;
    }
    if (observation.sourceKind === "shared") {
      current.sharedCount += 1;
    }
    if (instance.readOnly || observation.readOnly) {
      current.readOnlyCount += 1;
    }
    if (instance.issues.length > 0) {
      current.problemCount += 1;
    }
    stats.set(observation.platformId, current);
  }
  return stats;
}

function PlatformCard({
  platform,
  stats,
  scannedAt,
  onDelete,
  deleting,
}: {
  platform: PlatformDto;
  stats: PlatformInventoryStats;
  scannedAt: string | null;
  onDelete: (id: string) => void;
  deleting: boolean;
}) {
  return (
    <article
      aria-label={`Platform ${platform.displayName}`}
      className="rounded-lg border border-zinc-200 bg-white p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold">
            <a href={hrefTo(["platforms", platform.id])} className="hover:underline">
              {platform.displayName}
            </a>
          </h3>
          <p className="font-mono text-[11px] text-zinc-500">{platform.id}</p>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-1">
          <CategoryBadge category={platform.category} />
          <DetectionBadge detection={platform.detection} />
        </div>
      </div>

      <ul className="mt-3 space-y-1.5">
        {platform.globalRoots.length === 0 ? (
          <li className="text-[12px] text-zinc-500">No global root candidates for this OS.</li>
        ) : (
          platform.globalRoots.map((root) => (
            <li key={root.rootId + root.template} className="text-[12px]">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded bg-zinc-100 px-1.5 py-0.5 text-[11px]">
                  {root.template}
                </code>
                <RootStatusBadge status={root.status} />
              </div>
              {(root.sharedWithPlatformIds.length > 0 ||
                (root.skillDirCount !== null && root.skillDirCount > 0)) && (
                <div className="mt-0.5 pl-1 text-[11px] text-zinc-500">
                  {root.skillDirCount !== null && root.skillDirCount > 0 && (
                    <span>{root.skillDirCount} skill dirs</span>
                  )}
                  {root.skillDirCount !== null &&
                    root.skillDirCount > 0 &&
                    root.sharedWithPlatformIds.length > 0 && <span> · </span>}
                  {root.sharedWithPlatformIds.length > 0 && (
                    <span title={root.sharedWithPlatformIds.join(", ")}>
                      shared with {root.sharedWithPlatformIds.length} platforms
                    </span>
                  )}
                </div>
              )}
            </li>
          ))
        )}
      </ul>

      {platform.projectRootPatterns.length > 0 && (
        <p className="mt-2 text-[11px] text-zinc-500">
          Project: {platform.projectRootPatterns.join(" · ")}
        </p>
      )}

      <dl className="mt-3 grid grid-cols-3 gap-1.5 text-center">
        {[
          ["Global", stats.globalCount],
          ["Project", stats.projectCount],
          ["Shared", stats.sharedCount],
          ["Read-only", stats.readOnlyCount],
          ["Problems", stats.problemCount],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded bg-zinc-50 px-1.5 py-1.5">
            <dt className="text-[9px] font-semibold text-zinc-500 uppercase">{label}</dt>
            <dd className="text-[12px] font-bold tabular-nums">{value}</dd>
          </div>
        ))}
        <div className="rounded bg-zinc-50 px-1.5 py-1.5">
          <dt className="text-[9px] font-semibold text-zinc-500 uppercase">Last scan</dt>
          <dd className="truncate text-[10px] font-medium" title={formatDate(scannedAt)}>
            {scannedAt === null ? "never" : formatDate(scannedAt)}
          </dd>
        </div>
      </dl>

      <a
        href={hrefTo(["platforms", platform.id])}
        className="mt-3 inline-block text-[12px] font-semibold text-indigo-700 underline"
      >
        View platform
      </a>

      {!platform.builtin && (
        <button
          type="button"
          onClick={() => onDelete(platform.id)}
          disabled={deleting}
          className="mt-3 rounded border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {deleting ? "Deleting…" : "Delete custom platform"}
        </button>
      )}
    </article>
  );
}

function AddCustomPlatformForm() {
  const create = useCreateCustomPlatform();
  const [id, setId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [globalPath, setGlobalPath] = useState("$HOME/.my-agent/skills");
  const [projectPattern, setProjectPattern] = useState(".my-agent/skills");

  return (
    <details className="rounded-lg border border-dashed border-zinc-300 bg-white">
      <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold text-zinc-700">
        Add custom platform
      </summary>
      <form
        className="grid gap-3 border-t border-zinc-200 px-4 py-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate(
            {
              id: id.trim(),
              displayName: displayName.trim(),
              globalRootCandidates:
                globalPath.trim() === ""
                  ? []
                  : [
                      {
                        path: globalPath.trim(),
                        os: ["darwin", "linux", "win32"],
                        priority: 100,
                      },
                    ],
              projectRootPatterns: projectPattern.trim() === "" ? [] : [projectPattern.trim()],
            },
            {
              onSuccess: () => {
                setId("");
                setDisplayName("");
              },
            },
          );
        }}
      >
        <label className="text-[12px] font-medium text-zinc-600">
          Platform id (kebab-case)
          <input
            required
            value={id}
            onChange={(event) => setId(event.target.value)}
            placeholder="my-agent"
            className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 font-mono text-[12px]"
          />
        </label>
        <label className="text-[12px] font-medium text-zinc-600">
          Display name
          <input
            required
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder="My Agent"
            className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 text-[12px]"
          />
        </label>
        <label className="text-[12px] font-medium text-zinc-600">
          Global skills path ($HOME-rooted)
          <input
            value={globalPath}
            onChange={(event) => setGlobalPath(event.target.value)}
            className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 font-mono text-[12px]"
          />
        </label>
        <label className="text-[12px] font-medium text-zinc-600">
          Project pattern (relative)
          <input
            value={projectPattern}
            onChange={(event) => setProjectPattern(event.target.value)}
            className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 font-mono text-[12px]"
          />
        </label>
        <div className="sm:col-span-2">
          <button
            type="submit"
            disabled={create.isPending}
            className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {create.isPending ? "Adding…" : "Add platform"}
          </button>
          {create.isError && (
            <span role="alert" className="ml-3 text-[12px] text-red-700">
              {create.error.message}
            </span>
          )}
        </div>
      </form>
    </details>
  );
}

type Filter = "all" | "detected" | "custom";

export function PlatformsPage() {
  const { data, isPending, isError, error } = usePlatformsQuery();
  const instancesQuery = useInstancesQuery();
  const deleteCustom = useDeleteCustomPlatform();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const visible = useMemo(() => {
    if (data === undefined) {
      return [];
    }
    const needle = search.trim().toLowerCase();
    return data.platforms.filter((platform) => {
      if (filter === "detected" && platform.detection !== "detected") {
        return false;
      }
      if (filter === "custom" && platform.category !== "custom") {
        return false;
      }
      if (needle === "") {
        return true;
      }
      return platform.id.includes(needle) || platform.displayName.toLowerCase().includes(needle);
    });
  }, [data, search, filter]);
  const statsByPlatform = useMemo(
    () => buildPlatformStats(instancesQuery.data),
    [instancesQuery.data],
  );

  if (isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading platform registry…</p>;
  }
  if (isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load platforms: {error.message}
      </p>
    );
  }

  return (
    <div className="p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Platforms</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {data.platforms.length} platforms registered · showing {visible.length}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-[12px] text-zinc-600">
            <span className="sr-only">Search platforms</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search platforms…"
              className="w-56 rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            />
          </label>
          <label className="text-[12px] text-zinc-600">
            <span className="sr-only">Filter platforms</span>
            <select
              value={filter}
              onChange={(event) => setFilter(event.target.value as Filter)}
              className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            >
              <option value="all">All</option>
              <option value="detected">Detected only</option>
              <option value="custom">Custom only</option>
            </select>
          </label>
        </div>
      </header>

      <div className="mt-4">
        <AddCustomPlatformForm />
      </div>

      {instancesQuery.isError && (
        <p role="alert" className="mt-3 text-[12px] text-red-700">
          Platform inventory counts are unavailable: {instancesQuery.error.message}
        </p>
      )}

      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {visible.map((platform) => (
          <PlatformCard
            key={platform.id}
            platform={platform}
            stats={statsByPlatform.get(platform.id) ?? EMPTY_STATS}
            scannedAt={instancesQuery.data?.generatedAt ?? null}
            onDelete={(platformId) => deleteCustom.mutate(platformId)}
            deleting={deleteCustom.isPending && deleteCustom.variables === platform.id}
          />
        ))}
      </div>
      {visible.length === 0 && (
        <p className="mt-6 text-sm text-zinc-500">No platforms match the current filter.</p>
      )}
    </div>
  );
}
