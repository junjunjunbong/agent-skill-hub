import { useId, useState, type ReactNode } from "react";
import type {
  CatalogImportResult,
  CatalogSkillSummaryDto,
} from "../../shared/contracts/catalog.js";
import type { FileTreeEntry, SkillInstanceDto } from "../../shared/contracts/skills.js";
import { escapeUnsafeText } from "../../shared/safe-text.js";
import {
  HealthBadge,
  IssueList,
  LinkTypeBadge,
  ScopeBadge,
} from "../components/InventoryBadges.js";
import { MarkdownView } from "../components/MarkdownView.js";
import { useCatalogSkillsQuery, useImportToCatalog } from "../features/catalog/useCatalog.js";
import {
  useInstanceDetailQuery,
  useInstanceTreeQuery,
  useSkillMdQuery,
} from "../features/inventory/useInventory.js";
import { copyToClipboard, formatBytes, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";
import { fileCountLabel, PermissionHint, WarningList } from "./LibraryPage.js";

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
            {escapeUnsafeText(value)}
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
                {escapeUnsafeText(entry.path.split("/").at(-1) ?? "")}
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

const IMPORT_BUTTON =
  "rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50";

function ImportSuccess({ result }: { result: CatalogImportResult }) {
  const { skill, revision, warnings } = result;
  return (
    <div
      role="status"
      className="mt-3 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-[13px] text-emerald-800"
    >
      <p>
        {"Imported to the Library as "}
        <a href={hrefTo(["library", skill.skillId])} className="font-semibold underline">
          {skill.displayName}
        </a>
        {` · tree ${shortHash(revision.treeDigest)} · ${fileCountLabel(revision.fileCount)}`}
      </p>
      <WarningList label="Import warnings" warnings={warnings} />
    </div>
  );
}

/** Names and slugs can repeat, and then only the ID tells which skill is meant. */
function skillOptions(skills: CatalogSkillSummaryDto[]): { skillId: string; label: string }[] {
  const options = skills.map(({ skillId, displayName, slug }) => ({
    skillId,
    label: `${displayName} (${slug})`,
  }));
  return options.map(({ skillId, label }) => ({
    skillId,
    label:
      options.filter((other) => other.label === label).length > 1
        ? `${label} · ${shortHash(skillId)}`
        : label,
  }));
}

/** The target that creates a skill instead of adding a revision to an existing one. */
const NEW_SKILL = "";

function ImportForm({ instanceId }: { instanceId: string }) {
  const importToCatalog = useImportToCatalog();
  const skillsQuery = useCatalogSkillsQuery();
  const [selectedSkillId, setSelectedSkillId] = useState(NEW_SKILL);
  const [displayName, setDisplayName] = useState("");
  const [note, setNote] = useState("");
  const [confirmedTarget, setConfirmedTarget] = useState<string | null>(null);
  const activeSkills = (skillsQuery.data?.skills ?? []).filter(
    (skill) => skill.lifecycleState === "active",
  );
  // The selected skill can be retired elsewhere and leave the list.
  const target = activeSkills.some((skill) => skill.skillId === selectedSkillId)
    ? selectedSkillId
    : NEW_SKILL;
  const isNewSkill = target === NEW_SKILL;
  // A confirmation only counts for the target it was given for.
  const confirmed = confirmedTarget === target;
  const targetHintId = useId();
  const { error } = importToCatalog;
  const canSubmit = confirmed && !importToCatalog.isPending;

  return (
    <form
      aria-label="Import to Library"
      className="mt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) {
          return;
        }
        const trimmedName = displayName.trim();
        const trimmedNote = note.trim();
        importToCatalog.mutate(
          {
            instanceId,
            ...(isNewSkill
              ? trimmedName === ""
                ? {}
                : { displayName: trimmedName }
              : { skillId: target }),
            ...(trimmedNote === "" ? {} : { note: trimmedNote }),
            confirm: true,
          },
          {
            onSuccess: () => {
              setSelectedSkillId(NEW_SKILL);
              setDisplayName("");
              setNote("");
              setConfirmedTarget(null);
            },
          },
        );
      }}
    >
      <label className="block text-[12px] font-medium text-zinc-600">
        Target library skill
        <select
          aria-label="Target library skill"
          aria-describedby={targetHintId}
          value={target}
          onChange={(event) => {
            setSelectedSkillId(event.target.value);
            // Or it would count again if the target falls back to the one it was given for.
            setConfirmedTarget(null);
          }}
          className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
        >
          <option value={NEW_SKILL}>Create a new skill</option>
          {skillOptions(activeSkills).map(({ skillId, label }) => (
            <option key={skillId} value={skillId}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div id={targetHintId} className="mt-1 text-[12px] text-zinc-500">
        <p>
          {isNewSkill
            ? "Creates a new managed skill with its first immutable revision."
            : "Adds a new immutable revision to the selected skill. Its name and slug stay as they are."}
        </p>
        {skillsQuery.isError && skillsQuery.data === undefined && (
          <p className="text-amber-700">
            Existing skills could not be loaded ({escapeUnsafeText(skillsQuery.error.message)}). You
            can still create a new skill.
          </p>
        )}
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        {isNewSkill && (
          <label className="block text-[12px] font-medium text-zinc-600">
            Display name (optional)
            <input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              maxLength={200}
              placeholder="Defaults to the name in SKILL.md"
              className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
            />
          </label>
        )}
        <label className="block text-[12px] font-medium text-zinc-600">
          Note (optional)
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={1000}
            placeholder="Why this revision was imported"
            className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
          />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-start gap-2 text-[12px] text-zinc-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmedTarget(event.target.checked ? target : null)}
            className="mt-0.5"
          />
          <span>
            Confirm importing this directory (requires{" "}
            <code className="font-mono text-[11px]">read-content</code> permission)
          </span>
        </label>
        <button type="submit" disabled={!canSubmit} className={IMPORT_BUTTON}>
          {importToCatalog.isPending ? "Importing…" : "Import to Library"}
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="mt-3 text-[12px] break-words text-red-700">
          Could not import: {escapeUnsafeText(error.message)}
          <PermissionHint error={error} />
        </p>
      )}
      {importToCatalog.data !== undefined && <ImportSuccess result={importToCatalog.data} />}
    </form>
  );
}

