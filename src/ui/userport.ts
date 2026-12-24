// UserPort (drivers/types.ts) implemented with in-page <dialog>s.
//
// Why dialogs and not alert()/prompt(): requestPort() and showDirectoryPicker() need a user
// gesture. Each picker call below is made synchronously inside the click handler of a button in
// the dialog, so the browser sees a fresh gesture however long the operation had been running.
// A native <dialog> opened with showModal() also gives us the focus trap, an inert page behind it
// and Escape handling; focus returns to the control that was focused before.
import { hasMagic } from "../backup/envelope";
import type { DataChoice, UserPort } from "../drivers/types";
import { FsaError, openBackupFile, pickDrive } from "../transport/fsa";
import { h, secretAttrs, snapshotFocus } from "./dom";
import { typedMatches } from "./rules";

/** The user closed a dialog without completing it. */
export class UserCancelledError extends Error {
  constructor(message = "Cancelled by the user") {
    super(message);
    this.name = "UserCancelledError";
  }
}

interface Api<T> {
  body: HTMLElement;
  footer: HTMLElement;
  resolve(value: T): void;
  reject(error: Error): void;
  /** Show a message in the dialog (role=alert) without closing it. */
  setError(message: string): void;
}
type Build<T> = (api: Api<T>) => HTMLElement | undefined;

/** Blank lines separate paragraphs; a single line break inside one stays a line of its own. */
export function paragraphs(text: string): HTMLElement[] {
  return text
    .split(/\n{2,}/)
    .filter((p) => p.trim() !== "")
    .map((p) =>
      h(
        "p",
        {},
        ...p
          .split("\n")
          .filter((l) => l.trim() !== "")
          .flatMap((l, i) => (i === 0 ? [l] : [h("br"), l])),
      ),
    );
}

function button(label: string, cls = "btn"): HTMLButtonElement {
  return h("button", { type: "button", class: cls }, label);
}

/**
 * The things an nRF52 run can ask the user to choose. Connect asks for the node's port only.
 * An action asks for the bootloader port and the drive (an install), and the maintenance tool's
 * port too (backup, restore, erase and the others); the node's port is already known by then.
 */
export type PickStep = 1 | 2 | 3 | 4;
export const CONNECT_STEPS: readonly PickStep[] = [1];
export const INSTALL_STEPS: readonly PickStep[] = [2, 3];
export const ACTION_STEPS: readonly PickStep[] = [2, 3, 4];
const STEP_NOUN: Record<PickStep, string> = {
  1: "the node's port",
  2: "the bootloader port",
  3: "the bootloader drive",
  4: "the maintenance tool's port",
};
const STEP_LIST: Record<PickStep, string> = {
  1: "the node's port",
  2: "its bootloader port",
  3: "the bootloader drive",
  4: "the maintenance tool's port",
};

/** Which of the steps a port dialog is, from the purpose text the driver gives it. */
export function portStep(purpose: string): PickStep {
  if (/maint/i.test(purpose)) return 4;
  if (/bootloader port/i.test(purpose)) return 2;
  return 1;
}

/**
 * "Step 2: choose the bootloader drive", where 2 counts the pickers this run has shown so far
 * (a port the browser already granted is not asked again, so the steps are not a fixed list), or
 * just "Choose the bootloader drive" when the run does not count (`n` is null).
 */
export function stepTitle(step: PickStep, n: number | null): string {
  return n === null ? `Choose ${STEP_NOUN[step]}` : `Step ${String(n)}: choose ${STEP_NOUN[step]}`;
}

/** The orientation shown before the first pick: what will be asked, and that nothing is written. */
export function pickStepList(steps: readonly PickStep[]): HTMLElement {
  const one = steps.length === 1;
  return h(
    "div",
    { class: "pick-steps" },
    h(
      "p",
      {},
      one
        ? "You'll be asked to choose 1 thing:"
        : `You'll be asked to choose up to ${String(steps.length)} things:`,
    ),
    h("ol", {}, ...steps.map((n) => h("li", {}, STEP_LIST[n]))),
    h("p", {}, "Nothing is written until you confirm."),
  );
}

/** The word typed to confirm, and the label of the button it unlocks. */
const CONFIRM_LABEL: Record<string, string> = {
  ERASE: "Erase node",
  RECOVER: "Erase and recover",
  CLONE: "Clone identity",
  UNKNOWN: "Continue anyway",
};

