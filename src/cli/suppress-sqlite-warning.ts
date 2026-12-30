/**
 * Suppresses Node 22's one-line ExperimentalWarning for the built-in
 * `node:sqlite` module so CLI stdout/stderr and piped JSON stay clean.
 * All other warnings pass through untouched.
 *
 * Importing this module first is NOT enough. Static ESM imports are hoisted: Node
 * loads the whole static graph, built-in modules such as `node:sqlite` included,
 * before it runs the body of any module, so also before the patch below. An
 * entrypoint therefore also has to load every module that reaches `node:sqlite`
 * with a dynamic `import()`, as `src/cli/index.ts` does.
 */
const originalEmitWarning = process.emitWarning.bind(process);

process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const name = typeof warning === "object" && warning !== null ? warning.name : args[0];
  const message =
    typeof warning === "object" && warning !== null ? warning.message : String(warning);
  if (name === "ExperimentalWarning" && /SQLite/i.test(message)) {
    return;
  }
  return (originalEmitWarning as (...params: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;
