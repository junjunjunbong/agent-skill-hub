import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the committed fixtures/ directory. */
export const FIXTURES_DIR = fileURLToPath(new URL("../../fixtures", import.meta.url));

/**
 * Copies a committed fixture directory into a skills root inside a temp
 * home, e.g. installFixture(home, ".claude/skills", "valid-skill").
 * `fixtureRel` may point below a fixture (e.g. "duplicate-copy/first/dup-skill").
 */
export async function installFixture(
  homeDir: string,
  rootRel: string,
  fixtureRel: string,
  asName?: string,
): Promise<string> {
  const source = path.join(FIXTURES_DIR, ...fixtureRel.split("/"));
  const destination = path.join(
    homeDir,
    ...rootRel.split("/"),
    asName ?? path.basename(source),
  );
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(source, destination, { recursive: true });
  return destination;
}

/** Creates a symlink in a skills root whose target does not exist. */
export async function makeBrokenSymlink(
  homeDir: string,
  rootRel: string,
  name = "broken-skill",
): Promise<string> {
  const rootDir = path.join(homeDir, ...rootRel.split("/"));
  await fs.mkdir(rootDir, { recursive: true });
  const linkPath = path.join(rootDir, name);
  await fs.symlink(path.join(rootDir, "does-not-exist"), linkPath);
  return linkPath;
}

/**
 * Creates a container chain whose deepest symlink points back at an ancestor:
 * <root>/<name>/loop -> <root>/<name>. The walker must stop, not hang.
 */
export async function makeSymlinkCycle(
  homeDir: string,
  rootRel: string,
  name = "cycle-dir",
): Promise<string> {
  const containerDir = path.join(homeDir, ...rootRel.split("/"), name);
  await fs.mkdir(containerDir, { recursive: true });
  await fs.symlink(containerDir, path.join(containerDir, "loop"));
  return containerDir;
}

/** Generates `count` minimal valid skills inside one root (plan §19 scale). */
export async function makeLargeLibrary(
  homeDir: string,
  rootRel: string,
  count: number,
): Promise<string> {
  const rootDir = path.join(homeDir, ...rootRel.split("/"));
  await fs.mkdir(rootDir, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const skillName = `lib-skill-${String(index).padStart(4, "0")}`;
    const skillDir = path.join(rootDir, skillName);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: generated large-library fixture #${index}\n---\n\n# ${skillName}\n`,
      "utf8",
    );
  }
  return rootDir;
}
