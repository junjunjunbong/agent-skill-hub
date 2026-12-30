import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  GeneratedPrompt,
  PromptAction,
  PromptAgentFlavor,
  PromptMode,
} from "../../shared/contracts/prompts.js";
import { EmptyScanState } from "../components/EmptyScanState.js";
import { LinkTypeBadge, ScopeBadge } from "../components/InventoryBadges.js";
import { RescanButton } from "../components/RescanButton.js";
import {
  useInstancesQuery,
  usePromptHistoryQuery,
  usePromptPreview,
  usePromptTemplatesQuery,
  useSkillVariantsQuery,
} from "../features/inventory/useInventory.js";
import { copyToClipboard, formatDate, shortHash } from "../lib/format.js";
import { hrefTo } from "../lib/router.js";

const ACTIONS: PromptAction[] = [
  "inspect",
  "edit",
  "disable",
  "unlink",
  "archive",
  "delete",
  "repair-link",
];

const RISK_STYLES = {
  low: "border-emerald-200 bg-emerald-50 text-emerald-700",
  medium: "border-amber-200 bg-amber-50 text-amber-700",
  high: "border-red-200 bg-red-50 text-red-700",
} as const;

function validAction(value: string): PromptAction {
  return ACTIONS.includes(value as PromptAction) ? (value as PromptAction) : "inspect";
}

