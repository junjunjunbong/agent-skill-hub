/**
 * Suppresses Node 22's one-line ExperimentalWarning for the built-in
 * `node:sqlite` module so CLI stdout/stderr and piped JSON stay clean.
 * All other warnings pass through untouched.
 *
 * Import this module FIRST in CLI entrypoints so it executes before any
 * transitive import touches `node:sqlite`.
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
