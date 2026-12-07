import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
  },
  // The Argon2id worker is a same-origin module worker file (CSP: script-src 'self').
  worker: { format: "es" },
});