/** A UserPort that can also be told how many things the next run may ask to be chosen. */
export interface UserPortUi extends UserPort {
  /** nRF52 runs: the choices the next run may ask for, so dialog titles can count; null for none. */
  setSteps(steps: readonly PickStep[] | null): void;
}

let dialogCount = 0;

export function createUserPort(): UserPortUi {
  // One dialog at a time; later requests wait for the earlier one to close.
  let queue: Promise<unknown> = Promise.resolve();
  let steps: readonly PickStep[] | null = null;
  // How many pickers this run has shown (counted only while the run counts: an nRF52 run).
  let shown = 0;
  const nextStep = (): number => ++shown;
  // A run with a single possible choice (Connect) is not counted.
  const counted = (n: number): number | null => (steps !== null && steps.length >= 2 ? n : null);

  function show<T>(title: string, build: Build<T>, onCancel: (api: Api<T>) => void): Promise<T> {
    const run = (): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const restoreFocus = snapshotFocus();
        const opener =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const titleId = `dlg-title-${String(++dialogCount)}`;
        const dialog = h("dialog", { class: "dlg", "aria-labelledby": titleId });
        const body = h("div", { class: "dlg-body" });
        const footer = h("div", { class: "row dlg-foot" });
        const alert = h("p", { class: "warn danger dlg-err", role: "alert", hidden: true });
        dialog.append(h("h2", { id: titleId }, title), body, alert, footer);

        let settled = false;
        const close = (): void => {
          settled = true;
          dialog.close();
          dialog.remove();
          if (opener?.isConnected === true) opener.focus({ preventScroll: true });
          else restoreFocus();
        };
        const api: Api<T> = {
          body,
          footer,
          resolve: (v) => {
            if (settled) return;
            close();
            resolve(v);
          },
          reject: (e) => {
            if (settled) return;
            close();
            reject(e);
          },
          setError: (m) => {
            alert.textContent = m;
            alert.hidden = m === "";
          },
        };
        // Escape: take over, so cancelling is handled the same as the Cancel button.
        dialog.addEventListener("cancel", (e) => {
          e.preventDefault();
          if (!settled) onCancel(api);
        });
        const initial = build(api);
        document.body.append(dialog);
        dialog.showModal();
        initial?.focus();
      });
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  }

  const cancelByRejecting = <T>(api: Api<T>): void => {
    api.reject(new UserCancelledError());
  };

  return {
    setSteps(next) {
      steps = next;
      shown = 0;
    },

    pickPort(req) {
      if (req.filters.length === 0) {
        // An empty filter list would offer every serial port on the machine.
        return Promise.reject(new Error("pickPort needs at least one device filter"));
      }
      // Only an nRF52 run counts its steps; any other board keeps the plain title.
      const step = portStep(req.purpose);
      const n = nextStep();
      return show<SerialPort>(
        steps === null ? "Choose the node's port" : stepTitle(step, counted(n)),
        (api) => {
          api.body.append(...paragraphs(req.purpose));
          if (steps !== null && n === 1)
            api.body.append(pickStepList(steps.filter((x) => x >= step)));
          const choose = button("Choose port…", "btn primary");
          const cancel = button("Cancel");
          cancel.addEventListener("click", () => {
            cancelByRejecting(api);
          });
          choose.addEventListener("click", () => {
            // requestPort() is called here, synchronously, inside the click.
            if (!("serial" in navigator)) {
              api.reject(new Error("Web Serial is not available in this browser"));
              return;
            }
            choose.disabled = true;
            api.setError("");
            navigator.serial.requestPort({ filters: req.filters }).then(
              (port) => {
                api.resolve(port);
              },
              (e: unknown) => {
                choose.disabled = false;
                if (e instanceof DOMException && e.name === "NotFoundError") {
                  api.setError("No port was chosen. Choose again, or cancel.");
                } else {
                  api.setError(e instanceof Error ? e.message : "The port could not be opened.");
                }
                choose.focus();
              },
            );
          });
          api.footer.append(cancel, choose);
          return choose;
        },
        cancelByRejecting,
      );
    },

    pickUsbDevice(req) {
      if (req.filters.length === 0) {
        // An empty filter list would offer every USB device on the machine.
        return Promise.reject(new Error("pickUsbDevice needs at least one device filter"));
      }
      return show<USBDevice>(
        "Choose the node's USB probe",
        (api) => {
          const cancel = button("Cancel");
          cancel.addEventListener("click", () => {
            cancelByRejecting(api);
          });
          if (!("usb" in navigator)) {
            // WebUSB is Chromium-only: say so instead of offering a button that cannot work.
            api.body.append(
              h("h3", {}, "Use Chrome or Edge on desktop"),
              ...paragraphs(
                "This browser has no WebUSB, which the nRF54L15's on-board debug probe needs. Open this page in Chrome or Edge on a laptop or desktop computer.",
              ),
            );
            api.footer.append(cancel);
            return cancel;
          }
          api.body.append(...paragraphs(req.purpose));
          const choose = button("Choose probe…", "btn primary");
          choose.addEventListener("click", () => {
            // requestDevice() is called here, synchronously, inside the click.
            choose.disabled = true;
            api.setError("");
            navigator.usb.requestDevice({ filters: req.filters }).then(
              (device) => {
                api.resolve(device);
              },
              (e: unknown) => {
                choose.disabled = false;
                if (e instanceof DOMException && e.name === "NotFoundError") {
                  api.setError("No device was chosen. Choose again, or cancel.");
                } else {
                  api.setError(e instanceof Error ? e.message : "The probe could not be opened.");
                }
                choose.focus();
              },
            );
          });
          api.footer.append(cancel, choose);
          return choose;
        },
        cancelByRejecting,
      );
    },

    pickDrive(req) {
      const n = nextStep();
      return show<{ infoUf2: string; currentUf2: Uint8Array }>(
        stepTitle(3, steps === null ? null : counted(n)),
        (api) => {
          api.body.append(...paragraphs(req.purpose));
          // The bootloader drive is always the root of a removable drive, and Chrome refuses a
          // drive root as a folder ("This folder contains system files") on Windows, macOS and
          // Linux. Picking its two files works everywhere, so that is the only way offered.
          api.body.append(
            h(
              "p",
              {},
              "Select its two files, INFO_UF2.TXT and CURRENT.UF2, together (Ctrl-click or Cmd-click the second one).",
            ),
          );
          const files = button("Choose the two files…", "btn primary");
          const cancel = button("Cancel");
          cancel.addEventListener("click", () => {
            cancelByRejecting(api);
          });
          files.addEventListener("click", () => {
            files.disabled = true;
            api.setError("");
            // fsa.pickDrive() opens the picker synchronously (before its first await), so it
            // runs inside this click's user gesture. It also owns the size caps.
            void pickDrive("files").then(
              (got) => {
                api.resolve(got);
              },
              (e: unknown) => {
                files.disabled = false;
                api.setError(driveMessage(e));
                files.focus();
              },
            );
          });
          api.footer.append(cancel, files);
          return files;
        },
        cancelByRejecting,
      );
    },

    instruct(req) {
      return show<undefined>(
        req.title,
        (api) => {
          api.body.append(...paragraphs(req.body));
          const cancel = button("Cancel");
          const go = button(req.action, "btn primary");
          cancel.addEventListener("click", () => {
            cancelByRejecting(api);
          });
          go.addEventListener("click", () => {
            api.resolve(undefined);
          });
          api.footer.append(cancel, go);
          return go;
        },
        cancelByRejecting,
      );
    },

    confirm(req) {
      return show<boolean>(
        req.title,
        (api) => {
          api.body.append(...paragraphs(req.body));
          const typed = req.typed;
          const cancel = button(req.cancel ?? "Cancel");
          const ok = button(
            req.action ??
              ((typed !== undefined && CONFIRM_LABEL[typed.toUpperCase()]) || "Confirm"),
            typed === undefined ? "btn primary" : "btn red",
          );
          cancel.addEventListener("click", () => {
            api.resolve(false);
          });
          ok.addEventListener("click", () => {
            api.resolve(true);
          });
          api.footer.append(cancel, ok);
          if (typed === undefined) return cancel;
          // Typed confirmation: the button stays disabled until the text matches.
          ok.disabled = true;
          const input = h("input", {
            type: "text",
            id: "dlg-typed",
            autocomplete: "off",
            autocapitalize: "off",
            spellcheck: "false",
            class: "mono dlg-typed",
          });
          input.addEventListener("input", () => {
            ok.disabled = !typedMatches(input.value, typed);
          });
          input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (!ok.disabled) api.resolve(true);
            }
          });
          api.body.append(
            h(
              "div",
              { class: "field" },
              h(
                "label",
                { for: "dlg-typed" },
                "Type ",
                h("code", { class: "mono" }, typed),
                " to confirm (capital letters do not matter)",
              ),
              input,
            ),
          );
          return input;
        },
        (api) => {
          api.resolve(false);
        },
      );
    },

    chooseData(req) {
      return show<DataChoice | null>(
        req.title,
        (api) => {
          api.body.append(...paragraphs(req.body));
          api.setError(req.error ?? "");
          const cancel = button("Cancel");
          const goOnFirst = req.goOnFirst === true;
          const goOn = button(req.goOn, goOnFirst ? "btn primary" : "btn");
          const open = button(`${req.open}…`, goOnFirst ? "btn" : "btn primary");
          cancel.addEventListener("click", () => {
            api.resolve(null);
          });
          goOn.addEventListener("click", () => {
            api.resolve({ from: "hand" });
          });
          open.addEventListener("click", () => {
            open.disabled = true;
            api.setError("");
            // openBackupFile() opens its picker before its first await: inside this click.
            openBackupFile().then(
              (f) => {
                if (hasMagic(f.bytes)) askPassphrase(api, f, cancel);
                else api.resolve({ from: "file", ...f, passphrase: null });
              },
              (e: unknown) => {
                open.disabled = false;
                api.setError(
                  e instanceof FsaError && e.code === "E_CANCELLED"
                    ? "No file was chosen."
                    : e instanceof Error
                      ? e.message
                      : "The file could not be read.",
                );
                open.focus();
              },
            );
          });
          // The default comes last, and has the focus.
          const order = goOnFirst ? [open, goOn] : [goOn, open];
          api.footer.append(cancel, ...order);
          return goOnFirst ? goOn : open;
        },
        (api) => {
          api.resolve(null);
        },
      );
    },
  };
}

