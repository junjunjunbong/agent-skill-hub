import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.spec.ts", "tests/**/*.spec.tsx"],
    environment: "node",
    // Unbounded forks (one per core) can OOM on busy machines and add no
    // speed on 2-4 core CI runners; four workers keeps peak memory flat.
    maxWorkers: 4,
    // Heavy NTFS fsync/rename tests on shared Windows runners routinely cross 5s.
    testTimeout: 20_000,
  },
});
