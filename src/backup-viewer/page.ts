// "Open a T-Deck backup": pick the .AGE file, type the passphrase, read it here, download what
// you want. The file is read in this tab and decrypted by the em-web wasm; there is no request
// and no storage. The decrypted bytes are overwritten when you close the backup or leave.
import { saveFile, FsaError } from "../transport/fsa";
import { fill, h } from "../ui/dom";
import { header } from "../ui/header";
import { describeOpenError } from "./errors";
import { normalizePassphrase } from "./passphrase";
import { openBackupInWorker } from "./open-client";
import { damagedWarning, isoTime } from "./payload";
import type { BackupSession, BackupFileKind } from "./session";

/** The biggest backup file accepted. */
export const MAX_BACKUP_BYTES = 128 * 1024 * 1024;

export function mountBackupViewer(root: HTMLElement): void {
  let session: BackupSession | null = null;
  // The open under way, if any. Its reply counts only while this still holds it.
  let pending: symbol | null = null;

  const closeSession = (): void => {
    session?.close();
    session = null;
  };

  const fileInput = h("input", {
    id: "bv-file",
    type: "file",
    accept: ".age,.AGE",
    "aria-describedby": "bv-file-hint",
  });
  const passInput = h("input", {
    id: "bv-pass",
    type: "password",
    autocomplete: "off",
    autocapitalize: "none",
    spellcheck: "false",
    "aria-describedby": "bv-pass-hint",
  });
  const openBtn = h(
    "button",
    { class: "btn primary", type: "submit", disabled: true },
    "Open backup",
  );
  const message = h("p", { class: "pw-msg", role: "alert" });
  const status = h("p", { class: "small-note", role: "status" });
  const result = h("div", {});

  const refresh = (): void => {
    const ready = (fileInput.files?.length ?? 0) > 0 && normalizePassphrase(passInput.value) !== "";
    if (ready && pending === null) openBtn.removeAttribute("disabled");
    else openBtn.setAttribute("disabled", "");
  };
  fileInput.addEventListener("change", refresh);
  passInput.addEventListener("input", refresh);
  // Leaving the page (or reloading) clears the plaintext too, and what is on screen: the browser
  // may show this same page again on Back.
  addEventListener("pagehide", () => {
    pending = null;
    closeSession();
    fill(result);
    status.textContent = "";
    passInput.value = "";
    refresh();
  });

  const showResult = (s: BackupSession): void => {
    const sum = s.summary;
    let secrets = false;
    const toggle = h("input", { id: "bv-secrets", type: "checkbox" });
    const secretNote = h("p", { class: "small-note" });
    toggle.addEventListener("change", () => {
      secrets = toggle.checked;
      fill(
        secretNote,
        secrets
          ? "channels.csv will include each channel's secret. Anyone who has a channel secret can read and send on that channel."
          : "channels.csv lists the channel names only.",
      );
    });
    secretNote.textContent = "channels.csv lists the channel names only.";
    const saveMsg = h("p", { class: "pw-msg", role: "alert" });

    const download = (kind: BackupFileKind, label: string, hint: string): HTMLElement => {
      const btn = h("button", { class: "btn", type: "button" }, label);
      btn.addEventListener("click", () => {
        saveMsg.textContent = "";
        let bytes: Uint8Array;
        try {
          bytes = s.file(kind, { secrets });
        } catch (e) {
          saveMsg.textContent = describeOpenError(e);
          return;
        }
        saveFile(kind, bytes).then(
          () => {
            bytes.fill(0);
          },
          (e: unknown) => {
            bytes.fill(0);
            if (!(e instanceof FsaError && e.code === "E_CANCELLED")) {
              saveMsg.textContent = "The file could not be saved.";
            }
          },
        );
      });
      return h("div", { class: "field" }, btn, h("span", { class: "hint" }, ` ${hint}`));
    };

    const close = h("button", { class: "btn small", type: "button" }, "Close and clear");
    close.addEventListener("click", () => {
      closeSession();
      fill(result);
      status.textContent = "The backup was closed and its contents cleared from this page.";
      fileInput.value = "";
      refresh();
      fileInput.focus();
    });

    const missing = damagedWarning(sum.damaged);

    const heading = h(
      "h2",
      { id: "bv-result-h", tabindex: -1 },
      `Backup of ${sum.node || "a node"}`,
    );
    fill(
      result,
      h(
        "section",
        { class: "card", "aria-labelledby": "bv-result-h" },
        heading,
        missing === null ? null : h("p", { class: "warn", role: "alert" }, missing),
        sum.hasNodeKey
          ? h(
              "p",
              { class: "warn danger", role: "alert" },
              h("strong", {}, "This backup contains the node's private key. "),
              "Anyone who gets backup.jsonl can pretend to be this node. Keep that file private. The CSV files do not contain the key.",
            )
          : null,
        h(
          "dl",
          { class: "facts" },
          ...fact("Made", isoTime(sum.created) || "unknown"),
          ...fact("Firmware", sum.firmware || "unknown"),
          ...fact("Node key", sum.publicKey || "unknown", true),
          ...fact("Contacts", String(sum.contacts)),
          ...fact("Channels", String(sum.channels)),
          ...fact("Messages", String(sum.messages)),
          ...fact("Private key included", sum.hasNodeKey ? "Yes" : "No"),
        ),
        h("h3", {}, "Download"),
        download("messages.csv", "messages.csv", "Every message, with its latest delivery state."),
        download("contacts.csv", "contacts.csv", "Contacts with their last advert and position."),
        h(
          "div",
          { class: "field" },
          h("label", { class: "check", for: "bv-secrets" }, toggle, "Show channel secrets"),
          secretNote,
        ),
        download("channels.csv", "channels.csv", "Channel numbers and names."),
        download(
          "backup.jsonl",
          "backup.jsonl",
          sum.hasNodeKey
            ? "The raw backup. Includes the private key."
            : "The raw backup, as written.",
        ),
        saveMsg,
        close,
      ),
    );
    heading.focus();
  };

  const form = h(
    "form",
    { class: "card", "aria-labelledby": "bv-h", novalidate: true },
    h("h1", { id: "bv-h" }, "Open a T-Deck backup"),
    h(
      "p",
      {},
      "Choose the backup file from the T-Deck's SD card and type its passphrase. The file is opened in this browser tab. It is not uploaded anywhere.",
    ),
    h(
      "div",
      { class: "field" },
      h("label", { for: "bv-file" }, "Backup file"),
      fileInput,
      h("span", { class: "hint", id: "bv-file-hint" }, "A .AGE file."),
    ),
    h(
      "div",
      { class: "field" },
      h("label", { for: "bv-pass" }, "Passphrase"),
      passInput,
      h(
        "span",
        { class: "hint", id: "bv-pass-hint" },
        "Eight words joined with dashes. Spaces and capitals are fine.",
      ),
    ),
    message,
    openBtn,
    status,
  );

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = fileInput.files?.[0];
    if (f === undefined || pending !== null) return;
    const passphrase = passInput.value;
    closeSession();
    fill(result);
    message.textContent = "";
    if (f.size > MAX_BACKUP_BYTES) {
      message.textContent = "This file is too large to be a backup.";
      return;
    }
    const attempt = Symbol("open");
    pending = attempt;
    refresh();
    status.textContent = "Opening the backup. A long passphrase check can take a few seconds.";
    void (async () => {
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        // The key derivation runs in a worker, so the status line stays live meanwhile.
        const s = await openBackupInWorker(bytes, passphrase);
        if (pending !== attempt) {
          s.close();
          return;
        }
        // The passphrase is no longer needed.
        passInput.value = "";
        session = s;
        status.textContent = "";
        showResult(s);
      } catch (e) {
        if (pending !== attempt) return;
        status.textContent = "";
        message.textContent = describeOpenError(e);
      } finally {
        if (pending === attempt) {
          pending = null;
          refresh();
        }
      }
    })();
  });

  fill(
    root,
    header(null, "b", "backup"),
    h("main", { class: "band", id: "main" }, h("div", { class: "wrap" }, form, result)),
  );
}

function fact(label: string, value: string, mono = false): HTMLElement[] {
  return [h("dt", {}, label), h("dd", { class: mono ? "mono" : null }, value)];
}
