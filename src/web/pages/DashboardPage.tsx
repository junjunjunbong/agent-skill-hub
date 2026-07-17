import { EmptyScanState } from "../components/EmptyScanState.js";
import { RescanButton } from "../components/RescanButton.js";
import { useCurrentScanQuery } from "../features/inventory/useInventory.js";
import { usePlatformsQuery } from "../features/platforms/usePlatforms.js";
import { formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4">
      <div className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-1 text-2xl font-bold text-zinc-900">{value}</div>
      {hint !== undefined && <div className="mt-1 text-[11px] text-zinc-500">{hint}</div>}
    </div>
  );
}

export function DashboardPage() {
  const { data, isPending, isError, error } = usePlatformsQuery();
  const currentScan = useCurrentScanQuery();

  if (isPending || currentScan.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading platform registry…</p>;
  }
  if (isError || currentScan.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load dashboard: {(error ?? currentScan.error)?.message}
      </p>
    );
  }

  const detected = data.platforms.filter((p) => p.detection === "detected").length;
  const custom = data.platforms.filter((p) => p.category === "custom").length;
  const sharedRoots = data.scanRoots.filter((root) => root.platformIds.length > 1);
  const summary = currentScan.data?.summary ?? null;

  return (
    <div className="p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Dashboard</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            Local inventory for <code className="rounded bg-zinc-200 px-1">{data.homeDir}</code> on{" "}
            {data.os}
            {summary !== null && ` · scanned ${formatDate(summary.generatedAt)}`}
          </p>
        </div>
        {summary !== null && <RescanButton />}
      </header>

      <section
        aria-label="Inventory summary"
        className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
      >
        <StatTile
          label="Skills"
          value={summary === null ? "—" : String(summary.stats.variantCount)}
          hint={summary === null ? "run the first scan" : `${summary.stats.groupCount} name groups`}
        />
        <StatTile
          label="Instances"
          value={summary === null ? "—" : String(summary.stats.instanceCount)}
          hint={
            summary === null
              ? "run the first scan"
              : `${summary.stats.observationCount} observations`
          }
        />
        <StatTile
          label="Issues"
          value={summary === null ? "—" : String(summary.stats.issueCount)}
          hint="scan-time findings"
        />
        <StatTile
          label="Platforms"
          value={String(data.platforms.length)}
          hint={`${data.platforms.length - custom} built-in · ${custom} custom`}
        />
        <StatTile
          label="Detected"
          value={String(detected)}
          hint="config dir or skills root found"
        />
        <StatTile
          label="Projects"
          value={summary === null ? "—" : String(summary.projects.length)}
          hint="approved roots"
        />
        <StatTile
          label="Scan time"
          value={summary === null ? "—" : `${summary.stats.durationMs} ms`}
          hint={summary === null ? "no snapshot" : `${summary.stats.rootsScanned} roots scanned`}
        />
      </section>

      {summary === null ? (
        <EmptyScanState subject="Your skill inventory" />
      ) : (
        <section aria-label="Inventory shortcuts" className="mt-4 grid gap-3 sm:grid-cols-3">
          <a
            href={hrefTo(["skills"])}
            className="rounded-lg border border-zinc-200 bg-white p-4 hover:border-indigo-300 hover:bg-indigo-50/30"
          >
            <span className="text-sm font-bold">Browse all skills</span>
            <span className="mt-1 block text-[12px] text-zinc-500">
              Search and filter {summary.stats.variantCount} content variants.
            </span>
          </a>
          <a
            href={hrefTo(["instances"])}
            className="rounded-lg border border-zinc-200 bg-white p-4 hover:border-indigo-300 hover:bg-indigo-50/30"
          >
            <span className="text-sm font-bold">Inspect every instance</span>
            <span className="mt-1 block text-[12px] text-zinc-500">
              Open each real directory, link, path and file tree.
            </span>
          </a>
          <a
            href={hrefTo(["projects"])}
            className="rounded-lg border border-zinc-200 bg-white p-4 hover:border-indigo-300 hover:bg-indigo-50/30"
          >
            <span className="text-sm font-bold">Manage project roots</span>
            <span className="mt-1 block text-[12px] text-zinc-500">
              {summary.projects.length} projects included in this snapshot.
            </span>
          </a>
        </section>
      )}

      <section aria-label="Shared roots" className="mt-6">
        <h3 className="text-sm font-bold">Shared roots (deduplicated)</h3>
        <p className="mt-0.5 text-[12px] text-zinc-500">
          These directories are read by multiple platforms. Each is scanned once and observed many
          times — never duplicated per platform.
        </p>
        <div className="mt-2 overflow-x-auto rounded-lg border border-zinc-200 bg-white">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-zinc-200 text-[11px] text-zinc-500 uppercase">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Path
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Source
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Status
                </th>
                <th scope="col" className="px-3 py-2 font-semibold">
                  Observed by
                </th>
              </tr>
            </thead>
            <tbody>
              {sharedRoots.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-3 text-zinc-500">
                    No shared roots on this machine yet.
                  </td>
                </tr>
              ) : (
                sharedRoots.map((root) => (
                  <tr key={root.rootId} className="border-b border-zinc-100 last:border-0">
                    <td
                      className="max-w-md truncate px-3 py-2 font-mono text-[12px]"
                      title={root.path}
                    >
                      {root.path}
                    </td>
                    <td className="px-3 py-2">{root.sourceLabel ?? "—"}</td>
                    <td className="px-3 py-2">{root.status}</td>
                    <td className="px-3 py-2">
                      {root.platformIds.length} platforms
                      <span className="block text-[11px] text-zinc-500">
                        {root.platformIds.join(", ")}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
