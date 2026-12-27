import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The team product has its own package, config and test run.
    exclude: [...configDefaults.exclude, "team/**"],
    // Each test file needs its own process: changing HOME has no effect inside a worker thread.
    pool: "forks",
    // Many tests start npm or the CLI, which can take several times longer on a busy machine than the
    // default limit of 5 seconds allows. The limit only has to catch a test that hangs.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: ["test/support/isolate-home.ts"],
  },
});
