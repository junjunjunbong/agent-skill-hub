# Skill fixtures (plan §16)

Static skill directories used by the test suite. Tests copy these into a
throwaway home directory (`tests/helpers/skill-fixtures.ts`) — they are never
scanned in place.

| Fixture                | Purpose                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `valid-skill`          | Well-formed skill with scripts and references                       |
| `invalid-frontmatter`  | Broken YAML; must stay visible with an `invalid-frontmatter` issue  |
| `missing-skill-md`     | Directory in a skills root without `SKILL.md` (H002 input)          |
| `duplicate-copy`       | Two byte-identical copies; must collapse into ONE variant           |
| `conflicting-variants` | Same name, different content; must stay TWO variants in one group   |
| `nested-skills`        | Skill containing another `SKILL.md` deeper inside (H009 input)      |
| `broken-symlink`       | Generated at test time (see below)                                  |
| `symlink-cycle`        | Generated at test time (see below)                                  |
| `large-library`        | Generated at test time (see below)                                  |

## Generated fixtures

Symlink-based fixtures (`broken-symlink`, `symlink-cycle`) and the large
library (1,000 skills) are **created programmatically** by
`tests/helpers/skill-fixtures.ts` instead of being committed:

- committed symlinks break checkouts on Windows runners without symlink
  privileges (plan targets win32 CI in Phase 6), and
- a thousand committed directories would bloat the repository for no extra
  coverage.

The directories here only document that contract.
