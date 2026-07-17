import type { ReactNode } from "react";
import type { FileTreeEntry } from "../../shared/contracts/skills.js";
import {
  HealthBadge,
  IssueList,
  LinkTypeBadge,
  ScopeBadge,
} from "../components/InventoryBadges.js";
import { MarkdownView } from "../components/MarkdownView.js";
import {
  useInstanceDetailQuery,
  useInstanceTreeQuery,
  useSkillMdQuery,
} from "../features/inventory/useInventory.js";
import { copyToClipboard, formatBytes, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-5">
      <h3 className="text-sm font-bold text-zinc-800">{title}</h3>
      <div className="mt-2 rounded-lg border border-zinc-200 bg-white p-4">{children}</div>
    </section>
  );
}

function PathRow({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex items-center gap-2 py-1">
      <span className="w-28 shrink-0 text-[12px] font-semibold text-zinc-500">{label}</span>
      {value === null ? (
        <span className="text-[12px] text-zinc-400">—</span>
      ) : (
        <>
          <code className="min-w-0 flex-1 truncate rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[12px]">
            {value}
          </code>
          <button
            type="button"
            aria-label={`Copy ${label}`}
            onClick={() => void copyToClipboard(value)}
            className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100"
          >
            ⧉ copy
          </button>
        </>
      )}
    </div>
  );
}

const TREE_KIND_MARKERS: Record<FileTreeEntry["kind"], string> = {
  directory: "dir",
  file: "file",
  symlink: "link",
  other: "other",
};

function FileTree({ entries, truncated }: { entries: FileTreeEntry[]; truncated: boolean }) {
  if (entries.length === 0) {
    return <p className="text-[13px] text-zinc-500">No files collected.</p>;
  }
  return (
    <>
      <ul className="max-h-96 overflow-y-auto font-mono text-[12px] leading-6">
        {entries.map((entry) => {
          const depth = entry.path.split("/").length - 1;
          return (
            <li key={entry.path} className="flex items-center gap-2 whitespace-nowrap">
              <span style={{ paddingLeft: `${depth * 16}px` }} className="min-w-0 truncate">
                {entry.path.split("/").at(-1)}
              </span>
              <span className="rounded border border-zinc-200 bg-zinc-50 px-1 text-[10px] text-zinc-500">
                {TREE_KIND_MARKERS[entry.kind]}
              </span>
              {entry.sizeBytes !== null && (
                <span className="text-[11px] text-zinc-400">{formatBytes(entry.sizeBytes)}</span>
              )}
            </li>
          );
        })}
      </ul>
      {truncated && (
        <p className="mt-2 text-[12px] text-amber-700">
          Tree collection stopped at the 500-entry cap (plan §9.3); more files exist on disk.
        </p>
      )}
    </>
  );
}

