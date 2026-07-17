/**
 * Client-side inventory export (plan §6.2): downloads exactly what the
 * current filtered view shows. No server endpoint involved — the data is
 * already in the browser.
 */

function downloadBlob(filename: string, mime: string, content: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Keep the object URL alive until the browser has accepted the download.
  // Immediate revocation is unreliable in Safari/WebKit.
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadJson(filename: string, value: unknown): void {
  downloadBlob(filename, "application/json", `${JSON.stringify(value, null, 2)}\n`);
}

function csvEscape(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ""
      : Array.isArray(value)
        ? value.join("; ")
        : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Rows must be flat records; column order comes from `columns`. */
export function downloadCsv(
  filename: string,
  columns: string[],
  rows: Record<string, unknown>[],
): void {
  const lines = [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(",")),
  ];
  downloadBlob(filename, "text/csv", `${lines.join("\r\n")}\r\n`);
}