function ResultPanel({ generated }: { generated: GeneratedPrompt }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <section aria-label="Prompt preview" className="rounded-lg border border-zinc-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold">{generated.title}</h3>
          <p className="mt-1 font-mono text-[10px] text-zinc-500">
            snapshot {shortHash(generated.generatedFromSnapshotId, 18)}
          </p>
        </div>
        <span
          className={`rounded-full border px-2.5 py-1 text-[11px] font-bold uppercase ${RISK_STYLES[generated.riskLevel]}`}
        >
          {generated.riskLevel} risk
        </span>
      </div>

      <div className="mt-4 grid gap-3 lg:grid-cols-2">
        <div>
          <h4 className="text-[11px] font-bold text-zinc-500 uppercase">Affected paths</h4>
          <ul className="mt-1 space-y-1 text-[11px]">
            {generated.affectedPaths.map((path) => (
              <li key={path} className="break-all rounded bg-zinc-100 px-2 py-1 font-mono">
                {path}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h4 className="text-[11px] font-bold text-zinc-500 uppercase">Platform impact</h4>
          <p className="mt-1 text-[12px] text-zinc-700">
            {generated.affectedPlatforms.length === 0
              ? "No platform observations"
              : generated.affectedPlatforms.join(", ")}
          </p>
          <h4 className="mt-3 text-[11px] font-bold text-zinc-500 uppercase">Safety warnings</h4>
          {generated.warnings.length === 0 ? (
            <p className="mt-1 text-[12px] text-zinc-500">No additional warnings.</p>
          ) : (
            <ul className="mt-1 list-disc space-y-1 pl-4 text-[12px] text-amber-800">
              {generated.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="mt-4 flex items-center justify-between gap-3">
        <h4 className="text-[11px] font-bold text-zinc-500 uppercase">Agent prompt</h4>
        <button
          type="button"
          onClick={() => {
            void copyToClipboard(generated.prompt).then((copied) => {
              setCopyState(copied ? "copied" : "failed");
              window.setTimeout(() => setCopyState("idle"), 1_500);
            });
          }}
          className="rounded border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-[12px] font-semibold text-indigo-700 hover:bg-indigo-100"
        >
          {copyState === "copied"
            ? "Copied"
            : copyState === "failed"
              ? "Copy failed"
              : "Copy prompt"}
        </button>
      </div>
      <textarea
        aria-label="Generated agent prompt"
        readOnly
        value={generated.prompt}
        className="mt-2 h-96 w-full resize-y rounded border border-zinc-300 bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100"
      />

      <div className="mt-4 rounded border border-indigo-100 bg-indigo-50 p-3 text-[12px] text-indigo-900">
        After the agent finishes, run Rescan and inspect Changes. The prompt itself never writes to
        the filesystem.
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <RescanButton />
          <a href={hrefTo(["changes"])} className="font-semibold underline">
            Open Changes
          </a>
        </div>
      </div>
    </section>
  );
}

export function PromptCenterPage({
  initialVariantId = "",
  initialInstanceId = "",
  initialAction = "inspect",
}: {
  initialVariantId?: string;
  initialInstanceId?: string;
  initialAction?: string;
}) {
  const variantsQuery = useSkillVariantsQuery();
  const instancesQuery = useInstancesQuery();
  const templatesQuery = usePromptTemplatesQuery();
  const historyQuery = usePromptHistoryQuery();
  const preview = usePromptPreview();
  const [variantId, setVariantId] = useState(initialVariantId);
  const [instanceIds, setInstanceIds] = useState<string[]>(
    initialInstanceId === "" ? [] : [initialInstanceId],
  );
  const [platformIds, setPlatformIds] = useState<string[]>([]);
  const [action, setAction] = useState<PromptAction>(validAction(initialAction));
  const [mode, setMode] = useState<PromptMode>("safe");
  const [agentFlavor, setAgentFlavor] = useState<PromptAgentFlavor>("generic");
  const [instruction, setInstruction] = useState("");
  const [saveHistory, setSaveHistory] = useState(false);

  const variants = variantsQuery.data?.variants ?? [];
  const activeVariantId = variants.some((variant) => variant.id === variantId)
    ? variantId
    : (variants.find((variant) => variant.id === initialVariantId)?.id ?? variants[0]?.id ?? "");
  const variantInstances = useMemo(
    () =>
      (instancesQuery.data?.instances ?? []).filter(
        (instance) => instance.variantId === activeVariantId,
      ),
    [activeVariantId, instancesQuery.data?.instances],
  );
  // Memoized so the pending-data fallback keeps one stable [] identity:
  // a fresh array here would re-fire the platform-reset effect every render
  // and spin the page into an unbounded re-render loop while loading.
  const observations = useMemo(
    () => instancesQuery.data?.observations ?? [],
    [instancesQuery.data?.observations],
  );
  const selectedSet = new Set(instanceIds);
  const availablePlatforms = useMemo(
    () =>
      [
        ...new Set(
          observations
            .filter((observation) => selectedSet.has(observation.instanceId))
            .map((observation) => observation.platformId),
        ),
      ].sort(),
    // The joined string is stable and prevents platform checkboxes resetting on unrelated renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [observations, instanceIds.join("\0")],
  );

  useEffect(() => {
    // Only a deep link preselects a target. Defaulting to every instance would
    // let an unreviewed click generate a prompt that mutates all copies.
    const preferred = variantInstances.some((instance) => instance.id === initialInstanceId)
      ? [initialInstanceId]
      : [];
    setInstanceIds(preferred);
  }, [activeVariantId, instancesQuery.data?.scanId, initialInstanceId, variantInstances]);

  useEffect(() => {
    // Identity-stable no-op when the content is unchanged, so a recomputed
    // but equal platform list can never feed a setState/render cycle.
    setPlatformIds((previous) =>
      previous.length === availablePlatforms.length &&
      previous.every((id, index) => id === availablePlatforms[index])
        ? previous
        : availablePlatforms,
    );
  }, [availablePlatforms]);

  const templates = templatesQuery.data?.templates ?? [];
  const currentTemplate = templates.find((template) => template.action === action);
  const loading = variantsQuery.isPending || instancesQuery.isPending || templatesQuery.isPending;
  const error = variantsQuery.error ?? instancesQuery.error ?? templatesQuery.error;

  if (loading) {
    return <p className="p-6 text-sm text-zinc-500">Loading Prompt Center…</p>;
  }
  if (error !== null) {
    return (
      <p className="p-6 text-sm text-red-700" role="alert">
        Failed to load Prompt Center: {error.message}
      </p>
    );
  }
  if (variantsQuery.data?.scanId === null || variants.length === 0) {
    return <EmptyScanState subject="Prompt templates" />;
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    preview.mutate({
      action,
      targetVariantId: activeVariantId,
      selectedInstanceIds: instanceIds,
      selectedPlatformIds: platformIds,
      ...(instruction.trim() === "" ? {} : { userInstruction: instruction.trim() }),
      mode,
      agentFlavor,
      saveHistory,
    });
  };

  return (
    <div className="p-4 sm:p-6">
      <header>
        <h2 className="text-lg font-bold">Prompt Center</h2>
        <p className="mt-1 max-w-3xl text-[13px] text-zinc-600">
          Generate a deterministic, snapshot-grounded action prompt. Agent Skill Hub calculates
          impact and warnings but remains read-only.
        </p>
      </header>

      <div className="mt-4 grid gap-4 2xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-4">
          <form onSubmit={submit} className="rounded-lg border border-zinc-200 bg-white p-4">
            <div className="grid gap-4 lg:grid-cols-2">
              <label className="text-[12px] font-semibold text-zinc-600">
                Skill variant
                <select
                  aria-label="Skill variant"
                  value={activeVariantId}
                  onChange={(event) => setVariantId(event.target.value)}
                  className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-2 font-normal"
                >
                  {variants.map((variant) => (
                    <option key={variant.id} value={variant.id}>
                      {variant.name} · {variant.instanceIds.length} instance(s) ·{" "}
                      {shortHash(variant.id)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-[12px] font-semibold text-zinc-600">
                Action
                <select
                  aria-label="Prompt action"
                  value={action}
                  onChange={(event) => setAction(validAction(event.target.value))}
                  className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-2 font-normal"
                >
                  {templates.map((template) => (
                    <option key={template.action} value={template.action}>
                      {template.label}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-[11px] font-normal text-zinc-500">
                  {currentTemplate?.description}
                </span>
              </label>
            </div>

            <fieldset className="mt-4">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[12px] font-bold text-zinc-700">Instances in scope</legend>
                <button
                  type="button"
                  onClick={() =>
                    setInstanceIds(
                      instanceIds.length === variantInstances.length
                        ? []
                        : variantInstances.map((instance) => instance.id),
                    )
                  }
                  className="text-[11px] font-semibold text-indigo-700 underline"
                >
                  {instanceIds.length === variantInstances.length ? "Clear all" : "Select all"}
                </button>
              </div>
              <div className="mt-2 space-y-2">
                {variantInstances.map((instance) => (
                  <label
                    key={instance.id}
                    className="flex items-start gap-2 rounded border border-zinc-200 p-2 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      checked={selectedSet.has(instance.id)}
                      onChange={(event) =>
                        setInstanceIds((current) =>
                          event.target.checked
                            ? [...current, instance.id]
                            : current.filter((id) => id !== instance.id),
                        )
                      }
                      className="mt-1"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-all font-mono text-[11px]">
                        {instance.lexicalPath}
                      </span>
                      <span className="mt-1 flex flex-wrap gap-1">
                        <LinkTypeBadge linkType={instance.linkType} />
                        <ScopeBadge scope={instance.scope} />
                        <span className="text-[11px] text-zinc-500">
                          {instance.readOnly ? "read-only" : "writable"}
                        </span>
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset className="mt-4">
              <legend className="text-[12px] font-bold text-zinc-700">Platform scope</legend>
              <p className="mt-0.5 text-[11px] text-zinc-500">
                A shared path may still affect observers outside a narrower selection.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {availablePlatforms.length === 0 ? (
                  <span className="text-[12px] text-zinc-500">
                    {instanceIds.length === 0
                      ? "Select an instance to see its observing platforms."
                      : "No platform observations."}
                  </span>
                ) : (
                  availablePlatforms.map((platformId) => (
                    <label
                      key={platformId}
                      className="flex items-center gap-1.5 rounded border border-zinc-200 px-2 py-1 text-[12px]"
                    >
                      <input
                        type="checkbox"
                        checked={platformIds.includes(platformId)}
                        onChange={(event) =>
                          setPlatformIds((current) =>
                            event.target.checked
                              ? [...current, platformId]
                              : current.filter((id) => id !== platformId),
                          )
                        }
                      />
                      {platformId}
                    </label>
                  ))
                )}
              </div>
              {availablePlatforms.length > 0 && platformIds.length === 0 && (
                <p className="mt-2 text-[11px] text-amber-700">
                  Select at least one observed platform before generating a prompt.
                </p>
              )}
            </fieldset>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-[12px] font-semibold text-zinc-600">
                Agent template
                <select
                  aria-label="Agent template"
                  value={agentFlavor}
                  onChange={(event) => setAgentFlavor(event.target.value as PromptAgentFlavor)}
                  className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-2 font-normal"
                >
                  <option value="generic">Generic agent</option>
                  <option value="codex">Codex</option>
                  <option value="claude-code">Claude Code</option>
                </select>
              </label>
              <label className="text-[12px] font-semibold text-zinc-600">
                Safety mode
                <select
                  aria-label="Safety mode"
                  value={mode}
                  onChange={(event) => setMode(event.target.value as PromptMode)}
                  className="mt-1 block w-full rounded border border-zinc-300 bg-white px-2 py-2 font-normal"
                >
                  <option value="safe">Safe · stop on ambiguity</option>
                  <option value="advanced">Advanced · act within scope</option>
                </select>
              </label>
            </div>

            <label className="mt-4 block text-[12px] font-semibold text-zinc-600">
              User instruction {currentTemplate?.requiresInstruction ? "(required)" : "(optional)"}
              <textarea
                aria-label="User instruction"
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                maxLength={8_000}
                placeholder="Describe the intended outcome; never paste secrets."
                className="mt-1 h-24 w-full resize-y rounded border border-zinc-300 px-3 py-2 font-normal"
              />
            </label>

            <label className="mt-3 flex items-start gap-2 text-[12px] text-zinc-600">
              <input
                type="checkbox"
                checked={saveHistory}
                onChange={(event) => setSaveHistory(event.target.checked)}
                className="mt-0.5"
              />
              Save metadata to prompt history. Prompt text and user instructions are never stored.
            </label>

            {preview.isError && (
              <p className="mt-3 text-[12px] text-red-700" role="alert">
                {preview.error.message}
              </p>
            )}
            <button
              type="submit"
              disabled={
                preview.isPending ||
                instanceIds.length === 0 ||
                (availablePlatforms.length > 0 && platformIds.length === 0) ||
                (currentTemplate?.requiresInstruction === true && instruction.trim() === "")
              }
              className="mt-4 rounded bg-indigo-700 px-4 py-2 text-[12px] font-semibold text-white hover:bg-indigo-600 disabled:opacity-40"
            >
              {preview.isPending ? "Calculating impact…" : "Generate preview"}
            </button>
          </form>

          {preview.data !== undefined && <ResultPanel generated={preview.data.generated} />}
        </div>

        <aside className="rounded-lg border border-zinc-200 bg-white p-4 2xl:self-start">
          <h3 className="text-sm font-bold">Prompt history</h3>
          <p className="mt-1 text-[11px] text-zinc-500">Optional metadata only · newest first</p>
          {historyQuery.isPending ? (
            <p className="mt-4 text-[12px] text-zinc-500">Loading history…</p>
          ) : historyQuery.isError ? (
            <p className="mt-4 text-[12px] text-red-700" role="alert">
              {historyQuery.error.message}
            </p>
          ) : historyQuery.data.entries.length === 0 ? (
            <p className="mt-4 text-[12px] text-zinc-500">No saved prompt metadata.</p>
          ) : (
            <ol aria-label="Prompt history" className="mt-3 space-y-2">
              {historyQuery.data.entries.map((entry) => (
                <li key={entry.id} className="rounded border border-zinc-200 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold">{entry.title}</span>
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[9px] ${RISK_STYLES[entry.riskLevel]}`}
                    >
                      {entry.riskLevel}
                    </span>
                  </div>
                  <p className="mt-1 text-[10px] text-zinc-500">
                    {formatDate(entry.generatedAt)} · {entry.agentFlavor} · {entry.mode}
                  </p>
                  <p className="mt-1 text-[10px] text-zinc-500">
                    {entry.selectedInstanceIds.length} instances · {entry.affectedPlatformCount}{" "}
                    platforms · {entry.warningCount} warnings
                  </p>
                </li>
              ))}
            </ol>
          )}
        </aside>
      </div>
    </div>
  );
}
