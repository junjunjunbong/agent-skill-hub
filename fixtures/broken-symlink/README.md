# broken-symlink

Created at test time by `makeBrokenSymlink()` in
`tests/helpers/skill-fixtures.ts` (committed symlinks would break Windows
checkouts). The generated fixture is a symlink in a skills root whose target
does not exist; the scan must surface it as an instance with a
`broken-symlink` issue and keep going (Phase 2 exit criteria).
