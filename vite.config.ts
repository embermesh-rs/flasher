import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
    // Two pages: the flasher and "Update a T-Deck over Bluetooth" (update.html).
    rolldownOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        update: resolve(import.meta.dirname, "update.html"),
      },
    },
  },
  // The Argon2id worker is a same-origin module worker file (CSP: script-src 'self').
  worker: { format: "es" },
});
