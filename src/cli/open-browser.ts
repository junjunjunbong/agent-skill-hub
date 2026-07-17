import { spawn } from "node:child_process";

/** Best-effort local browser launch; failures never break the server. */
export function openBrowser(url: string): void {
  let command: string;
  let args: string[];
  if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", url];
  } else {
    command = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.once("error", () => {});
    child.unref();
  } catch {
    // Headless environment — the printed URL is enough.
  }
}
