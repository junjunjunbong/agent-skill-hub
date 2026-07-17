import type { PlatformDetectionStatus, RootPathStatus } from "../../shared/contracts/platforms.js";

// Every badge carries its status as text so state is never color-only (plan §19).
const ROOT_STATUS_STYLES: Record<RootPathStatus, string> = {
  missing: "bg-zinc-100 text-zinc-500 border-zinc-200",
  "exists-empty": "bg-sky-50 text-sky-700 border-sky-200",
  "exists-with-skills": "bg-emerald-50 text-emerald-700 border-emerald-200",
  "permission-denied": "bg-red-50 text-red-700 border-red-200",
  "external-symlink": "bg-amber-50 text-amber-700 border-amber-200",
  "user-disabled": "bg-zinc-100 text-zinc-400 border-zinc-200",
};

export function RootStatusBadge({ status }: { status: RootPathStatus }) {
  return (
    <span
      className={`inline-block rounded border px-1.5 py-0.5 text-[11px] font-medium ${ROOT_STATUS_STYLES[status]}`}
    >
      {status}
    </span>
  );
}

export function DetectionBadge({ detection }: { detection: PlatformDetectionStatus }) {
  const detected = detection === "detected";
  return (
    <span
      className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
        detected
          ? "bg-emerald-50 text-emerald-700 border-emerald-200"
          : "bg-zinc-50 text-zinc-500 border-zinc-200"
      }`}
    >
      {detected ? "detected" : "not detected"}
    </span>
  );
}

export function CategoryBadge({ category }: { category: string }) {
  return (
    <span className="inline-block rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
      {category}
    </span>
  );
}
