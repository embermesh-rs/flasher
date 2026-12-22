import path from "node:path";
import { defineConfig } from "vitest/config";

// EM_WEB_DIR runs the suite against another em-web build (the next version, before it is vendored)
// instead of vendor/em-web: `EM_WEB_DIR=/path/to/em-web npm test`. test/load-em.ts reads it too.
const emWebDir = process.env["EM_WEB_DIR"];

export default defineConfig({
  ...(emWebDir === undefined || emWebDir === ""
    ? {}
    : {
        resolve: {
          alias: [
            {
              find: /^(?:\.\.\/)+vendor\/em-web\//,
              replacement: `${path.resolve(emWebDir)}/`,
            },
          ],
        },
      }),
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // Backup tests run Argon2id at the real 64 MiB cost; shared CI runners need more than 5 s.
    testTimeout: 60_000,
  },
});
