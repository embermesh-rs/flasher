# End-to-end scripts (Playwright)

Standalone scripts for UI checks and UX screenshots. They are **not** part of `npm test`, and
`test/e2e` is excluded from `tsc`, eslint and prettier. Nothing here touches hardware: the default page
gets a stub `navigator.serial` that never lists or opens a port, and device states use the
simulated node at `?demo=1`. The action tabs show only for a connected node, so outside the demo the
scripts see the board list and the chosen board, not the tabs.

No browser or driver is installed by this repo. Playwright and axe-core are resolved with Node's
normal lookup, so point `NODE_PATH` at a `node_modules` that has `playwright` and `axe-core`
(for example `NODE_PATH=/home/zevaryx/projects/snip/web/node_modules`) and have Chromium installed.

## Run

```bash
npm ci && npm run build
npx vite preview --port 4173 --strictPort &   # the built app (FLASHER_URL, default :4173)
npx vite --port 5174 --strictPort &           # dev server, only for harness/dialogs.html (HARNESS_URL)

export NODE_PATH=/path/to/node_modules
node test/e2e/checks.mjs                # goal checks; PASS/FAIL lines, exit 1 on failure
node test/e2e/backup-viewer.mjs         # the T-Deck backup page
node test/e2e/leave-guard.mjs           # leaving or staying during a run (CHANNEL=chromium: the full browser)
node test/e2e/axe.mjs                   # axe-core over the main screens
node test/e2e/screenshots.mjs [filter]  # SHOT_DIR=... (default: the session scratchpad ux/)
```

`screenshots.mjs` writes `<theme>-<viewport>-<scene>.png` (light/dark x desktop 1280x800 /
mobile 390x844, deviceScaleFactor 1, or `SHOT_DPR`).

`harness/dialogs.html` opens the app's real dialogs (`src/ui/userport.ts`) with the strings the
operations use, for dialogs the demo cannot reach.

## Not reachable in this checkout

The build has no firmware mirror (no `/firmware/*` proxy answers, so the release list is unavailable), so Install
and the Bootloader (OTAFIX) Go buttons stay disabled: the OTAFIX pin, power warning and
"start fresh needs a saved backup" flow cannot be exercised until a signed release is present.
