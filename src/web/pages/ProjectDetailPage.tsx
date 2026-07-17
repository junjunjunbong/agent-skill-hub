import { useMemo } from "react";
import { HealthBadge, LinkTypeBadge, PlatformChips } from "../components/InventoryBadges.js";
import { RescanButton } from "../components/RescanButton.js";
import { RootStatusBadge } from "../components/StatusBadge.js";
import { buildInstanceRows } from "../features/inventory/joins.js";
import {
  useCurrentScanQuery,
  useInstancesQuery,
  useSkillVariantsQuery,
} from "../features/inventory/useInventory.js";
import { useProjectsQuery } from "../features/projects/useProjects.js";
import { copyToClipboard, formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

export function ProjectDetailPage({ projectId }: { projectId: string }) {
  const projectsQuery = useProjectsQuery();
  const currentScan = useCurrentScanQuery();
  const variantsQuery = useSkillVariantsQuery();
  const instancesQuery = useInstancesQuery();

  const rows = useMemo(() => {
    if (variantsQuery.data === undefined || instancesQuery.data === undefined) {
      return [];
    }
    return buildInstanceRows(
      variantsQuery.data.variants,
      instancesQuery.data.instances,
      instancesQuery.data.observations,
    ).filter((row) => row.instance.projectId === projectId);
  }, [variantsQuery.data, instancesQuery.data, projectId]);

  if (
    projectsQuery.isPending ||
    currentScan.isPending ||
    variantsQuery.isPending ||
    instancesQuery.isPending
  ) {
    return <p className="p-6 text-sm text-zinc-500">Loading project…</p>;
  }
  const error =
    projectsQuery.error ?? currentScan.error ?? variantsQuery.error ?? instancesQuery.error;
  if (error !== null) {
    return (
      <div className="p-6">
        <p role="alert" className="text-sm text-red-700">
          Failed to load project: {error.message}
        </p>
        <a
          href={hrefTo(["projects"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to Projects
        </a>
      </div>
    );
  }

  const project = projectsQuery.data?.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) {
    return (
      <div className="p-6">
        <p role="alert" className="text-sm text-red-700">
          Unknown or removed project.
        </p>
        <a
          href={hrefTo(["projects"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to Projects
        </a>
      </div>
    );
  }

  const roots = (currentScan.data?.summary.roots ?? []).filter(
    (root) => root.projectId === projectId,
  );
  const platformIds = [...new Set(rows.flatMap((row) => row.platformIds))].sort();
  const issueCount = rows.reduce((sum, row) => sum + row.instance.issues.length, 0);
  const worst = rows.some((row) => row.worstSeverity === "error")
    ? ("error" as const)
    : rows.some((row) => row.worstSeverity === "warning")
      ? ("warning" as const)
      : rows.some((row) => row.worstSeverity === "info")
        ? ("info" as const)
        : null;

  return (
    <div className="p-4 sm:p-6">
      <nav className="text-[12px]">
        <a href={hrefTo(["projects"])} className="text-indigo-700 underline">
          Projects
        </a>
        <span className="text-zinc-400"> / </span>
        <span className="text-zinc-600">{project.name}</span>
      </nav>

      <header className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-bold">{project.name}</h2>
          <p className="mt-1 flex items-center gap-2">
            <code className="min-w-0 truncate rounded bg-zinc-200 px-1.5 py-0.5 font-mono text-[12px]">
              {project.path}
            </code>
            <button
              type="button"
              onClick={() => void copyToClipboard(project.path)}
              aria-label="Copy project path"
              className="shrink-0 rounded border border-zinc-300 bg-white px-2 py-0.5 text-[11px] text-zinc-600 hover:bg-zinc-50"
            >
              ⧉ copy
            </button>
          </p>
        </div>
        <RescanButton />
      </header>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-zinc-600">
        <span>{new Set(rows.map((row) => row.instance.variantId)).size} skills</span>
        <span>· {rows.length} instances</span>
        <span>· {roots.length} roots</span>
        <span>· </span>
        <HealthBadge severity={worst} count={issueCount} />
        <PlatformChips platformIds={platformIds} max={5} />
        {currentScan.data != null && (
          <span>· scanned {formatDate(currentScan.data.summary.generatedAt)}</span>
        )}
      </div>
      <p className="mt-2 text-[12px]">
        <a href={hrefTo(["skills"], { project: projectId })} className="text-indigo-700 underline">
          View in All Skills
        </a>
        <span className="text-zinc-400"> · </span>
        <a
          href={hrefTo(["instances"], { project: projectId })}
          className="text-indigo-700 underline"
        >
          View in All Instances
        </a>
      </p>

      <section aria-label="Project scan roots" className="mt-5">
        <h3 className="text-sm font-bold text-zinc-800">Scan roots ({roots.length})</h3>
        <div className="mt-2 rounded-lg border border-zinc-200 bg-white">
          {roots.length === 0 ? (
            <p className="px-4 py-3 text-[13px] text-zinc-500">
              This project has not been included in a completed scan yet.
            </p>
          ) : (
            <ul className="divide-y divide-zinc-100">
              {roots.map((root) => (
                <li key={root.rootId} className="flex flex-wrap items-center gap-2 px-4 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[12px]">{root.path}</code>
                  <span className="text-[11px] text-zinc-500">
                    {root.instanceCount} instances · {root.platformIds.length} platforms
                  </span>
                  <RootStatusBadge status={root.status} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section aria-label="Project skill instances" className="mt-5">
        <h3 className="text-sm font-bold text-zinc-800">Instances ({rows.length})</h3>
        <div className="mt-2 overflow-x-auto rounded-lg border border-zinc-200 bg-white">
          {rows.length === 0 ? (
            <p className="px-4 py-3 text-[13px] text-zinc-500">
              No project-local skill instances were found in the last scan.
            </p>
          ) : (
            <table className="w-full min-w-[720px] text-left text-[13px]">
              <thead className="border-b border-zinc-200 text-[11px] text-zinc-500 uppercase">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Skill
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Path
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Platforms
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Link
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.instance.id} className="border-b border-zinc-100 last:border-0">
                    <td className="px-3 py-2 font-medium">
                      <a
                        href={hrefTo(["instances", row.instance.id])}
                        className="text-indigo-700 underline"
                      >
                        {row.skillName}
                      </a>
                    </td>
                    <td className="max-w-sm truncate px-3 py-2 font-mono text-[11px] text-zinc-600">
                      {row.instance.lexicalPath}
                    </td>
                    <td className="px-3 py-2">
                      <PlatformChips platformIds={row.platformIds} />
                    </td>
                    <td className="px-3 py-2">
                      <LinkTypeBadge linkType={row.instance.linkType} />
                    </td>
                    <td className="px-3 py-2">
                      <HealthBadge
                        severity={row.worstSeverity}
                        count={row.instance.issues.length}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
