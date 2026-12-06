import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.ts"],
    globals: true,
    poolOptions: {
      threads: {
        minThreads: 1,
        maxThreads: 4,
      },
      forks: {
        minForks: 1,
        maxForks: 4,
      },
    },
  },
  resolve: {
    alias: {
      obsidian: "obsidian-test-mocks/obsidian",
    },
  },
});
