import type {
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogInstallationCheckDto,
  CatalogLifecycleState,
  CatalogRevisionDto,
  CatalogSkillSummaryDto,
  CatalogVerifyResult,
  InstallationDriftState,
} from "../../shared/contracts/catalog.js";
import { escapeUnsafeText } from "../../shared/safe-text.js";
import { ApiError } from "../api/client.js";
import {
  useCatalogSkillsQuery,
  useRunCatalogFsck,
  useVerifyInstallations,
} from "../features/catalog/useCatalog.js";
import { formatBytes, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

const BADGE = "inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap";

const LIFECYCLE_STYLES: Record<CatalogLifecycleState, string> = {
  active: "border-emerald-200 bg-emerald-50 text-emerald-700",
  retired: "border-zinc-200 bg-zinc-100 text-zinc-600",
};

export function LifecycleBadge({ state }: { state: CatalogLifecycleState }) {
  return <span className={`${BADGE} ${LIFECYCLE_STYLES[state]}`}>{state}</span>;
}

/** Exhaustive by type; the order is the display order. */
const DRIFT_STYLES: Record<InstallationDriftState, string> = {
  current: "border-emerald-200 bg-emerald-50 text-emerald-700",
  drifted: "border-amber-200 bg-amber-50 text-amber-700",
  missing: "border-red-200 bg-red-50 text-red-700",
  unverified: "border-zinc-200 bg-zinc-100 text-zinc-600",
  replaced: "border-red-200 bg-red-50 text-red-700",
};

const DRIFT_STATES = Object.keys(DRIFT_STYLES) as InstallationDriftState[];

export function DriftBadge({ state, count }: { state: InstallationDriftState; count?: number }) {
  return (
    <span className={`${BADGE} ${DRIFT_STYLES[state]}`}>
      {count === undefined ? state : `${count} ${state}`}
    </span>
  );
}

/** Renders nothing for a revision without risky content. */
export function RiskBadges({ revision }: { revision: CatalogRevisionDto }) {
  const flags = [
    revision.hasScripts && "scripts",
    revision.hasHooks && "hooks",
    revision.hasMcpConfig && "mcp",
  ].filter((flag) => flag !== false);
  return flags.map((flag) => (
    <span key={flag} className={`${BADGE} border-amber-200 bg-amber-50 text-amber-700`}>
      {flag}
    </span>
  ));
}

export function fileCountLabel(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

/** Warnings of a finished change. They can quote names from the package, so they are escaped. */
export function WarningList({ label, warnings }: { label: string; warnings: string[] }) {
  if (warnings.length === 0) {
    return null;
  }
  return (
    <ul
      aria-label={label}
      className="mt-2 list-disc space-y-0.5 rounded border border-amber-200 bg-amber-50 py-1.5 pr-3 pl-6 text-[12px] text-amber-800"
    >
      {warnings.map((warning) => (
        <li key={warning} className="break-words">
          {escapeUnsafeText(warning)}
        </li>
      ))}
    </ul>
  );
}

/** The way out of a refusal that a grant would lift; renders nothing for other errors. */
export function PermissionHint({ error }: { error: Error }) {
  if (!(error instanceof ApiError) || error.code !== "permission-denied") {
    return null;
  }
  return (
    <>
      {" — "}
      <a href={hrefTo(["settings"])} className="underline">
        grant permissions in Settings
      </a>
    </>
  );
}

export function SuspendedBanner({ health }: { health: CatalogHealthDto | undefined }) {
  if (health?.suspended !== true) {
    return null;
  }
  return (
    <div
      role="alert"
      className="mt-4 rounded border border-red-300 bg-red-50 px-3 py-2 text-[13px] text-red-800"
    >
      <p className="font-bold">Catalog suspended</p>
      <p className="mt-0.5 break-words">
        {escapeUnsafeText(health.suspendReason ?? "No reason was recorded.")}
      </p>
      <p className="mt-1">
        All catalog mutations are halted, and what is shown here may be incomplete. Nothing is
        repaired automatically: inspect the catalog with fsck, then restore its files from a backup
        by hand.
      </p>
    </div>
  );
}

function HealthCard({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4">
      <div className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-1 text-2xl font-bold text-zinc-900 tabular-nums">{value}</div>
      {hint !== undefined && <div className="mt-1 text-[11px] text-zinc-500">{hint}</div>}
    </div>
  );
}

/** Null when no check skipped a runtime directory. */
function runtimeDirsNote(checks: CatalogInstallationCheckDto[]): string | null {
  const found = checks.map((check) => check.runtimeDirsPresent ?? []).filter((dirs) => dirs.length);
  if (found.length === 0) {
    return null;
  }
  const names = [...new Set(found.flat())].map(escapeUnsafeText).join(", ");
  const subject = found.length === 1 ? "1 installation has" : `${found.length} installations have`;
  return `${subject} local runtime directories (${names}) skipped from content checks`;
}

function VerifySummary({ result }: { result: CatalogVerifyResult }) {
  const checks = result.results;
  const counts = DRIFT_STATES.map(
    (state) => `${checks.filter((check) => check.driftState === state).length} ${state}`,
  );
  // A current installation can still have a finding, such as a forged marker.
  const findings = checks.filter(
    (check) => check.driftState !== "current" || check.reasons.length > 0,
  );
  const runtimeNote = runtimeDirsNote(checks);
  return (
    <section
      role="status"
      aria-label="Verification result"
      className="mt-4 rounded border border-zinc-200 bg-white px-3 py-2 text-[13px] text-zinc-700"
    >
      <p>
        <span className="font-semibold">{`Installations checked: ${checks.length}`}</span>
        {` · ${counts.join(" · ")}`}
      </p>
      {runtimeNote !== null && (
        <p className="mt-1 text-[12px] break-words text-amber-700">{runtimeNote}</p>
      )}
      {findings.length > 0 && (
        <ul className="mt-2 max-h-64 space-y-1.5 overflow-y-auto">
          {findings.map((check) => (
            <li key={check.installationId} className="flex flex-wrap items-center gap-2">
              <DriftBadge state={check.driftState} />
              <a
                href={hrefTo(["library", check.skillId])}
                className="font-mono text-[12px] break-all text-indigo-700 underline"
              >
                {escapeUnsafeText(check.lexicalPath)}
              </a>
              <span className="text-[11px] break-all text-zinc-500">
                {escapeUnsafeText(check.reasons.join(", "))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function FsckSummary({ report }: { report: CatalogFsckReportDto }) {
  const errorCount = report.issues.filter((issue) => issue.severity === "error").length;
  const orphanCount = report.orphanObjectDigests.length + report.orphanManifestDigests.length;
  return (
    <section
      role={report.ok ? "status" : "alert"}
      aria-label="fsck result"
      className={`mt-4 rounded border px-3 py-2 text-[13px] ${
        report.ok
          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
          : "border-red-300 bg-red-50 text-red-800"
      }`}
    >
      <p>
        <span className="font-semibold">{report.ok ? "fsck: ok" : "fsck: errors found"}</span>
        {` · errors: ${errorCount} · orphans: ${orphanCount}`}
      </p>
      <p className="mt-0.5 text-[11px]">
        {`Checked revisions: ${report.checkedRevisions} · manifests: ${report.checkedManifests} · objects: ${report.checkedObjects}. Nothing was repaired or deleted.`}
      </p>
      {report.issues.length > 0 && (
        <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto text-[12px]">
          {report.issues.map((issue) => (
            <li key={`${issue.code}:${issue.subject}:${issue.message}`} className="break-all">
              <span className="font-semibold">{issue.severity}</span>{" "}
              <code className="font-mono text-[11px]">{issue.code}</code>{" "}
              <code className="font-mono text-[11px]" title={escapeUnsafeText(issue.subject)}>
                {escapeUnsafeText(shortHash(issue.subject, 12))}
              </code>{" "}
              {escapeUnsafeText(issue.message)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function EmptyLibrary() {
  return (
    <div className="mt-4 rounded-lg border border-dashed border-zinc-300 bg-white p-8 text-center">
      <h3 className="text-sm font-bold text-zinc-800">No managed skills yet</h3>
      <p className="mt-2 text-[13px] font-semibold text-zinc-700">Observe → Import → Manage</p>
      <p className="mx-auto mt-1 max-w-xl text-[13px] text-zinc-600">
        Scans only observe the skills on this machine. Importing an instance copies its files here
        as an immutable revision, and from then on its history is managed in this Library.
      </p>
      <a
        href={hrefTo(["instances"])}
        className="mt-3 inline-block text-[13px] text-indigo-700 underline"
      >
        Browse instances to import
      </a>
    </div>
  );
}

function SkillRow({ skill }: { skill: CatalogSkillSummaryDto }) {
  const { headRevision } = skill;
  return (
    <tr className="border-b border-zinc-100 align-top last:border-0">
      <td className="min-w-48 px-3 py-2">
        <a
          href={hrefTo(["library", skill.skillId])}
          className="font-semibold break-words text-indigo-800 hover:underline"
        >
          {skill.displayName}
        </a>
        <div className="font-mono text-[11px] break-all text-zinc-500">{skill.slug}</div>
      </td>
      <td className="px-3 py-2">
        <LifecycleBadge state={skill.lifecycleState} />
      </td>
      <td className="px-3 py-2">
        {headRevision === null ? (
          <span className="text-[12px] text-zinc-500">no revision</span>
        ) : (
          <>
            <code className="font-mono text-[12px]" title={headRevision.treeDigest}>
              {shortHash(headRevision.treeDigest)}
            </code>
            <div className="text-[11px] whitespace-nowrap text-zinc-500">
              {`${fileCountLabel(headRevision.fileCount)} · ${formatBytes(headRevision.totalBytes)}`}
            </div>
          </>
        )}
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {headRevision !== null && <RiskBadges revision={headRevision} />}
        </div>
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-1 tabular-nums">{skill.installationCount}</span>
          {DRIFT_STATES.filter((state) => skill.driftCounts[state] > 0).map((state) => (
            <DriftBadge key={state} state={state} count={skill.driftCounts[state]} />
          ))}
        </div>
      </td>
      <td className="px-3 py-2 text-[12px] whitespace-nowrap text-zinc-600">
        {formatDate(skill.updatedAt)}
      </td>
    </tr>
  );
}

const COLUMNS = ["Skill", "State", "Head revision", "Risk", "Installations", "Updated"];

function SkillsTable({ skills }: { skills: CatalogSkillSummaryDto[] }) {
  return (
    <div className="mt-4 overflow-x-auto rounded-lg border border-zinc-200 bg-white">
      <table aria-label="Managed skills" className="w-full min-w-[820px] text-left text-[13px]">
        <thead className="border-b border-zinc-200 text-[11px] text-zinc-500 uppercase">
          <tr>
            {COLUMNS.map((column) => (
              <th key={column} scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {skills.map((skill) => (
            <SkillRow key={skill.skillId} skill={skill} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function LibraryPage() {
  const skillsQuery = useCatalogSkillsQuery();
  const verify = useVerifyInstallations();
  const fsck = useRunCatalogFsck();
  const { data } = skillsQuery;

  return (
    <div className="p-4 sm:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">Library</h2>
          <p className="mt-0.5 text-[13px] text-zinc-500">
            Managed skills with immutable SHA-256 revisions stored locally in catalog.db
          </p>
          <p className="mt-0.5 text-[12px] text-zinc-500">
            Skills merely observed on disk are listed under{" "}
            <a href={hrefTo(["skills"])} className="text-indigo-700 underline">
              All Skills
            </a>{" "}
            and{" "}
            <a href={hrefTo(["instances"])} className="text-indigo-700 underline">
              All Instances
            </a>
            .
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => verify.mutate({})}
            // Verifying records its outcome, so a suspended catalog refuses it.
            disabled={verify.isPending || data?.health.suspended !== false}
            className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {verify.isPending ? "Verifying…" : "Verify installations"}
          </button>
          <button
            type="button"
            onClick={() => fsck.mutate()}
            disabled={fsck.isPending}
            className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
          >
            {fsck.isPending ? "Running fsck…" : "Run fsck"}
          </button>
        </div>
      </header>

      <SuspendedBanner health={data?.health} />

      {verify.isError && (
        <p role="alert" className="mt-4 text-[13px] text-red-700">
          Could not verify installations: {escapeUnsafeText(verify.error.message)}
        </p>
      )}
      {verify.data !== undefined && <VerifySummary result={verify.data} />}
      {fsck.isError && (
        <p role="alert" className="mt-4 text-[13px] text-red-700">
          Could not run fsck: {escapeUnsafeText(fsck.error.message)}
        </p>
      )}
      {fsck.data !== undefined && <FsckSummary report={fsck.data} />}

      {skillsQuery.isPending && <p className="mt-4 text-sm text-zinc-500">Loading library…</p>}
      {skillsQuery.isError && (
        <p role="alert" className="mt-4 text-sm text-red-700">
          Failed to load library: {escapeUnsafeText(skillsQuery.error.message)}
          {data !== undefined && " The list below may be out of date."}
        </p>
      )}
      {data !== undefined && (
        <>
          <section
            aria-label="Catalog summary"
            className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4"
          >
            <HealthCard label="Managed Skills" value={data.health.skillCount} />
            <HealthCard label="Revisions" value={data.health.revisionCount} />
            <HealthCard label="Installations" value={data.health.installationCount} />
            <HealthCard
              label="Stored Objects"
              value={data.health.objectCount}
              hint={formatBytes(data.health.totalObjectBytes)}
            />
          </section>
          {data.skills.length > 0 ? (
            <SkillsTable skills={data.skills} />
          ) : data.health.suspended ? (
            // An empty list proves nothing here, so do not claim that the Library is empty.
            <p className="mt-4 text-[13px] text-zinc-600">
              No skills can be listed while the catalog is suspended.
            </p>
          ) : (
            <EmptyLibrary />
          )}
        </>
      )}
    </div>
  );
}
