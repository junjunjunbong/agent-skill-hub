/**
 * Standalone registry sanity check (plan §16 scripts/): validates the builtin
 * data file against the schema and prints a summary. Exits non-zero on any
 * violation so CI can gate on it.
 */
import { loadBuiltinPlatforms } from "../src/core/platform-registry/load-builtin.js";
import {
  AGENTS_SHARED_ROOT_GROUP,
  SHARED_ROOT_GROUPS,
} from "../src/core/platform-registry/builtin-platforms.data.js";

const failures: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) {
    failures.push(message);
  }
}

const defs = loadBuiltinPlatforms();

check(defs.length === 59, `expected 59 builtin platforms, found ${defs.length}`);
check(new Set(defs.map((d) => d.id)).size === defs.length, "platform ids must be unique");
check(
  defs.every((d) => d.globalRootCandidates.length > 0),
  "every platform needs at least one global root candidate",
);
check(
  defs.every((d) => d.projectRootPatterns.length > 0),
  "every platform needs at least one project root pattern",
);

const sharedMembers = defs.filter((d) => d.sharedRootGroup === AGENTS_SHARED_ROOT_GROUP);
check(
  sharedMembers.length === 8,
  `expected 8 platforms in the "${AGENTS_SHARED_ROOT_GROUP}" shared group, found ${sharedMembers.length}`,
);
check(
  sharedMembers.every((d) => d.globalRootCandidates.some((c) => c.path === "$HOME/.agents/skills")),
  "every shared-group member must list $HOME/.agents/skills",
);
check(
  SHARED_ROOT_GROUPS.some((g) => g.id === AGENTS_SHARED_ROOT_GROUP),
  "the agents shared root group must be defined",
);
check(!defs.some((d) => d.id === "central"), "Central Skills must not be modeled as a platform");

const coding = defs.filter((d) => d.category === "coding").length;
const lobster = defs.filter((d) => d.category === "lobster").length;
check(coding === 53, `expected 53 coding platforms, found ${coding}`);
check(lobster === 6, `expected 6 lobster platforms, found ${lobster}`);

console.log(`platforms: ${defs.length} (${coding} coding, ${lobster} lobster)`);
console.log(
  `shared "${AGENTS_SHARED_ROOT_GROUP}" group: ${sharedMembers.map((d) => d.id).join(", ")}`,
);
console.log(
  `global candidates: ${defs.reduce((sum, d) => sum + d.globalRootCandidates.length, 0)}, ` +
    `unique templates: ${new Set(defs.flatMap((d) => d.globalRootCandidates.map((c) => c.path))).size}`,
);

if (failures.length > 0) {
  console.error("\nregistry verification FAILED:");
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}
console.log("\nregistry verification OK");
