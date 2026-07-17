import type { ReactNode } from "react";
import { HealthBadge, LinkTypeBadge, ScopeBadge } from "../components/InventoryBadges.js";
import { MarkdownView } from "../components/MarkdownView.js";
import { useSkillMdQuery, useVariantDetailQuery } from "../features/inventory/useInventory.js";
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

const KNOWN_FIELDS = ["name", "description", "version", "license", "compatibility"] as const;

export function SkillVariantPage({ variantId }: { variantId: string }) {
  const detail = useVariantDetailQuery(variantId);
  const firstWithSkillMd =
    detail.data?.instances.find((instance) => instance.skillMdPath !== null) ?? null;
  const skillMd = useSkillMdQuery(firstWithSkillMd?.id ?? null);

  if (detail.isPending) {
    return <p className="p-6 text-sm text-zinc-500">Loading skill…</p>;
  }
  if (detail.isError) {
    return (
      <div className="p-6">
        <p className="text-sm text-red-700" role="alert">
          {detail.error.message}
        </p>
        <a
          href={hrefTo(["skills"])}
          className="mt-2 inline-block text-[13px] text-indigo-700 underline"
        >
          ← Back to All Skills
        </a>
      </div>
    );
  }

  const { variant, group, instances } = detail.data;
  const issueCount = instances.reduce((sum, instance) => sum + instance.issues.length, 0);
  const worst =
    variant.health.errorCount > 0
      ? ("error" as const)
      : variant.health.warningCount > 0
        ? ("warning" as const)
        : variant.health.infoCount > 0
          ? ("info" as const)
          : null;

  return (
    <div className="p-6">
      <nav className="text-[12px]">
        <a href={hrefTo(["skills"])} className="text-indigo-700 underline">
          All Skills
        </a>
        <span className="text-zinc-400"> / </span>
        <span className="text-zinc-600">{variant.name}</span>
      </nav>

      <header className="mt-2 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">{variant.name}</h2>
          <p className="mt-0.5 max-w-2xl text-[13px] text-zinc-600">
            {variant.description ?? "No description."}
          </p>
          <p className="mt-1 font-mono text-[11px] text-zinc-500">
            variant {shortHash(variant.id, 12)} · SKILL.md {shortHash(variant.skillMdHash)} ·
            manifest {shortHash(variant.manifestHash)}
            {group !== null && ` · group ${group.normalizedName}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={hrefTo(["prompts"], { variant: variant.id, action: "edit" })}
            className="rounded border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-[12px] font-semibold text-indigo-700 hover:bg-indigo-100"
          >
            Edit prompt
          </a>
          <a
            href={hrefTo(["prompts"], { variant: variant.id, action: "archive" })}
            className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-100"
          >
            Archive or delete prompt
          </a>
          <HealthBadge severity={worst} count={issueCount} />
        </div>
      </header>

      <Section title="Frontmatter">
        {variant.rawFrontmatterPreview !== null ? (
          <>
            <p className="text-[12px] text-amber-700">
              Frontmatter could not be parsed — raw head of the file shown instead (the skill stays
              listed, plan §9.4).
            </p>
            <pre className="mt-2 overflow-x-auto rounded bg-zinc-950 p-3 text-[12px] text-zinc-100">
              {variant.rawFrontmatterPreview}
            </pre>
          </>
        ) : Object.keys(variant.frontmatter).length === 0 ? (
          <p className="text-[13px] text-zinc-500">No frontmatter fields.</p>
        ) : (
          <>
            <dl className="grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-2">
              {KNOWN_FIELDS.filter((field) => variant.frontmatter[field] !== undefined).map(
                (field) => (
                  <div key={field} className="flex gap-2">
                    <dt className="w-28 shrink-0 font-semibold text-zinc-500">{field}</dt>
                    <dd className="min-w-0 break-words text-zinc-800">
                      {String(variant.frontmatter[field])}
                    </dd>
                  </div>
                ),
              )}
            </dl>
            <details className="mt-3">
              <summary className="cursor-pointer text-[12px] font-semibold text-zinc-600">
                Raw frontmatter (all fields)
              </summary>
              <pre className="mt-2 overflow-x-auto rounded bg-zinc-950 p-3 text-[12px] text-zinc-100">
                {JSON.stringify(variant.frontmatter, null, 2)}
              </pre>
            </details>
          </>
        )}
      </Section>

      <Section title={`Instances (${instances.length})`}>
        <ul className="divide-y divide-zinc-100">
          {instances.map((instance) => (
            <li key={instance.id} className="flex flex-wrap items-center gap-2 py-2">
              <a
                href={hrefTo(["instances", instance.id])}
                className="min-w-0 flex-1 truncate font-mono text-[12px] text-indigo-700 underline"
              >
                {instance.lexicalPath}
              </a>
              <LinkTypeBadge linkType={instance.linkType} />
              <ScopeBadge scope={instance.scope} />
              <HealthBadge
                severity={
                  instance.issues.find((issue) => issue.severity === "error") !== undefined
                    ? "error"
                    : instance.issues.find((issue) => issue.severity === "warning") !== undefined
                      ? "warning"
                      : instance.issues.length > 0
                        ? "info"
                        : null
                }
                count={instance.issues.length}
              />
              <button
                type="button"
                aria-label={`Copy path ${instance.lexicalPath}`}
                onClick={() => void copyToClipboard(instance.lexicalPath)}
                className="rounded border border-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100"
              >
                ⧉ copy
              </button>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="SKILL.md preview">
        {firstWithSkillMd === null ? (
          <p className="text-[13px] text-zinc-500">
            No instance of this variant has a readable SKILL.md.
          </p>
        ) : skillMd.isPending ? (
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

      <p className="mt-4 text-[11px] text-zinc-500">
        Latest instance change: {formatDate(instances[0]?.modifiedAt ?? null)}
      </p>
    </div>
  );
}
