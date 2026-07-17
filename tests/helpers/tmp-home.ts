import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface TmpHome {
  homeDir: string;
  cleanup: () => Promise<void>;
}

/**
 * Creates a throwaway home directory so tests never touch the real user home
 * (plan §23.3). The path is realpath-resolved because macOS tmpdirs live
 * behind a /var -> /private/var symlink.
 */
export async function makeTmpHome(prefix = "agent-skill-hub-test-"): Promise<TmpHome> {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const homeDir = await fs.realpath(created);
  return {
    homeDir,
    cleanup: async () => {
      await fs.rm(homeDir, { recursive: true, force: true });
    },
  };
}

/** Creates `<homeDir>/<rootRel>/<skillName>/SKILL.md` with minimal frontmatter. */
export async function addSkill(
  homeDir: string,
  rootRel: string,
  skillName: string,
): Promise<string> {
  const skillDir = path.join(homeDir, ...rootRel.split("/"), skillName);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: test fixture skill\n---\n\n# ${skillName}\n`,
    "utf8",
  );
  return skillDir;
}

export async function makeDir(homeDir: string, rel: string): Promise<string> {
  const dir = path.join(homeDir, ...rel.split("/"));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
