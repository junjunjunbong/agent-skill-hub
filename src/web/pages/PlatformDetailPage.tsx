import { useMemo } from "react";
import type { SnapshotRootDto } from "../../shared/contracts/scans.js";
import { HealthBadge, LinkTypeBadge } from "../components/InventoryBadges.js";
import { CategoryBadge, DetectionBadge, RootStatusBadge } from "../components/StatusBadge.js";
import { buildInstanceRows, type InstanceRow } from "../features/inventory/joins.js";
import {
  useCurrentScanQuery,
  useInstancesQuery,
  useSkillVariantsQuery,
} from "../features/inventory/useInventory.js";
import { usePlatformDetailQuery } from "../features/platforms/usePlatforms.js";
import { formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

function RootSection({ root, rows }: { root: SnapshotRootDto; rows: InstanceRow[] }) {
  return (
    <section
      aria-label={`Root ${root.path}`}
      className="mt-3 rounded-lg border border-zinc-200 bg-white"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-zinc-100 px-4 py-2.5">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-800">
          {root.path}
        </code>
        <RootStatusBadge status={root.status} />
        <span className="text-[11px] text-zinc-500">
          {root.scope}
          {root.sourceLabel !== null && ` · ${root.sourceLabel}`}
          {root.platformIds.length > 1 && ` · shared by ${root.platformIds.length} platforms`}
        </span>
      </header>
      {rows.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-zinc-500">No skill instances in this root.</p>
      ) : (
        <ul className="divide-y divide-zinc-100">
          {rows.map((row) => (
            <li key={row.instance.id} className="flex flex-wrap items-center gap-2 px-4 py-2">
              <a
                href={hrefTo(["instances", row.instance.id])}
                className="min-w-0 flex-1 truncate text-[13px] font-medium text-indigo-700 underline"
              >
                {row.skillName}
              </a>
              <code className="hidden max-w-[40%] truncate font-mono text-[11px] text-zinc-500 md:inline">
                {row.instance.lexicalPath}
              </code>
              <LinkTypeBadge linkType={row.instance.linkType} />
              <HealthBadge severity={row.worstSeverity} count={row.instance.issues.length} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function PlatformDetailPage({ platformId }: { platformId: string }) {
  const platformQuery = usePlatformDetailQuery(platformId);
  const variantsQuery = useSkillVariantsQuery();
  const instancesQuery = useInstancesQuery();
  const currentScan = useCurrentScanQuery();

  const observedRows = useMemo(() => {
    if (variantsQuery.data === undefined || instancesQuery.data === undefined) {
      return new Map<string, InstanceRow[]>();
    }
    const rows = buildInstanceRows(
      variantsQuery.data.variants,
      instancesQuery.data.instances,
      instancesQuery.data.observations,
    );
    const rowById = new Map(rows.map((row) => [row.instance.id, row]));
    // rootId → rows this platform observes there.
    const byRoot = new Map<string, InstanceRow[]>();
    for (const observation of instancesQuery.data.observations) {
      if (observation.platformId !== platformId) {
        continue;
      }
      const row = rowById.get(observation.instanceId);
      if (row === undefined) {
        continue;
      }
      const list = byRoot.get(observation.rootId);
      if (list === undefined) {
        byRoot.set(observation.rootId, [row]);
      } else if (!list.includes(row)) {
        list.push(row);
      }
    }
    return byRoot;
  }, [variantsQuery.data, instancesQuery.data, platformId]);

  if (platformQuery.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading platform…</p>;
  }
  if (platformQuery.isError) {
    return (
      <div className="p-6">
        <p className="text-sm text-red-700" role="alert">
          {platformQuery.error.message}
        </p>
        <a
          href={hrefTo(["platforms"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to Platforms
        </a>
      </div>
    );
  }

  const { platform } = platformQuery.data;
  const snapshotRoots = (currentScan.data?.summary.roots ?? []).filter((root) =>
    root.platformIds.includes(platformId),
  );
  const observedInstanceIds = new Set(
    [...observedRows.values()].flat().map((row) => row.instance.id),
  );
  const observedAll = [...observedRows.values()].flat();
  const globalCount = observedAll.filter((row) => row.instance.scope === "global").length;
  const projectCount = observedAll.filter((row) => row.instance.scope === "project").length;
  const sharedCount = snapshotRoots.filter((root) => root.platformIds.length > 1).length;
  const problemCount = observedAll.filter((row) => row.instance.issues.length > 0).length;

  return (
    <div className="p-6">
      <nav className="text-[12px]">
        <a href={hrefTo(["platforms"])} className="text-indigo-700 underline">
          Platforms
        </a>
        <span className="text-zinc-400"> / </span>
        <span className="text-zinc-600">{platform.displayName}</span>
      </nav>

      <header className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">{platform.displayName}</h2>
          <p className="font-mono text-[12px] text-zinc-500">{platform.id}</p>
        </div>
        <div className="flex gap-1.5">
          <CategoryBadge category={platform.category} />
          <DetectionBadge detection={platform.detection} />
        </div>
      </header>

      <p className="mt-2 text-[13px] text-zinc-600">
        {observedInstanceIds.size} observed instances · {globalCount} global · {projectCount}{" "}
        project · {sharedCount} shared roots · {problemCount} with issues
        {currentScan.data != null &&
          ` · last scan ${formatDate(currentScan.data.summary.generatedAt)}`}
      </p>
      <p className="mt-1 text-[12px]">
        <a
          href={hrefTo(["instances"], { platform: platformId })}
          className="text-indigo-700 underline"
        >
          View in All Instances
        </a>
        <span className="text-zinc-400"> · </span>
        <a
          href={hrefTo(["skills"], { platform: platformId })}
          className="text-indigo-700 underline"
        >
          View in All Skills
        </a>
      </p>

      <section aria-label="Candidate paths" className="mt-5">
        <h3 className="text-sm font-bold text-zinc-800">Global root candidates</h3>
        <div className="mt-2 rounded-lg border border-zinc-200 bg-white px-4 py-2">
          <ul className="divide-y divide-zinc-100">
            {platform.globalRoots.length === 0 ? (
              <li className="py-2 text-[13px] text-zinc-500">No global candidates for this OS.</li>
            ) : (
              platform.globalRoots.map((root) => (
                <li key={root.rootId + root.template} className="flex items-center gap-2 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[12px]">
                    {root.template}
                  </code>
                  {root.skillDirCount !== null && root.skillDirCount > 0 && (
                    <span className="text-[11px] text-zinc-500">
                      {root.skillDirCount} skill dirs
                    </span>
                  )}
                  {root.sharedWithPlatformIds.length > 0 && (
                    <span
                      className="text-[11px] text-zinc-500"
                      title={root.sharedWithPlatformIds.join(", ")}
                    >
                      shared +{root.sharedWithPlatformIds.length}
                    </span>
                  )}
                  <RootStatusBadge status={root.status} />
                </li>
              ))
            )}
          </ul>
          {platform.projectRootPatterns.length > 0 && (
            <p className="border-t border-zinc-100 py-2 text-[12px] text-zinc-500">
              Project patterns: {platform.projectRootPatterns.join(" · ")}
            </p>
          )}
        </div>
      </section>

      <section aria-label="Scanned roots" className="mt-5">
        <h3 className="text-sm font-bold text-zinc-800">Scanned roots ({snapshotRoots.length})</h3>
        {currentScan.data == null ? (
          <p className="mt-2 text-[13px] text-zinc-500">
            No scan yet — run a scan to see instances per root.
          </p>
        ) : snapshotRoots.length === 0 ? (
          <p className="mt-2 text-[13px] text-zinc-500">
            No scan root of this platform exists on disk.
          </p>
        ) : (
          snapshotRoots.map((root) => (
            <RootSection
              key={`${root.scope}-${root.rootId}-${shortHash(root.projectId ?? "")}`}
              root={root}
              rows={observedRows.get(root.rootId) ?? []}
            />
          ))
        )}
      </section>
    </div>
  );
}
