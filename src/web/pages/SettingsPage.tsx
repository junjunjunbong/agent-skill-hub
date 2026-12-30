import { useId, useState } from "react";
import type { ApprovedRootDto } from "../../shared/contracts/approved-roots.js";
import type { OperationPermission } from "../../shared/contracts/operations.js";
import type { PermissionGrantDto } from "../../shared/contracts/permissions.js";
import { RescanButton } from "../components/RescanButton.js";
import {
  useAddApprovedRoot,
  useApprovedRootsQuery,
  useRemoveApprovedRoot,
} from "../features/settings/useApprovedRoots.js";
import {
  useCreatePermissionGrant,
  usePermissionsQuery,
  useRevokePermissionGrant,
} from "../features/settings/usePermissions.js";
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

type PermissionGroup = "Read" | "Export" | "Local mutations";

const PERMISSION_GROUPS: readonly PermissionGroup[] = ["Read", "Export", "Local mutations"];

/** Exhaustive by type: a new OperationPermission must be labelled here. */
const PERMISSION_OPTIONS: Record<OperationPermission, { group: PermissionGroup; label: string }> = {
  scan: { group: "Read", label: "List skills in this directory" },
  "read-content": { group: "Read", label: "Read skill file contents" },
  "export-content": { group: "Export", label: "Export skill contents" },
  "archive-owned": { group: "Local mutations", label: "Archive skills you own" },
  "unlink-owned": {
    group: "Local mutations",
    label: "Remove skill symlinks, including broken ones",
  },
  "restore-owned": { group: "Local mutations", label: "Restore archived skills" },
  "install-managed": { group: "Local mutations", label: "Install Hub-managed skills" },
  "update-managed": { group: "Local mutations", label: "Update Hub-managed skills" },
};

const ALL_PERMISSIONS = Object.keys(PERMISSION_OPTIONS) as OperationPermission[];