/** The file chosen in `chooseData` is encrypted: its passphrase, in the same dialog. */
function askPassphrase(
  api: Api<DataChoice | null>,
  f: { name: string; bytes: Uint8Array },
  cancel: HTMLButtonElement,
): void {
  const use = button("Use this file", "btn primary");
  use.disabled = true;
  const input = h("input", { ...secretAttrs(), id: "dlg-pass" });
  const done = (): void => {
    api.resolve({ from: "file", ...f, passphrase: input.value });
  };
  input.addEventListener("input", () => {
    use.disabled = input.value === "";
  });
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (!use.disabled) done();
  });
  use.addEventListener("click", done);
  api.body.replaceChildren(
    h("p", {}, "This backup file is encrypted: ", h("span", { class: "mono" }, f.name)),
    h("div", { class: "field" }, h("label", { for: "dlg-pass" }, "Its passphrase"), input),
  );
  api.footer.replaceChildren(cancel, use);
  input.focus();
}

function driveMessage(e: unknown): string {
  if (e instanceof FsaError) {
    if (e.code === "E_CANCELLED") return "Nothing was chosen. Choose again, or cancel.";
    if (e.code === "E_DRIVE_FILES" && e.message.startsWith("Select both")) {
      return "Choose both files from the drive together: INFO_UF2.TXT and CURRENT.UF2.";
    }
    if (e.code === "E_FILE_TOO_BIG") {
      return `${e.message} This is not the bootloader drive.`;
    }
    return "That folder is not the bootloader drive: INFO_UF2.TXT or CURRENT.UF2 is missing.";
  }
  if (e instanceof DOMException) {
    if (e.name === "AbortError") return "Nothing was chosen. Choose again, or cancel.";
    if (e.name === "NotFoundError") {
      return "That folder is not the bootloader drive: INFO_UF2.TXT or CURRENT.UF2 is missing.";
    }
    if (e.name === "NotAllowedError" || e.name === "SecurityError") {
      return "The browser did not allow access to that folder. Choose it again and allow read access.";
    }
  }
  return e instanceof Error ? e.message : "The drive could not be read.";
}
