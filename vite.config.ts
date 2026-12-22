import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
    // Three pages: the flasher, "Update a T-Deck over Bluetooth" (update.html), and the settings
    // form with the serial terminal (configure.html).
    rolldownOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        update: resolve(import.meta.dirname, "update.html"),
        configure: resolve(import.meta.dirname, "configure.html"),
      },
    },
  },
  // The Argon2id worker is a same-origin module worker file (CSP: script-src 'self').
  worker: { format: "es" },
});
