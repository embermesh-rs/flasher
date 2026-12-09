# em-web (vendored)

Built by hand: no signed release ships decryptBackup yet. `scripts/update-em-web.mjs <tag>`
replaces this directory from a signed release once one does (after embermesh PR 33 lands).

- Base: release v1.19.0.1-rc.3, source commit 37c1d7f90599ae6126b3f7bfd623fc6b38933305 (embermesh-rs/embermesh), so the board list matches rc.3
- Plus: em-age and em-web from embermesh feat/tdeck-ui (PR 33), which add the decryptBackup export; em-age is added to the workspace and Cargo.lock only gains em-age's dependencies
- Build script: .github/scripts/build-em-web.sh
- wasm-bindgen: 0.2.130

Files:

- em_web.d.ts sha256 2a8a6e960f4697608334bbda89571efef8dd7048097536aaa98f0afa2c38c516
- em_web.js sha256 a6353e96796fd1dab5d50cab0adffe69896e6a9e652035dcc2b3e6fed78dcd1c
- em_web_bg.wasm sha256 cdf30c7ea2c4d13eb035da9924158663ef53ee08ff4c9e0dbe9ed89b69bb49d4
- em_web_bg.wasm.d.ts sha256 485bcc96e4e21745da20e7d8c1380b21f8bd97bd6fa2c5410dedf652a535074e
