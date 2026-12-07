# EmberMesh web flasher

Static, Chromium-only (Web Serial) flasher for EmberMesh firmware. TypeScript, Vite.

Status: skeleton. Types are fixed in `src/*/types.ts`; drivers, operations and UI follow.

## Commands

- `npm ci` install
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`
- `npm run fetch` mirror the releases listed in `firmware.json` (verifies the signed manifest;
  refuses while `MANIFEST_PUBKEY_HEX` is the placeholder)

Design: see the private FLASHER-DESIGN document.
