import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // Backup tests run Argon2id at the real 64 MiB cost; shared CI runners need more than 5 s.
    testTimeout: 60_000,
  },
});
