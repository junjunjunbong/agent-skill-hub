import { useMemo, useState } from "react";
import type { ProjectDto } from "../../shared/contracts/scans.js";
import type { SkillInstanceDto } from "../../shared/contracts/skills.js";
import { HealthBadge } from "../components/InventoryBadges.js";
import { RescanButton } from "../components/RescanButton.js";
import { useCurrentScanQuery, useInstancesQuery } from "../features/inventory/useInventory.js";
import {
  useAddProject,
  useProjectsQuery,
  useRemoveProject,
} from "../features/projects/useProjects.js";
import { formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

interface ProjectStats {
  instanceCount: number;
  skillCount: number;
  problemCount: number;
  worstSeverity: "error" | "warning" | "info" | null;
}

function statsForProject(projectId: string, instances: readonly SkillInstanceDto[]): ProjectStats {
  const own = instances.filter((instance) => instance.projectId === projectId);
  let worstSeverity: ProjectStats["worstSeverity"] = null;
  let problemCount = 0;
  for (const instance of own) {
    if (instance.issues.length > 0) {
      problemCount += 1;
    }
    if (instance.issues.some((issue) => issue.severity === "error")) {
      worstSeverity = "error";
    } else if (
      worstSeverity !== "error" &&
      instance.issues.some((issue) => issue.severity === "warning")
    ) {
      worstSeverity = "warning";
    } else if (worstSeverity === null && instance.issues.length > 0) {
      worstSeverity = "info";
    }
  }
  return {
    instanceCount: own.length,
    skillCount: new Set(own.map((instance) => instance.variantId)).size,
    problemCount,
    worstSeverity,
  };
}

function ProjectCard({
  project,
  stats,
  removing,
  onRemove,
}: {
  project: ProjectDto;
  stats: ProjectStats;
  removing: boolean;
  onRemove: () => void;
}) {
  return (
    <article className="rounded-lg border border-zinc-200 bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-bold">
            <a href={hrefTo(["projects", project.id])} className="hover:underline">
              {project.name}
            </a>
          </h3>
          <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500" title={project.path}>
            {project.path}
          </p>
        </div>
        <span
          className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] font-medium ${
            project.exists
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {project.exists ? "available" : "missing"}
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded bg-zinc-50 px-2 py-2">
          <dt className="text-[10px] font-semibold text-zinc-500 uppercase">Skills</dt>
          <dd className="mt-0.5 text-sm font-bold">{stats.skillCount}</dd>
        </div>
        <div className="rounded bg-zinc-50 px-2 py-2">
          <dt className="text-[10px] font-semibold text-zinc-500 uppercase">Instances</dt>
          <dd className="mt-0.5 text-sm font-bold">{stats.instanceCount}</dd>
        </div>
        <div className="rounded bg-zinc-50 px-2 py-2">
          <dt className="text-[10px] font-semibold text-zinc-500 uppercase">Problems</dt>
          <dd className="mt-0.5 flex justify-center">
            <HealthBadge severity={stats.worstSeverity} count={stats.problemCount} />
          </dd>
        </div>
      </dl>

      <div className="mt-3 flex items-center justify-between gap-2">
        <a
          href={hrefTo(["projects", project.id])}
          className="text-[12px] font-semibold text-indigo-700 underline"
        >
          View project
        </a>
        <button
          type="button"
          onClick={onRemove}
          disabled={removing}
          className="rounded border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {removing ? "Removing…" : "Remove"}
        </button>
      </div>
    </article>
  );
}

export function ProjectsPage() {
  const projectsQuery = useProjectsQuery();
  const instancesQuery = useInstancesQuery();
  const currentScan = useCurrentScanQuery();
  const addProject = useAddProject();
  const removeProject = useRemoveProject();
  const [path, setPath] = useState("");

  const statsByProject = useMemo(() => {
    const map = new Map<string, ProjectStats>();
    for (const project of projectsQuery.data?.projects ?? []) {
      map.set(project.id, statsForProject(project.id, instancesQuery.data?.instances ?? []));
    }
    return map;
  }, [projectsQuery.data, instancesQuery.data]);

  if (projectsQuery.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading projects…</p>;
  }
  if (projectsQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load projects: {projectsQuery.error.message}
      </p>
    );
  }

  return (
    <div className="p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Projects</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            {projectsQuery.data.projects.length} approved project roots
            {currentScan.data !== null && currentScan.data !== undefined
              ? ` · scanned ${formatDate(currentScan.data.summary.generatedAt)}`
              : " · no scan yet"}
          </p>
        </div>
        <RescanButton />
      </header>

      <form
        className="mt-4 flex flex-wrap items-end gap-2 rounded-lg border border-zinc-200 bg-white p-4"
        onSubmit={(event) => {
          event.preventDefault();
          addProject.mutate(path.trim(), { onSuccess: () => setPath("") });
        }}
      >
        <label className="min-w-[260px] flex-1 text-[12px] font-medium text-zinc-600">
          Absolute project directory
          <input
            required
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/absolute/path/to/project"
            className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 font-mono text-[12px]"
          />
        </label>
        <button
          type="submit"
          disabled={addProject.isPending || path.trim() === ""}
          className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
        >
          {addProject.isPending ? "Adding…" : "Add project"}
        </button>
        {addProject.isError && (
          <p role="alert" className="w-full text-[12px] text-red-700">
            {addProject.error.message}
          </p>
        )}
        <p className="w-full text-[11px] text-zinc-500">
          Adding a directory approves it for scanning. Run Rescan after adding or removing a project
          to refresh its inventory.
        </p>
      </form>

      {instancesQuery.isError && (
        <p role="alert" className="mt-3 text-[12px] text-red-700">
          Project inventory counts are unavailable: {instancesQuery.error.message}
        </p>
      )}
      {removeProject.isError && (
        <p role="alert" className="mt-3 text-[12px] text-red-700">
          Could not remove project: {removeProject.error.message}
        </p>
      )}

      {projectsQuery.data.projects.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center">
          <h3 className="text-sm font-bold text-zinc-800">No approved projects</h3>
          <p className="mt-1 text-[13px] text-zinc-500">
            Add an absolute directory above to discover project-local agent skills.
          </p>
        </div>
      ) : (
        <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {projectsQuery.data.projects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              stats={
                statsByProject.get(project.id) ?? {
                  instanceCount: 0,
                  skillCount: 0,
                  problemCount: 0,
                  worstSeverity: null,
                }
              }
              removing={removeProject.isPending && removeProject.variables === project.id}
              onRemove={() => removeProject.mutate(project.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
