import { useId, useState, type ReactNode } from "react";
import type {
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogLifecycleState,
  CatalogRevisionDto,
  CatalogRevisionManifestDto,
  CatalogSourceDto,
  InstallationMarkerStatus,
  ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import { escapeUnsafeText } from "../../shared/safe-text.js";
import { ScopeBadge } from "../components/InventoryBadges.js";
import {
  useAcceptCurrentContent,
  useCatalogHealthQuery,
  useCatalogRevisionQuery,
  useCatalogSkillDetailQuery,
  useForgetInstallation,
  useRetireCatalogSkill,
} from "../features/catalog/useCatalog.js";
import { formatBytes, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";
import {
  DriftBadge,
  fileCountLabel,
  LifecycleBadge,
  PermissionHint,
  RiskBadges,
  SuspendedBanner,
  WarningList,
} from "./LibraryPage.js";

const BADGE = "inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap";
const NEUTRAL_BADGE = `${BADGE} border-zinc-200 bg-zinc-50 text-zinc-600`;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-5">
      <h3 className="text-sm font-bold text-zinc-800">{title}</h3>
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** Short for reading; the full value stays available as a tooltip. */
function Hash({ value }: { value: string }) {
  return (
    <code className="font-mono text-[12px]" title={value}>
      {shortHash(value)}
    </code>
  );
}

function RetireForm({ skillId, suspended }: { skillId: string; suspended: boolean }) {
  const retire = useRetireCatalogSkill();
  const [confirmed, setConfirmed] = useState(false);
  const canSubmit = confirmed && !suspended && !retire.isPending;

  return (
    <form
      aria-label="Retire skill"
      className="mt-4 rounded border border-zinc-200 bg-white p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) {
          retire.mutate({ skillId, confirm: true });
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-start gap-2 text-[12px] text-zinc-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5"
          />
          I understand this marks the skill retired without deleting immutable revisions
        </label>
        <button
          type="submit"
          disabled={!canSubmit}
          className="rounded border border-red-200 px-3 py-1.5 text-[12px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {retire.isPending ? "Retiring…" : "Retire skill"}
        </button>
      </div>
      {retire.isError && (
        <p role="alert" className="mt-2 text-[12px] text-red-700">
          Could not retire skill: {escapeUnsafeText(retire.error.message)}
        </p>
      )}
    </form>
  );
}

function Manifest({ manifest }: { manifest: CatalogRevisionManifestDto }) {
  const { entries, treeDigest } = manifest;
  return (
    <>
      <p className="text-[11px] text-zinc-500">
        {`Read-only manifest · ${fileCountLabel(entries.length)} · ${manifest.algorithm} `}
        <code className="font-mono break-all">{treeDigest}</code>
      </p>
      <div className="mt-2 max-h-96 overflow-auto rounded border border-zinc-200 bg-white">
        <table aria-label="Revision files" className="w-full min-w-[520px] text-left text-[12px]">
          <thead className="sticky top-0 bg-white text-[11px] text-zinc-500 uppercase">
            <tr>
              {["Path", "Size", "Digest", "Mode"].map((column) => (
                <th key={column} scope="col" className="px-3 py-1.5 font-semibold">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.path} className="border-t border-zinc-100">
                <td className="px-3 py-1 font-mono break-all">{escapeUnsafeText(entry.path)}</td>
                <td className="px-3 py-1 whitespace-nowrap text-zinc-600 tabular-nums">
                  {formatBytes(entry.sizeBytes)}
                </td>
                <td className="px-3 py-1">
                  <Hash value={entry.digest} />
                </td>
                <td className="px-3 py-1">
                  {entry.executable && (
                    <span className="inline-block rounded border border-amber-200 bg-amber-50 px-1.5 text-[11px] font-medium text-amber-700">
                      executable
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function RevisionItem({
  revision,
  isHead,
  open,
  onToggle,
  children,
}: {
  revision: CatalogRevisionDto;
  isHead: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const panelId = useId();
  return (
    <li className="rounded border border-zinc-200 bg-white px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          title={revision.revisionId}
          className="text-[13px] font-semibold text-indigo-800 hover:underline"
        >
          <span aria-hidden="true" className="mr-1 inline-block text-zinc-400">
            {open ? "▾" : "▸"}
          </span>
          Revision <span className="font-mono">{shortHash(revision.revisionId)}</span>
        </button>
        {isHead && <span className={NEUTRAL_BADGE}>head</span>}
        <RiskBadges revision={revision} />
        <span className="ml-auto text-[11px] text-zinc-500">{formatDate(revision.createdAt)}</span>
      </div>
      <p className="mt-1 text-[12px] text-zinc-600">
        {"tree "}
        <Hash value={revision.treeDigest} />
        {revision.parentRevisionIds.length === 0 ? (
          " · root"
        ) : (
          <>
            {revision.parentRevisionIds.length === 1 ? " · parent" : " · parents"}
            {revision.parentRevisionIds.map((parentId) => (
              <span key={parentId}>
                {" "}
                <Hash value={parentId} />
              </span>
            ))}
          </>
        )}
        {` · ${revision.entryName} · ${fileCountLabel(revision.fileCount)} · ${formatBytes(revision.totalBytes)}`}
      </p>
      {revision.note !== null && (
        <p className="mt-1 text-[12px] break-words text-zinc-700">{revision.note}</p>
      )}
      {open && (
        <div id={panelId} className="mt-2 rounded bg-zinc-50 p-3">
          {children}
        </div>
      )}
    </li>
  );
}

function RevisionsSection({
  revisions,
  headRevisionId,
}: {
  revisions: CatalogRevisionDto[];
  headRevisionId: string | null;
}) {
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(null);
  const revisionQuery = useCatalogRevisionQuery(selectedRevisionId);

  return (
    <Section title={`Revisions (${revisions.length})`}>
      {revisions.length === 0 ? (
        <p className="text-[13px] text-zinc-500">This skill has no revisions.</p>
      ) : (
        <ol aria-label="Revision history" className="space-y-2">
          {revisions.map((revision) => {
            const { revisionId } = revision;
            const open = revisionId === selectedRevisionId;
            return (
              <RevisionItem
                key={revisionId}
                revision={revision}
                isHead={revisionId === headRevisionId}
                open={open}
                onToggle={() => setSelectedRevisionId(open ? null : revisionId)}
              >
                {revisionQuery.isPending ? (
                  <p className="text-[12px] text-zinc-500">Loading manifest…</p>
                ) : revisionQuery.isError ? (
                  <p role="alert" className="text-[12px] text-red-700">
                    Could not load manifest: {escapeUnsafeText(revisionQuery.error.message)}
                  </p>
                ) : (
                  <Manifest manifest={revisionQuery.data.manifest} />
                )}
              </RevisionItem>
            );
          })}
        </ol>
      )}
    </Section>
  );
}

const MARKER_BADGES: Record<InstallationMarkerStatus, { label: string; style: string }> = {
  verified: {
    label: "marker verified",
    style: `${BADGE} border-emerald-200 bg-emerald-50 text-emerald-700`,
  },
  missing: {
    label: "marker missing",
    style: `${BADGE} border-amber-200 bg-amber-50 text-amber-700`,
  },
  mismatch: { label: "marker mismatch", style: `${BADGE} border-red-200 bg-red-50 text-red-700` },
  "not-expected": { label: "DB only", style: NEUTRAL_BADGE },
};

/** The result of the last marker check or, before the first one, what it will look for. */
function MarkerBadge({ installation }: { installation: ManagedInstallationDto }) {
  const { lastMarkerStatus, markerNonce } = installation;
  if (lastMarkerStatus == null) {
    return (
      <span className={NEUTRAL_BADGE}>{markerNonce !== null ? "marker expected" : "DB only"}</span>
    );
  }
  const { label, style } = MARKER_BADGES[lastMarkerStatus];
  return <span className={style}>{label}</span>;
}

function ForgetForm({
  installationId,
  suspended,
  onForgotten,
}: {
  installationId: string;
  suspended: boolean;
  onForgotten: (result: CatalogForgetInstallationResult) => void;
}) {
  const forget = useForgetInstallation();
  const [confirmed, setConfirmed] = useState(false);
  const canSubmit = confirmed && !suspended && !forget.isPending;

  return (
    <form
      aria-label="Forget installation"
      className="mt-2 border-t border-zinc-100 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) {
          // Not a callback of mutate(): those are dropped once this row is gone,
          // which is what success leads to. A failure is shown from `forget.error`.
          forget.mutateAsync({ installationId, confirm: true }).then(onForgotten, () => {});
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-start gap-2 text-[12px] text-zinc-700">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={suspended}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5"
          />
          Forget this record only — files on disk will not be deleted
        </label>
        <button
          type="submit"
          disabled={!canSubmit}
          className="rounded border border-red-200 px-3 py-1.5 text-[12px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {forget.isPending ? "Forgetting…" : "Forget"}
        </button>
      </div>
      {forget.isError && (
        <p role="alert" className="mt-2 text-[12px] break-words text-red-700">
          Could not forget this installation: {escapeUnsafeText(forget.error.message)}
          <PermissionHint error={forget.error} />
        </p>
      )}
    </form>
  );
}

function AcceptCurrentForm({
  installationId,
  accept,
}: {
  installationId: string;
  accept: ReturnType<typeof useAcceptCurrentContent>;
}) {
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const canSubmit = confirmed && !accept.isPending;

  return (
    <form
      aria-label="Accept current content"
      className="mt-2 border-t border-zinc-100 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) {
          return;
        }
        const trimmedNote = note.trim();
        accept.mutate(
          {
            installationId,
            ...(trimmedNote === "" ? {} : { note: trimmedNote }),
            confirm: true,
          },
          {
            // Only reached if this still counts as drifted; otherwise the form is gone.
            onSuccess: () => {
              setNote("");
              setConfirmed(false);
            },
          },
        );
      }}
    >
      <label className="block text-[12px] font-medium text-zinc-600">
        Note (optional)
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={1000}
          placeholder="What changed on disk"
          className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
        />
      </label>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <label className="flex min-w-0 flex-1 items-start gap-2 text-[12px] text-zinc-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5"
          />
          <span>
            Import current disk content as a new immutable revision and re-baseline this
            installation (requires <code className="font-mono text-[11px]">read-content</code> and{" "}
            <code className="font-mono text-[11px]">update-managed</code> permissions)
          </span>
        </label>
        <button
          type="submit"
          disabled={!canSubmit}
          className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
        >
          {accept.isPending ? "Accepting…" : "Accept current content"}
        </button>
      </div>
    </form>
  );
}

function AcceptSuccess({ result }: { result: CatalogAcceptCurrentResult }) {
  const { revision, warnings } = result;
  return (
    <div
      role="status"
      className="mt-2 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800"
    >
      <p>
        {"Accepted the current content as revision "}
        <Hash value={revision.revisionId} />
        {` · tree ${shortHash(revision.treeDigest)} · ${fileCountLabel(revision.fileCount)}`}
      </p>
      <WarningList label="Accept warnings" warnings={warnings} />
    </div>
  );
}

function InstallationItem({
  installation,
  lifecycleState,
  suspended,
  onForgotten,
}: {
  installation: ManagedInstallationDto;
  lifecycleState: CatalogLifecycleState;
  suspended: boolean;
  onForgotten: (result: CatalogForgetInstallationResult) => void;
}) {
  const { installationId } = installation;
  // Kept here, because the form goes away with the drift while its outcome must stay.
  const accept = useAcceptCurrentContent();
  const isDrifted = installation.driftState === "drifted";
  // A retired skill takes no new revision, so accepting could only be refused.
  const isRetired = lifecycleState === "retired";

  return (
    <li className="rounded border border-zinc-200 bg-white px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 font-mono text-[12px] break-all">
          {escapeUnsafeText(installation.lexicalPath)}
        </code>
        <DriftBadge state={installation.driftState} />
      </div>
      <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-600">
        <ScopeBadge scope={installation.scope} />
        <span className={NEUTRAL_BADGE}>{installation.deployMode}</span>
        <MarkerBadge installation={installation} />
        <span>
          {"installed tree "}
          <Hash value={installation.installedTreeDigest} />
        </span>
        <span>
          {installation.lastVerifiedAt === null
            ? "never verified"
            : `verified ${formatDate(installation.lastVerifiedAt)}`}
        </span>
      </p>
      {isDrifted && (
        <p className="mt-1.5 text-[12px] text-amber-700">
          The files on disk differ from the installed revision. Do not overwrite them silently:
          review the local changes first.
          {!suspended &&
            (isRetired
              ? " This skill is retired and takes no new revisions, so use Forget to stop managing this directory."
              : " Then use Accept current content to keep them as a new revision, or Forget to stop managing this directory.")}
        </p>
      )}
      {isDrifted && !suspended && !isRetired && (
        <AcceptCurrentForm installationId={installationId} accept={accept} />
      )}
      {accept.isError && (
        <p role="alert" className="mt-2 text-[12px] break-words text-red-700">
          Could not accept the current content: {escapeUnsafeText(accept.error.message)}
          <PermissionHint error={accept.error} />
        </p>
      )}
      {accept.data !== undefined && <AcceptSuccess result={accept.data} />}
      <ForgetForm installationId={installationId} suspended={suspended} onForgotten={onForgotten} />
    </li>
  );
}

function InstallationsSection({
  installations,
  lifecycleState,
  suspended,
}: {
  installations: ManagedInstallationDto[];
  lifecycleState: CatalogLifecycleState;
  suspended: boolean;
}) {
  const [forgotten, setForgotten] = useState<CatalogForgetInstallationResult | null>(null);

  return (
    <Section title={`Managed installations (${installations.length})`}>
      {forgotten !== null && (
        <p
          role="status"
          className="mb-2 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800"
        >
          {"Forgot "}
          <code className="font-mono break-all">{escapeUnsafeText(forgotten.lexicalPath)}</code>
          {". Its files were left on disk."}
        </p>
      )}
      {installations.length === 0 ? (
        <p className="text-[13px] text-zinc-500">
          No directory is managed from this skill. Importing alone does not make the original
          directory a managed installation.
        </p>
      ) : (
        <ul aria-label="Managed installations" className="space-y-2">
          {installations.map((installation) => (
            <InstallationItem
              key={installation.installationId}
              installation={installation}
              lifecycleState={lifecycleState}
              suspended={suspended}
              onForgotten={setForgotten}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function SourceItem({ source }: { source: CatalogSourceDto }) {
  return (
    <li className="flex flex-wrap items-center gap-2 rounded border border-zinc-200 bg-white px-3 py-2 text-[12px]">
      <span className={NEUTRAL_BADGE}>{source.kind}</span>
      <span className={NEUTRAL_BADGE}>{source.trustState}</span>
      {source.localOrigin !== null && (
        <code className="font-mono break-all">{escapeUnsafeText(source.localOrigin)}</code>
      )}
      {source.upstreamRef !== null && (
        <code className="font-mono break-all">{escapeUnsafeText(source.upstreamRef)}</code>
      )}
      <span className="ml-auto text-[11px] text-zinc-500">{formatDate(source.createdAt)}</span>
    </li>
  );
}

export function LibrarySkillPage({ skillId }: { skillId: string }) {
  const detail = useCatalogSkillDetailQuery(skillId);
  const health = useCatalogHealthQuery();

  if (detail.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading managed skill…</p>;
  }
  if (detail.data === undefined) {
    return (
      <div className="p-6">
        <SuspendedBanner health={health.data} />
        <p className="mt-4 text-sm text-red-700" role="alert">
          Failed to load managed skill: {escapeUnsafeText(detail.error?.message ?? "")}
        </p>
        <a
          href={hrefTo(["library"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to Library
        </a>
      </div>
    );
  }

  const { skill, revisions, installations, sources } = detail.data;
  const head = revisions.find((revision) => revision.revisionId === skill.headRevisionId);
  const suspended = health.data?.suspended === true;

  return (
    <div className="p-4 sm:p-6">
      <nav aria-label="Breadcrumb" className="text-[12px]">
        <a href={hrefTo(["library"])} className="text-indigo-700 underline">
          Library
        </a>
        <span className="text-zinc-400"> / </span>
        <span className="text-zinc-600">{skill.displayName}</span>
      </nav>

      <header className="mt-2">
        <h2 className="text-lg font-bold break-words">{skill.displayName}</h2>
        <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-500">
          <LifecycleBadge state={skill.lifecycleState} />
          <span className={NEUTRAL_BADGE} title={head?.treeDigest}>
            {head === undefined ? "no head revision" : `head ${shortHash(head.treeDigest)}`}
          </span>
          <span className="font-mono break-all">{skill.slug}</span>
          <span>{`· updated ${formatDate(skill.updatedAt)}`}</span>
        </p>
      </header>

      <SuspendedBanner health={health.data} />
      {detail.isError && (
        <p role="alert" className="mt-4 text-[13px] text-red-700">
          Could not refresh this skill: {escapeUnsafeText(detail.error.message)} What is shown may
          be out of date.
        </p>
      )}

      {skill.lifecycleState === "active" && (
        <RetireForm skillId={skill.skillId} suspended={suspended} />
      )}

      <RevisionsSection revisions={revisions} headRevisionId={skill.headRevisionId} />

      <InstallationsSection
        installations={installations}
        lifecycleState={skill.lifecycleState}
        suspended={suspended}
      />

      <Section title={`Sources (${sources.length})`}>
        {sources.length === 0 ? (
          <p className="text-[13px] text-zinc-500">No source is recorded.</p>
        ) : (
          <ul aria-label="Sources" className="space-y-2">
            {sources.map((source) => (
              <SourceItem key={source.sourceId} source={source} />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
