import { useState } from "react";
import type { ApprovedRootDto } from "../../shared/contracts/approved-roots.js";
import { RescanButton } from "../components/RescanButton.js";
import {
  useAddApprovedRoot,
  useApprovedRootsQuery,
  useRemoveApprovedRoot,
} from "../features/settings/useApprovedRoots.js";
import { useProjectsQuery } from "../features/projects/useProjects.js";
import { formatDate } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

function ApprovedRootRow({
  root,
  removing,
  onRemove,
}: {
  root: ApprovedRootDto;
  removing: boolean;
  onRemove: () => void;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-200 bg-white px-3 py-2">
      <div className="min-w-0">
        <p className="truncate font-mono text-[12px]" title={root.path}>
          {root.path}
        </p>
        <p className="mt-0.5 text-[11px] text-zinc-500">
          approved {formatDate(root.addedAt)}
          {root.realPath !== null && root.realPath !== root.path ? (
            <>
              {" · resolves to "}
              <span className="font-mono">{root.realPath}</span>
            </>
          ) : null}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span
          className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
            root.exists
              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
              : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {root.exists ? "available" : "missing"}
        </span>
        <button
          type="button"
          onClick={onRemove}
          disabled={removing}
          className="rounded border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {removing ? "Removing…" : "Remove"}
        </button>
      </div>
    </li>
  );
}

export function SettingsPage() {
  const rootsQuery = useApprovedRootsQuery();
  const projectsQuery = useProjectsQuery();
  const addRoot = useAddApprovedRoot();
  const removeRoot = useRemoveApprovedRoot();
  const [path, setPath] = useState("");

  if (rootsQuery.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading settings…</p>;
  }
  if (rootsQuery.isError) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load settings: {rootsQuery.error.message}
      </p>
    );
  }
  const roots = rootsQuery.data.roots;

  return (
    <div className="p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Settings</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            Filesystem boundaries this app may scan and read.
          </p>
        </div>
        <RescanButton />
      </header>

      <section className="mt-4 rounded-lg border border-zinc-200 bg-white p-4">
        <h3 className="text-sm font-bold">Always-approved boundaries</h3>
        <ul className="mt-2 space-y-1 text-[13px] text-zinc-600">
          <li>
            Your home directory — platform skill roots under it are discovered automatically.
          </li>
          <li>
            <a href={hrefTo(["projects"])} className="text-indigo-700 underline">
              Approved projects
            </a>
            {` — ${(projectsQuery.data?.projects ?? []).length} registered; each approval covers that directory.`}
          </li>
        </ul>
      </section>

      <section className="mt-4 rounded-lg border border-zinc-200 bg-white p-4">
        <h3 className="text-sm font-bold" id="approved-roots-heading">
          Approved extra roots
        </h3>
        <p className="mt-1 max-w-3xl text-[13px] text-zinc-600">
          Directories outside your home and projects that this app may scan and read — for example
          a shared skills directory that platform roots link into. Approving a root is the only
          place a raw path is accepted; content reads still re-check this boundary on every
          request. Removing a root blocks reads immediately and drops its skills on the next
          rescan.
        </p>

        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            addRoot.mutate(path.trim(), { onSuccess: () => setPath("") });
          }}
        >
          <label className="min-w-[260px] flex-1 text-[12px] font-medium text-zinc-600">
            Absolute directory to approve
            <input
              required
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/absolute/path/to/shared-skills"
              className="mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 font-mono text-[12px]"
            />
          </label>
          <button
            type="submit"
            disabled={addRoot.isPending || path.trim() === ""}
            className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {addRoot.isPending ? "Approving…" : "Approve root"}
          </button>
          {addRoot.isError && (
            <p role="alert" className="w-full text-[12px] text-red-700">
              {addRoot.error.message}
            </p>
          )}
        </form>

        {removeRoot.isError && (
          <p role="alert" className="mt-3 text-[12px] text-red-700">
            Could not remove approved root: {removeRoot.error.message}
          </p>
        )}

        {roots.length === 0 ? (
          <p className="mt-4 rounded border border-dashed border-zinc-300 px-4 py-6 text-center text-[13px] text-zinc-500">
            No extra roots approved. Skills behind symlinks that leave your home directory stay
            unread until their target directory is approved here.
          </p>
        ) : (
          <ul aria-labelledby="approved-roots-heading" className="mt-4 space-y-2">
            {roots.map((root) => (
              <ApprovedRootRow
                key={root.id}
                root={root}
                removing={removeRoot.isPending && removeRoot.variables === root.id}
                onRemove={() => removeRoot.mutate(root.id)}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
