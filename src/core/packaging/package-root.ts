import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Walks upward from a module URL until it finds the package.json of this
 * package. Works both from src/ (tsx) and from dist/node/ (compiled).
 */
export function findPackageRoot(fromUrl: string): string {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (let i = 0; i < 10; i += 1) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { name?: string };
        if (parsed.name === "agent-skill-hub") {
          return dir;
        }
      } catch {
        // Ignore unrelated/broken package.json files and keep walking up.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  throw new Error("could not locate the agent-skill-hub package root");
}
