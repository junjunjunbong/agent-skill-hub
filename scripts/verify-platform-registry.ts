/**
 * Standalone registry sanity check (plan §16 scripts/): validates the builtin
 * data file against the schema and prints a summary. Exits non-zero on any
 * violation so CI can gate on it.
 *
 * Checks are structural so that adding a platform needs no edit here; the exact
 * platform counts are pinned in tests/unit/platform-registry.spec.ts.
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

check(defs.length > 0, "the registry must not be empty");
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
const sharedRootReaders = defs.filter((d) =>
  d.globalRootCandidates.some((c) => c.path === "$HOME/.agents/skills"),
);
check(sharedMembers.length > 1, "the agents shared group needs at least two members");
check(
  sharedMembers.every((d) => sharedRootReaders.includes(d)),
  "every shared-group member must list $HOME/.agents/skills",
);
check(
  sharedRootReaders.every((d) => sharedMembers.includes(d)),
  "every platform listing $HOME/.agents/skills must join the shared group",
);
check(
  defs.every((d) =>
    d.detectionSignals.every((s) => (s.path === "$HOME/.agents") === (s.sharedRootOnly === true)),
  ),
  "exactly the $HOME/.agents detection signals must be marked sharedRootOnly",
);
check(
  SHARED_ROOT_GROUPS.some((g) => g.id === AGENTS_SHARED_ROOT_GROUP),
  "the agents shared root group must be defined",
);
check(!defs.some((d) => d.id === "central"), "Central Skills must not be modeled as a platform");

const coding = defs.filter((d) => d.category === "coding").length;
const lobster = defs.filter((d) => d.category === "lobster").length;
check(
  coding + lobster === defs.length,
  "builtin platforms must be categorized as coding or lobster, never custom",
);

const grok = defs.find((d) => d.id === "grok");
check(grok !== undefined, "Grok Build must be registered");
check(
  grok?.needsRuntimeVerification === true,
  "Grok Build must stay marked needsRuntimeVerification until checked against a real client",
);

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
