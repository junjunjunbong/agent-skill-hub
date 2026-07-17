# Third-party notices

## skills-manage (upstream reference)

- Repository: <https://github.com/iamzhihuix/skills-manage>
- Baseline commit: `467d0423beaf71a31c520d4e3795ec88acae5ab2` (version `0.10.0`)
- License: Apache License 2.0

Agent Skill Hub is an independent implementation, not a fork. No source files
were copied verbatim from the upstream repository. The following was derived
from it and is marked with provenance comments in the source:

- The built-in platform registry data (platform ids, display names, global and
  project skill path candidates) in
  [`src/core/platform-registry/builtin-platforms.data.ts`](src/core/platform-registry/builtin-platforms.data.ts),
  derived from the upstream built-in agent registry (`src-tauri/src/db.rs` at
  the baseline commit).
- Concepts referenced in the development plan: platform/skill path registry,
  `SKILL.md` discovery, symlink/copy/original distinction, project recursion,
  read-only plugin observation, and duplicate/conflict modeling.

## npm dependencies

Runtime dependencies (installed with the package):

| Package         | License |
| --------------- | ------- |
| fastify         | MIT     |
| @fastify/static | MIT     |
| zod             | MIT     |

Development dependencies (React, Vite, Tailwind CSS, TanStack Query, ESLint,
Prettier, Vitest, TypeScript, and others) are used at build/test time or are
bundled into the static UI; each is licensed under its own terms (MIT or
similarly permissive). Run `pnpm licenses list` for the full, current tree.
