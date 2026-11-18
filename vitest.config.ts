import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // DB-backed tests share one database; run files serially.
    fileParallelism: false,
    testTimeout: 20_000,
    env: { DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/pooled_test" },
  },
});
