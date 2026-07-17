import type {
  InstanceLinkType,
  IssueSeverity,
  SkillIssue,
  SkillScope,
} from "../../shared/contracts/skills.js";

// Every badge carries its state as text so nothing is color-only (plan §19).

const SEVERITY_STYLES: Record<IssueSeverity | "ok", string> = {
  error: "bg-red-50 text-red-700 border-red-200",
  warning: "bg-amber-50 text-amber-700 border-amber-200",
  info: "bg-sky-50 text-sky-700 border-sky-200",
  ok: "bg-emerald-50 text-emerald-700 border-emerald-200",
};

export function HealthBadge({
  severity,
  count,
}: {
  severity: IssueSeverity | null;
  count?: number;
}) {
  const kind = severity ?? "ok";
  return (
    <span
      className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${SEVERITY_STYLES[kind]}`}
    >
      {kind === "ok" ? "ok" : count !== undefined && count > 1 ? `${kind} ×${count}` : kind}
    </span>
  );
}

export function IssueList({ issues }: { issues: SkillIssue[] }) {
  if (issues.length === 0) {
    return <HealthBadge severity={null} />;
  }
  return (
    <ul className="space-y-1">
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${index}`} className="flex items-start gap-2">
          <HealthBadge severity={issue.severity} />
          <span className="min-w-0 text-[12px] text-zinc-700">
            <code className="rounded bg-zinc-100 px-1 text-[11px]">{issue.code}</code>{" "}
            {issue.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

const LINK_TYPE_STYLES: Record<InstanceLinkType, string> = {
  directory: "bg-zinc-100 text-zinc-600 border-zinc-200",
  symlink: "bg-violet-50 text-violet-700 border-violet-200",
  junction: "bg-violet-50 text-violet-700 border-violet-200",
  file: "bg-zinc-100 text-zinc-600 border-zinc-200",
  unknown: "bg-amber-50 text-amber-700 border-amber-200",
};

export function LinkTypeBadge({ linkType }: { linkType: InstanceLinkType }) {
  return (
    <span
      className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium ${LINK_TYPE_STYLES[linkType]}`}
    >
      {linkType}
    </span>
  );
}

export function ScopeBadge({ scope }: { scope: SkillScope }) {
  return (
    <span className="inline-block rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
      {scope}
    </span>
  );
}

/** Compact platform id chips with a +N overflow marker. */
export function PlatformChips({ platformIds, max = 3 }: { platformIds: string[]; max?: number }) {
  if (platformIds.length === 0) {
    return <span className="text-[11px] text-zinc-400">none</span>;
  }
  const shown = platformIds.slice(0, max);
  const rest = platformIds.length - shown.length;
  return (
    <span className="inline-flex flex-wrap items-center gap-1" title={platformIds.join(", ")}>
      {shown.map((platformId) => (
        <span
          key={platformId}
          className="inline-block rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700"
        >
          {platformId}
        </span>
      ))}
      {rest > 0 && <span className="text-[11px] text-zinc-500">+{rest}</span>}
    </span>
  );
}