export function InstancePage({ instanceId }: { instanceId: string }) {
  const detail = useInstanceDetailQuery(instanceId);
  const tree = useInstanceTreeQuery(instanceId);
  const hasSkillMd = detail.data?.instance.skillMdPath != null;
  const skillMd = useSkillMdQuery(hasSkillMd ? instanceId : null);

  if (detail.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading instance…</p>;
  }
  if (detail.isError) {
    return (
      <div className="p-6">
        <p className="text-sm text-red-700" role="alert">
          {detail.error.message}
        </p>
        <a
          href={hrefTo(["instances"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to All Instances
        </a>
      </div>
    );
  }

  const { instance, variant, observations } = detail.data;

  return (
    <div className="p-6">
      <nav className="text-[12px]">
        <a href={hrefTo(["instances"])} className="text-indigo-700 underline">
          All Instances
        </a>
        <span className="text-zinc-400"> / </span>
        <span className="text-zinc-600">{instance.lexicalPath.split("/").at(-1)}</span>
      </nav>

      <header className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">
            {variant !== null ? (
              <a href={hrefTo(["skills", variant.id])} className="hover:underline">
                {variant.name}
              </a>
            ) : (
              "(unknown skill)"
            )}
          </h2>
          <p className="mt-1 flex flex-wrap items-center gap-1.5">
            <LinkTypeBadge linkType={instance.linkType} />
            <ScopeBadge scope={instance.scope} />
            <span className="text-[12px] text-zinc-500">
              {instance.readOnly ? "read-only" : "writable"} · variant{" "}
              <a
                href={variant === null ? "#" : hrefTo(["skills", variant.id])}
                className="font-mono underline"
              >
                {shortHash(instance.variantId)}
              </a>
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={hrefTo(["prompts"], {
              variant: instance.variantId,
              instance: instance.id,
              action:
                instance.linkType === "symlink" || instance.linkType === "junction"
                  ? "repair-link"
                  : "inspect",
            })}
            className="rounded border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-[12px] font-semibold text-indigo-700 hover:bg-indigo-100"
          >
            Open in Prompt Center
          </a>
          <HealthBadge
            severity={
              instance.issues.some((issue) => issue.severity === "error")
                ? "error"
                : instance.issues.some((issue) => issue.severity === "warning")
                  ? "warning"
                  : instance.issues.length > 0
                    ? "info"
                    : null
            }
            count={instance.issues.length}
          />
        </div>
      </header>

      <Section title="Paths">
        <PathRow label="Instance path" value={instance.lexicalPath} />
        <PathRow
          label="Real path"
          value={
            instance.resolvedPath !== null && instance.resolvedPath !== instance.lexicalPath
              ? instance.resolvedPath
              : instance.resolvedPath === null
                ? null
                : "(same as instance path)"
          }
        />
        {instance.symlinkTarget !== null && (
          <PathRow label="Link target" value={instance.symlinkTarget} />
        )}
        <PathRow label="SKILL.md" value={instance.skillMdPath} />
        <div className="mt-1 text-[12px] text-zinc-500">
          Modified {formatDate(instance.modifiedAt)} · {formatBytes(instance.sizeBytes)} ·{" "}
          {instance.fileCount ?? "—"} files
          {instance.projectId !== null && ` · project ${shortHash(instance.projectId)}`}
        </div>
      </Section>

      <Section title={`Issues (${instance.issues.length})`}>
        <IssueList issues={instance.issues} />
        {instance.nestedSkillDirs.length > 0 && (
          <p className="mt-2 text-[12px] text-zinc-600">
            Contains nested SKILL.md directories (input for the Phase 4 shadowing check):{" "}
            {instance.nestedSkillDirs.map((dir) => (
              <code key={dir} className="mr-1 rounded bg-zinc-100 px-1 text-[11px]">
                {dir}
              </code>
            ))}
          </p>
        )}
      </Section>

      <Section title={`Platform visibility (${observations.length})`}>
        {observations.length === 0 ? (
          <p className="text-[13px] text-zinc-500">No platform observes this instance.</p>
        ) : (
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-zinc-200 text-[11px] text-zinc-500 uppercase">
              <tr>
                <th scope="col" className="py-1.5 pr-3 font-semibold">
                  Platform
                </th>
                <th scope="col" className="py-1.5 pr-3 font-semibold">
                  Source
                </th>
                <th scope="col" className="py-1.5 pr-3 font-semibold">
                  Scope
                </th>
                <th scope="col" className="py-1.5 font-semibold">
                  Root
                </th>
              </tr>
            </thead>
            <tbody>
              {observations.map((observation) => (
                <tr key={observation.id} className="border-b border-zinc-100 last:border-0">
                  <td className="py-1.5 pr-3">
                    <a
                      href={hrefTo(["platforms", observation.platformId])}
                      className="text-indigo-700 underline"
                    >
                      {observation.platformId}
                    </a>
                  </td>
                  <td className="py-1.5 pr-3">{observation.sourceKind}</td>
                  <td className="py-1.5 pr-3">{observation.effectiveScope}</td>
                  <td className="py-1.5 font-mono text-[11px] text-zinc-500">
                    {shortHash(observation.rootId)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section title="File tree">
        {tree.isPending ? (
          <p className="text-[13px] text-zinc-500">Loading tree…</p>
        ) : tree.isError ? (
          <p className="text-[13px] text-red-700" role="alert">
            {tree.error.message}
          </p>
        ) : (
          <FileTree entries={tree.data.entries} truncated={tree.data.truncated} />
        )}
      </Section>

      {hasSkillMd && (
        <Section title="SKILL.md preview">
          {skillMd.isPending ? (
            <p className="text-[13px] text-zinc-500">Loading SKILL.md…</p>
          ) : skillMd.isError ? (
            <p className="text-[13px] text-red-700" role="alert">
              {skillMd.error.message}
            </p>
          ) : (
            <>
              <p className="mb-2 font-mono text-[11px] text-zinc-500">
                {skillMd.data.path} · {formatBytes(skillMd.data.sizeBytes)}
                {skillMd.data.truncated && " · cut at the 1 MiB read limit"}
              </p>
              <MarkdownView markdown={skillMd.data.content} />
            </>
          )}
        </Section>
      )}
    </div>
  );
}