function CreateGrantForm() {
  const createGrant = useCreatePermissionGrant();
  const [rootPath, setRootPath] = useState("");
  // Nothing is ever pre-selected: every permission is an explicit user choice.
  const [selected, setSelected] = useState<readonly OperationPermission[]>([]);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const canSubmit =
    !createGrant.isPending && rootPath.trim() !== "" && selected.length > 0 && confirmed;

  return (
    <form
      aria-label="Create operation grant"
      className="mt-3 rounded border border-zinc-200 bg-zinc-50 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) {
          return;
        }
        const trimmedNote = note.trim();
        createGrant.mutate(
          {
            rootPath: rootPath.trim(),
            permissions: ALL_PERMISSIONS.filter((permission) => selected.includes(permission)),
            ...(trimmedNote === "" ? {} : { note: trimmedNote }),
            confirm: true,
          },
          {
            onSuccess: () => {
              setRootPath("");
              setSelected([]);
              setNote("");
              setConfirmed(false);
            },
          },
        );
      }}
    >
      <label className="block text-[12px] font-medium text-zinc-600">
        Absolute directory for grant
        <input
          required
          value={rootPath}
          onChange={(event) => setRootPath(event.target.value)}
          placeholder="/absolute/path/to/skills"
          className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 font-mono text-[12px]"
        />
      </label>

      <fieldset className="mt-3">
        <legend className="text-[12px] font-bold text-zinc-700">Permissions</legend>
        <p className="mt-0.5 text-[11px] text-zinc-500">
          Select only what this directory needs. No permission implies another.
        </p>
        <div className="mt-2 grid gap-3 md:grid-cols-3">
          {PERMISSION_GROUPS.map((group) => (
            <fieldset key={group} className="min-w-0">
              <legend className="text-[11px] font-semibold text-zinc-500">{group}</legend>
              <div className="mt-1 space-y-1.5">
                {ALL_PERMISSIONS.filter(
                  (permission) => PERMISSION_OPTIONS[permission].group === group,
                ).map((permission) => (
                  <label
                    key={permission}
                    className="flex items-start gap-2 rounded border border-zinc-200 bg-white p-2 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      checked={selected.includes(permission)}
                      onChange={(event) => {
                        const { checked } = event.target;
                        setSelected((current) =>
                          checked
                            ? [...current, permission]
                            : current.filter((item) => item !== permission),
                        );
                      }}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block">{PERMISSION_OPTIONS[permission].label}</span>{" "}
                      <span className="block font-mono text-[11px] text-zinc-500">
                        {permission}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      </fieldset>

      <label className="mt-3 block text-[12px] font-medium text-zinc-600">
        Note (optional)
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={256}
          placeholder="Why this directory needs a grant"
          className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-[12px]"
        />
      </label>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-start gap-2 text-[12px] text-zinc-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5"
          />
          I confirm granting these permissions on this directory
        </label>
        <button
          type="submit"
          disabled={!canSubmit}
          className="rounded bg-zinc-900 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-zinc-700 disabled:opacity-50"
        >
          {createGrant.isPending ? "Granting…" : "Grant permissions"}
        </button>
      </div>
      {createGrant.isError && (
        <p role="alert" className="mt-2 text-[12px] text-red-700">
          {createGrant.error.message}
        </p>
      )}
    </form>
  );
}

const GRANT_STATUS_STYLES = {
  available: "border-emerald-200 bg-emerald-50 text-emerald-700",
  missing: "border-red-200 bg-red-50 text-red-700",
  repointed: "border-amber-200 bg-amber-50 text-amber-700",
} as const;

/** A directory can be both missing and repointed; neither may hide the other. */
function grantStatuses(grant: PermissionGrantDto): Array<keyof typeof GRANT_STATUS_STYLES> {
  const problems: Array<keyof typeof GRANT_STATUS_STYLES> = [];
  if (!grant.exists) {
    problems.push("missing");
  }
  if (grant.repointed) {
    problems.push("repointed");
  }
  return problems.length === 0 ? ["available"] : problems;
}

function PermissionGrantRow({
  grant,
  revoking,
  onRevoke,
}: {
  grant: PermissionGrantDto;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const pathId = useId();
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 rounded border border-zinc-200 bg-white px-3 py-2">
      <div className="min-w-0 flex-1">
        <p id={pathId} className="break-all font-mono text-[12px]">
          {grant.rootPath}
        </p>
        <p className="mt-0.5 break-words text-[11px] text-zinc-500">
          granted {formatDate(grant.grantedAt)}
          {grant.realPath !== grant.rootPath ? (
            <>
              {" · granted for real path "}
              <span className="break-all font-mono">{grant.realPath}</span>
            </>
          ) : null}
        </p>
        {grant.note !== undefined && grant.note !== "" && (
          <p className="mt-1 break-words text-[12px] text-zinc-600">{grant.note}</p>
        )}
        {grant.repointed && (
          <p className="mt-1 break-words text-[11px] text-amber-700">
            {grant.liveRealPath === null ? (
              "This path no longer resolves to the directory that was granted."
            ) : (
              <>
                {"This path now resolves to "}
                <span className="break-all font-mono">{grant.liveRealPath}</span>
                {"; the grant still applies only to the original real path."}
              </>
            )}
            {" Revoke it, then grant again if the new location is intended."}
          </p>
        )}
        <ul aria-label="Granted permissions" className="mt-1.5 flex flex-wrap gap-1">
          {grant.permissions.map((permission) => (
            <li
              key={permission}
              className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 font-mono text-[11px] text-indigo-700"
            >
              {permission}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {grantStatuses(grant).map((status) => (
          <span
            key={status}
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${GRANT_STATUS_STYLES[status]}`}
          >
            {status}
          </span>
        ))}
        <button
          type="button"
          onClick={onRevoke}
          disabled={revoking}
          aria-describedby={pathId}
          className="rounded border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {revoking ? "Revoking…" : "Revoke"}
        </button>
      </div>
    </li>
  );
}

/** Owns its query state so a permissions failure never blocks the rest of the page. */
function OperationGrantsSection() {
  const permissionsQuery = usePermissionsQuery();
  const revokeGrant = useRevokePermissionGrant();
  const policy = permissionsQuery.data;

  return (
    <section
      aria-labelledby="operation-grants-heading"
      className="mt-4 rounded-lg border border-zinc-200 bg-white p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-bold" id="operation-grants-heading">
          Operation grants
        </h3>
        {policy !== undefined && (
          <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600">
            {`policy v${policy.policyVersion}`}
          </span>
        )}
      </div>
      <p className="mt-1 max-w-3xl text-[13px] text-zinc-600">
        Read access under <code className="font-mono text-[12px]">$HOME</code> never authorizes
        writes or exports. Direct operations (<code className="font-mono text-[12px]">archive</code>
        , <code className="font-mono text-[12px]">unlink-symlink</code>,{" "}
        <code className="font-mono text-[12px]">remove-broken-symlink</code>,{" "}
        <code className="font-mono text-[12px]">restore</code>) require explicit per-directory
        grants stored in <code className="font-mono text-[12px]">permissions.json</code>. Filesystem
        roots, <code className="font-mono text-[12px]">$HOME</code>, and ancestors of{" "}
        <code className="font-mono text-[12px]">$HOME</code> are refused.
      </p>

      {policy?.recoveredFromCorruption === true && (
        <div
          role="alert"
          className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] font-medium text-amber-800"
        >
          permissions.json was corrupted, backed up, and reset to empty. No operations are
          authorized until grants are recreated.
        </div>
      )}

      <CreateGrantForm />

      {revokeGrant.isError && (
        <p role="alert" className="mt-3 text-[12px] text-red-700">
          Could not revoke grant: {revokeGrant.error.message}
        </p>
      )}

      {permissionsQuery.isPending && (
        <p className="mt-4 text-[13px] text-zinc-500">Loading operation grants…</p>
      )}
      {permissionsQuery.isError && (
        <p role="alert" className="mt-4 text-[12px] text-red-700">
          Failed to load operation grants: {permissionsQuery.error.message}
          {policy !== undefined && " The list below may be out of date."}
        </p>
      )}
      {policy === undefined ? null : policy.grants.length === 0 ? (
        <p className="mt-4 rounded border border-dashed border-zinc-300 px-4 py-6 text-center text-[13px] text-zinc-500">
          No explicit grants exist. Direct operations remain blocked until permissions are granted
          on a directory here.
        </p>
      ) : (
        <ul aria-label="Active grants" className="mt-4 space-y-2">
          {policy.grants.map((grant) => (
            <PermissionGrantRow
              key={grant.id}
              grant={grant}
              revoking={revokeGrant.isPending && revokeGrant.variables === grant.id}
              onRevoke={() => revokeGrant.mutate(grant.id)}
            />
          ))}
        </ul>
      )}
    </section>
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
          a shared skills directory that platform roots link into. Approving a root is one of the
          deliberate places where a raw path is accepted (alongside projects and operation grants);
          content reads still re-check this boundary on every request. Removing a root blocks reads
          immediately and drops its skills on the next rescan.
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

      <OperationGrantsSection />
    </div>
  );
}
