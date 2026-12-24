# Security: what the flasher protects and what it does not

This page explains the trust model in plain words. Owners should read
[What signing does and does not protect](#what-signing-does-and-does-not-protect) and
[Backups hold your private key](#backups-hold-your-private-key). Maintainers also need
[Revoking a release](#revoking-a-release).

## How a firmware file is trusted

Each EmberMesh release publishes a `manifest.json` and a `manifest.json.sig`. The manifest lists
every file of the release with its size and SHA-256.

1. **The signature.** `manifest.json.sig` is an Ed25519 signature over the bytes
   `EMBERMESH-MANIFEST-1`, a zero byte, and then the exact bytes of `manifest.json`. The site has the
   public keys that may sign manifests built into it (`src/config/keys.ts`, a set, so keys can be
   rotated). A manifest that no pinned key signed is rejected. The signature file must be exactly 128
   lowercase hex characters, with an optional newline.
2. **The contents.** After the signature checks, the site parses the manifest. It rejects duplicate
   JSON keys, a tag that is not the directory's tag, unsafe file paths, and files over 64 MiB. A file
   kind the site does not know is ignored. The page does not compare the manifest's `prerelease` flag
   with GitHub's: only the maintainers' scripts (`npm run fetch` and `scripts/update-em-web.mjs`) do.
   The flag decides nothing here. Whether a release is a pre-release, the page reads from its tag.
3. **Each file.** Before a file is written to a node, its size and SHA-256 must equal the manifest's.
   The manifest, not the file name, says which board and role a file is for.
4. **The OTA key.** ESP32-S3 `.ota` packages carry their own signature, made with a second key (the OTA
   key). The manifest names it as `otaKey`, and it must equal the OTA public key pinned in
   `src/config/keys.ts`. The page checks the package's signed header for your board and role before
   it uses the app inside.
5. **nRF52840 packages.** The DFU package must be an EmberMesh one for the right device type and
   SoftDevice, and a bootloader package must carry the unlock revision. A bootloader update and the
   wipe tool only ever come from a signed release, never from a local file. If the page does not know
   the bootloader's Board-ID, the first confirmation of an action needs the typed word `UNKNOWN`, and
   an app comes only from a signed release or from the node's own backup.

The checks run in your browser, every time. Nothing from a release is written to a node before they
pass. The site's own server is not a trust anchor: `/firmware/*` is a same-origin caching proxy of the
GitHub releases (`deploy/`). It can serve a wrong, stale or hostile answer, and the page then rejects
it: the manifest signature must verify with a pinned key, and every file's size and SHA-256 must match
the signed manifest. Files that the release packs into its tools bundle (`tools/...` in the manifest)
are read out of `embermesh-tools-<tag>.tar.gz` in the browser (download capped at 32 MiB, unpacked
size at 128 MiB, at most 256 archive entries, regular files with the exact name only) and then pass
the same size and hash check. The list of releases (`/firmware/releases.json`) and the latest final
release (`/firmware/latest.json`) are not trusted either: they only decide which tags are offered, and
each is read with a 16 MiB cap and validated. A wrong or stale list can still offer an older release
that is genuinely signed. The page therefore refuses a release whose signed manifest tag is in
`firmware.json`'s `exclude` or below its `minimum`, and offers the tags sorted by version, not by
date. The newest final release is selected at first; a pre-release
only while there is no final. Those limits ship with the site image, not with the list.

The manifest key and the OTA key are different keys. The release workflow refuses to run if they are
equal.

## How the page checks an ESP32-S3 board

An image for the wrong board can drive a radio's pins or its power amplifier wrongly. Besides the chip,
the flash size and the partition table, the page makes the checks of `cargo xtask flash`, with the
rules in em-web:

- **PSRAM.** Every action reads the chip's eFuse words on the PSRAM in its package. A contradiction
  with the chosen board refuses, before anything else is read or written. A word that cannot be read
  (the chip's answer says so) is a warning, never taken as "no PSRAM".
- **The node's own firmware.** With an EmberMesh partition table, the page reads the start of the app
  the bootloader boots. Marked for another board: refused, backup or not. Another board's table and no
  mark for this one: refused. No mark on a board whose images all have one: an install needs a current
  backup of that node, and Back up, Erase and Restore refuse. A read that fails stops the action.
- **The backup.** A backup an install relies on must match the node's partition table now and, when the
  data is at stake, its bond store and `/lfs`.
- **A backup written whole.** Restore applies the same rules to the firmware in the backup. Recover, the
  last way back, refuses one marked for another board and asks about one that does not say its board.
- **The image.** A release file is bound to its board by the signed manifest. A local file marked for
  another board is refused, and so is an EmberMesh file without a mark for a board that marks its own,
  or with another board's flash layout.
  Other firmware has no mark, so there the page can only ask you.
- **The same chip.** The MAC is compared at every reconnect. Behind a CP2102 bridge (Heltec V3) it is
  the only thing that tells two boards apart.

A site whose em-web lacks these checks does not list, or connect to, the boards that need them.

Their limits:

- The eFuses do not tell a Heltec V3 from a T-Beam Supreme (both have none), or the 16 MB boards with
  8 MB of PSRAM (V4-R8, T-Beam 1W, Station G2, T-Deck, RAK3112) from each other. The T-Beam Supreme's radio
  version (SX1262 or LR1121) cannot be read either.
- A node that runs other firmware, or none, cannot be recognised at all. What you pick is then
  trusted.
- **Recover** accepts a node with any firmware on it, because it is the way back from a wrong image. It
  still checks the PSRAM and that the backup is this chip's own.
- Two nRF52840 boards of one model are told apart only while the browser knows both ports. When the page
  sees two that fit, it asks which one you mean, or refuses if it cannot tell which one it checked; it
  cannot see a port you never allowed.

## What signing does and does not protect

Signing protects against:

- a wrong or damaged file in the proxy cache;
- someone swapping a firmware file in the proxy cache or in transit without the signing key;
- a release that was not built and signed by the release workflow;
- mistakes: a file for another board or role, a stale release.

Signing does **not** protect against:

- **A compromised site.** The checks run in JavaScript that the site itself serves. Someone who
  controls the site (or its hosting or domain) can serve a page that skips the checks or pins their own
  keys. The keys are in the page's code, so a bad page defeats signing. Only use the official address
  and keep your browser up to date.
- **A stolen signing key.** Anyone with the manifest key can sign a manifest the site accepts. Anyone
  with the OTA key can sign a node update that nodes accept. The release workflow keeps both keys in a
  protected environment, but there is no second signature.
- **A bad release signed on purpose.** A signature says who signed it, not that the code is good.
- **Someone with your node in hand.** A modified board can claim to be any board. The flasher's board
  checks catch mistakes, not an attacker.
- **Files you choose yourself.** An **Unverified** file (one from your computer) is not signed or
  checked for who made it. The page checks that it fits your board and no more.
- **Backups.** See below.

The page also asks the browser for strict rules (a content security policy that allows only its own
scripts, and no outside requests), but those too come from the site.

## Backups hold your private key

A backup holds the node's private key and its other secrets. Anyone who gets the key can pretend to
be your node. On an ESP32-S3 that ran an observer, the backup also holds its WiFi password and MQTT
password.

- The page encrypts a backup by default and asks for a passphrase of at least 10 characters (counted
  in Unicode characters, after NFC normalisation), typed twice.
- Keep the passphrase apart from the file. If you lose it, the backup cannot be opened.
- Never commit a backup to git or post one in an issue.
- A file named `...-PLAINTEXT.tar` is not encrypted and not authenticated. Treat it as the key
  itself.

### Encryption details

An encrypted backup is a `.embackup` file: a 48-byte header followed by the encrypted archive.

| Offset | Size | Field                                            |
| ------ | ---- | ------------------------------------------------ |
| 0      | 4    | `EMBK`                                           |
| 4      | 1    | Version, 1                                       |
| 5      | 1    | Key derivation, 1 (Argon2id)                     |
| 6      | 2    | Reserved, 0                                      |
| 8      | 4    | Argon2 memory in KiB, little endian              |
| 12     | 4    | Argon2 passes, little endian                     |
| 16     | 4    | Argon2 lanes, little endian                      |
| 20     | 16   | Salt                                             |
| 36     | 12   | AES-GCM IV                                       |
| 48     | rest | AES-256-GCM ciphertext followed by a 16-byte tag |

- The key is 32 bytes of Argon2id (version 1.3) from the passphrase (NFC, UTF-8) and the salt, with
  memory 64 MiB (`m=65536` KiB), 3 passes (`t=3`) and 1 lane (`p=1`).
- The encryption is AES-256-GCM. The 48-byte header is the authenticated data, so changing the
  header breaks the tag.
- Every save draws a fresh random salt and IV.
- On opening, the file is decrypted in full and the tag checked before anything inside is read. A
  wrong passphrase and a changed file give the same error.
- The reader refuses a version or key-derivation it does not know, non-zero reserved bytes, and
  settings below the minimum above. It refuses settings over 256 MiB, 16 passes or 4 lanes. For
  settings above the defaults but under those caps it asks you first, because a file could otherwise
  make your browser use a lot of memory.
- The command `cargo xtask backup-open` opens the same file (see the firmware repository's
  `docs/flashing.md`).

### Restore authenticity is not guaranteed

A backup has no signature. The tag proves that the file is unchanged since it was sealed, and that
whoever sealed it knew the passphrase. It does not prove who sealed it. Anyone who knows the
passphrase can make a valid file with any contents, and a plain `.tar` can be edited by anyone. Restore
only files that you made or that came to you from someone you trust, and only onto the node they were
made for. The page says this when you restore an unencrypted file, and never marks one as verified.

## Revoking a release

Deleting a GitHub release or turning it back into a draft does not revoke it for users: the proxy
caches release assets, and a stale list can keep offering the tag. To revoke a release, add its tag
to `"exclude"` in `firmware.json` and/or raise `"minimum"`, and deploy a new site image. The page
checks both against the tag in the signed manifest. The release list is cached for five minutes by
the proxy, and a page that someone already has open or cached keeps what it loaded until they reload
it. To stop trusting a signing key, remove it from `src/config/keys.ts` and deploy. See
[maintaining.md](maintaining.md).

## The Bluetooth update page

`update.html` talks to a T-Deck with Web Bluetooth. The page never decides whether an image is
trusted: the T-Deck checks the signature and asks its owner on its own screen for anything it does
not already trust. The page's own checks (header, size, hash) only stop obvious mistakes early.

- `deploy/Caddyfile` sets `Permissions-Policy: bluetooth=(self)` (never `*`) and keeps
  `frame-ancestors 'none'`. Where headers are lost (the Pages fallback) the page refuses to run in a
  frame.
- Every string from the device or from the file is shown as text, through the `q()` sanitiser
  (printable ASCII, at most 40 characters, quoted). Nothing from them is ever parsed as HTML.
- Once you pair a computer with the T-Deck, any web page you choose it for can reach the update
  service. Choose the T-Deck only on the official flasher.

## The Configure page and the terminal

`configure.html` sends commands to a node over Web Serial. Anyone with the node's USB cable can do the
same, so the page is no barrier. It takes care of your secrets and of mistakes:

- **What is sent.** Connecting on the Configure view only reads. Connecting on the Terminal view sends
  nothing. A value with a line end or another control character is refused before anything is sent, so
  it cannot start a second command. Lengths are checked in bytes, because the firmware cuts some
  values that are too long without saying so.
- **Passwords and keys.** They are shown as stars in the review, the terminal, copied text and saved
  logs, and are left out of the terminal's history. This also covers misspelt commands that look like
  they set a password, and names with a space for the dot. A key or password that you ask the node to
  show is on the screen only: from that command until 30 seconds after its reply, however late that
  comes, every reply is left out of copied text and saved logs. A password that you type is hidden
  wherever it turns up for the same time. The passwords the form sends are hidden wherever they turn up during the save and for 30 seconds after it. None of them
  is ever put in the URL, `localStorage`, `sessionStorage` or the browser's console. The page drops its
  copy after a save and when the connection ends, so after an interrupted save you type them again.
- **A new repeater** has a public default admin password. The page sends passwords before the region,
  and warns in the review and before the restart when none was set, or when guest access is open. It
  cannot read the admin password, so it gives the same warning, and says why, for a repeater that
  waits for a restart when you connect. It does not stop you.
- **Which node it is.** After the connection was lost, the page compares the node's public key. Another
  node never gets the changes that were meant for the first one: nothing can be saved before that check and
  a new read of the settings. When a node gives no key, the page
  says that it cannot tell. A terminal command that waits for a second Enter is dropped when the
  connection ends.
- **The app link over WiFi** of a companion has no authentication. The form says so.
- **Passwords the node has.** To say whether a guest or read-only password is set, the page has to read
  it. It keeps only whether there is one.
- **The terminal's limits.** It recognises the commands and replies of EmberMesh, and private keys, by
  their words. It cannot recognise a secret that another device prints, or one you type at another
  device's password prompt. Look through a log before you share it. It can also hold names, positions
  and messages.
- **Text from a device** is shown as text, in the form too. Terminal colours are left out, other control
  characters and invisible direction marks are made visible, and right-to-left text cannot reorder the
  words around it. It is never read as HTML.
- **A template** is an untrusted file. It is at most 16 KiB, every value passes the same checks as a
  typed one, unknown keys are ignored, and loading it only fills in the form.
- The page refuses to run in a frame, like the Bluetooth update page.
