# symlink-cycle

Created at test time by `makeSymlinkCycle()` in
`tests/helpers/skill-fixtures.ts`. The generated fixture is a directory chain
whose deepest symlink points back at an ancestor; the walker's real-path
visited set must stop the recursion (plan §9.3) and record a `symlink-cycle`
issue instead of hanging.
