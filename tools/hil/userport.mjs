// UserPort for the bench: no UI. Confirms are answered from a list of flags and every prompt is
// logged with its answer. A prompt that matches no flag is declined (and says so).
// Every browser chooser the user would see (serial port chooser, directory picker) is logged as
// "PICKER" and counted in `prompts`.

/**
 * @param {{ yes: string[]; log: (line: string) => void; serial: { requestPort: Function };
 *   drive?: (() => Promise<{ infoUf2: string; currentUf2: Uint8Array }>) | null }} o
 *   `yes`: case-insensitive substrings of prompt titles to accept; "*" accepts every prompt.
 *   `drive`: reads the board's bootloader drive (nRF52); absent for ESP32-S3.
 *   `usb`: the bench navigator.usb (usb.mjs, nRF54L15); its chooser offers only the one probe.
 *   `stopAt`: title substrings of instructions the bench stops at (they need a button press).
 *   `waitPress`: awaited at an instruction, until a person has pressed the button.
 *   `allowUnknownBootloader`: answer the confirm that asks for the typed word UNKNOWN (a
 *   bootloader Board-ID em-web does not know) like any other; without it that one is declined.
 */
export function makeUserPort({
  yes,
  log,
  serial,
  drive = null,
  usb = null,
  stopAt = [],
  allowUnknownBootloader = false,
  waitPress = null,
}) {
  const prompts = [];
  const accepts = (title) => yes.some((y) => y === "*" || title.toLowerCase().includes(y.toLowerCase()));
  const port = {
    prompts,
    /** The title of the instruction the bench stopped at (`stopAt`), or null. */
    stoppedAt: null,
    async confirm({ title, body, typed, action }) {
      const unvouched = typed === "UNKNOWN" && !allowUnknownBootloader;
      const ok = !unvouched && accepts(title);
      const no = unvouched ? "NO (needs --allow-unknown-bootloader)" : "NO (not in --yes)";
      prompts.push({ kind: "confirm", title, typed: typed ?? null, answer: ok });
      // The body can carry the device's MAC and flash facts, never keys; print its first line only.
      log(
        `PROMPT confirm "${title}"${typed ? ` (typed: ${typed})` : ""}${action ? ` [${action}]` : ""} -> ${ok ? "YES" : no}` +
          `\n         ${String(body).split("\n")[0]}`,
      );
      return ok;
    },
    async instruct({ title, body, action }) {
      // The bench cannot press a button: an instruction listed in `stopAt` (title substring) is
      // shown in full and then closed, as a user closing the dialog would.
      if (stopAt.some((s) => title.toLowerCase().includes(s.toLowerCase()))) {
        prompts.push({ kind: "instruct", title, answer: false });
        port.stoppedAt = title;
        log(`PROMPT instruct "${title}" [${action}] -> BENCH STOP (closed; the bench cannot press buttons)`);
        for (const line of String(body).split("\n")) if (line.trim() !== "") log(`         ${line}`);
        throw new Error(`bench stop at instruction "${title}"`);
      }
      prompts.push({ kind: "instruct", title, answer: true });
      log(`PROMPT instruct "${title}" [${action}] ${String(body).split("\n")[0]} -> ${waitPress === null ? "continuing" : "waiting"}`);
      if (waitPress !== null) await waitPress();
    },
    async pickPort({ purpose, filters }) {
      const f = filters.map((x) => `${x.usbVendorId?.toString(16) ?? "*"}:${x.usbProductId?.toString(16) ?? "*"}`);
      log(`PICKER port "${purpose}" filters=[${f.join(",")}]`);
      prompts.push({ kind: "pickPort", title: purpose, answer: true });
      return serial.requestPort({ filters });
    },
    async pickUsbDevice({ purpose, filters }) {
      const f = filters.map((x) => `${x.vendorId?.toString(16) ?? "*"}:${x.productId?.toString(16) ?? "*"}`);
      log(`PICKER usb "${purpose}" filters=[${f.join(",")}]`);
      prompts.push({ kind: "pickUsbDevice", title: purpose, answer: usb !== null });
      if (usb === null) throw new Error("pickUsbDevice is not available on the bench for this board");
      return usb.requestDevice({ filters });
    },
    async pickDrive({ purpose }) {
      prompts.push({ kind: "pickDrive", title: purpose, answer: drive !== null });
      if (drive === null) throw new Error("pickDrive is not available on the bench for this board");
      log(`PICKER drive "${purpose}"`);
      return drive();
    },
  };
  return port;
}