function ImportSection({ instance }: { instance: SkillInstanceDto }) {
  return (
    <Section title="Import to Library">
      <p className="text-[13px] font-semibold text-zinc-700">
        Copies files into the local Managed Catalog; your original directory is never modified.
      </p>
      {instance.linkType === "directory" ? (
        // Keyed, so that a confirmation given for one directory never carries over.
        <ImportForm key={instance.id} instanceId={instance.id} />
      ) : (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <p id="import-unavailable" className="text-[12px] text-amber-700">
            {`Only a real directory can be imported directly, and this instance is ${
              instance.linkType === "unknown" ? "of unknown type" : `a ${instance.linkType}`
            }.`}
            {(instance.linkType === "symlink" || instance.linkType === "junction") &&
              (instance.resolvedPath === null
                ? " Its target cannot be resolved."
                : " Import the directory it points to instead.")}
          </p>
          <button
            type="button"
            disabled
            aria-describedby="import-unavailable"
            className={IMPORT_BUTTON}
          >
            Import to Library
          </button>
        </div>
      )}
    </Section>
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
          {escapeUnsafeText(detail.error.message)}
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
        <span className="text-zinc-600">
          {escapeUnsafeText(instance.lexicalPath.split("/").at(-1) ?? "")}
        </span>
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
                {escapeUnsafeText(dir)}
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

      <ImportSection instance={instance} />

      <Section title="File tree">
        {tree.isPending ? (
          <p className="text-[13px] text-zinc-500">Loading tree…</p>
        ) : tree.isError ? (
          <p className="text-[13px] text-red-700" role="alert">
            {escapeUnsafeText(tree.error.message)}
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
              {escapeUnsafeText(skillMd.error.message)}
            </p>
          ) : (
            <>
              <p className="mb-2 font-mono text-[11px] text-zinc-500">
                {escapeUnsafeText(skillMd.data.path)} · {formatBytes(skillMd.data.sizeBytes)}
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
