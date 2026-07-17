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
| yaml            | ISC     |
| zod             | MIT     |

Bundled into the static UI (`dist/web`, shipped compiled in the npm package):

| Package                  | License |
| ------------------------ | ------- |
| react                    | MIT     |
| react-dom                | MIT     |
| @tanstack/react-query    | MIT     |
| @tanstack/react-virtual  | MIT     |
| react-markdown           | MIT     |
| remark-gfm               | MIT     |

plus their transitive unified/remark/micromark ecosystem packages (MIT) and
CSS generated with Tailwind CSS (MIT). Other development dependencies (Vite,
ESLint, Prettier, Vitest, TypeScript, and others) are used at build/test time
only and are not distributed. Run `pnpm licenses list` for the full, current
tree.
