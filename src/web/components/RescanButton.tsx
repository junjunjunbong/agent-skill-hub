import { useRunScan } from "../features/inventory/useInventory.js";

export function RescanButton() {
  const runScan = useRunScan();
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => runScan.mutate()}
        disabled={runScan.isPending}
        className="rounded border border-zinc-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
      >
        {runScan.isPending ? "Scanning…" : "Rescan"}
      </button>
      {runScan.isError && (
        <span role="alert" className="text-[12px] text-red-700">
          {runScan.error.message}
        </span>
      )}
    </span>
  );
}
