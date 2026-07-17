import { usePlatformsQuery } from "../features/platforms/usePlatforms.js";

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

  const detected = data.platforms.filter((p) => p.detection === "detected").length;
  const custom = data.platforms.filter((p) => p.category === "custom").length;
  const sharedRoots = data.scanRoots.filter((root) => root.platformIds.length > 1);

  return (
    <div className="p-6">
      <header>
        <h2 className="text-lg font-bold">Dashboard</h2>
        <p className="mt-0.5 text-[13px] text-zinc-500">
          Registry state for <code className="rounded bg-zinc-200 px-1">{data.homeDir}</code> on{" "}
          {data.os}
        </p>
      </header>

      <section aria-label="Registry summary" className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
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
          label="Unique scan roots"
          value={String(data.scanRoots.length)}
          hint="merged by real path"
        />
        <StatTile
          label="Shared roots"
          value={String(sharedRoots.length)}
          hint="one root, many platforms"
        />
      </section>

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
                    <td className="px-3 py-2 font-mono text-[12px]">{root.path}</td>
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
