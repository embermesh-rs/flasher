// UserPort for the bench: no UI. Confirms are answered from a list of flags and every prompt is
// logged with its answer. A prompt that matches no flag is declined (and says so).

/**
 * @param {{ yes: string[]; log: (line: string) => void; serial: { requestPort: Function } }} o
 *   `yes`: case-insensitive substrings of prompt titles to accept; "*" accepts every prompt.
 */
export function makeUserPort({ yes, log, serial }) {
  const prompts = [];
  const accepts = (title) => yes.some((y) => y === "*" || title.toLowerCase().includes(y.toLowerCase()));
  return {
    prompts,
    async confirm({ title, body, typed }) {
      const ok = accepts(title);
      prompts.push({ kind: "confirm", title, typed: typed ?? null, answer: ok });
      // The body can carry the device's MAC and flash facts, never keys; print its first line only.
      log(
        `PROMPT confirm "${title}"${typed ? ` (typed: ${typed})` : ""} -> ${ok ? "YES" : "NO (not in --yes)"}` +
          `\n         ${String(body).split("\n")[0]}`,
      );
      return ok;
    },
    async instruct({ title, body, action }) {
      prompts.push({ kind: "instruct", title, answer: true });
      log(`PROMPT instruct "${title}" [${action}] ${String(body).split("\n")[0]} -> continuing`);
    },
    async pickPort({ purpose, filters }) {
      log(`PROMPT pickPort "${purpose}" -> the only port the shim offers`);
      prompts.push({ kind: "pickPort", title: purpose, answer: true });
      return serial.requestPort({ filters });
    },
    async pickDrive({ purpose }) {
      prompts.push({ kind: "pickDrive", title: purpose, answer: false });
      throw new Error("pickDrive is not available on the bench (ESP32-S3 only)");
    },
  };
}
