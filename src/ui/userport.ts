// UserPort (drivers/types.ts) implemented with in-page <dialog>s.
//
// Why dialogs and not alert()/prompt(): requestPort() and showDirectoryPicker() need a user
// gesture. Each picker call below is made synchronously inside the click handler of a button in
// the dialog, so the browser sees a fresh gesture however long the operation had been running.
// A native <dialog> opened with showModal() also gives us the focus trap, an inert page behind it
// and Escape handling; focus returns to the control that was focused before.
import type { UserPort } from "../drivers/types";
import { FsaError, pickDrive } from "../transport/fsa";
import { h, snapshotFocus } from "./dom";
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

function paragraphs(text: string): HTMLElement[] {
  return text
    .split(/\n{2,}/)
    .filter((p) => p.trim() !== "")
    .map((p) => h("p", {}, p));
}

function button(label: string, cls = "btn"): HTMLButtonElement {
  return h("button", { type: "button", class: cls }, label);
}

let dialogCount = 0;

export function createUserPort(): UserPort {
  // One dialog at a time; later requests wait for the earlier one to close.
  let queue: Promise<unknown> = Promise.resolve();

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
    pickPort(req) {
      if (req.filters.length === 0) {
        // An empty filter list would offer every serial port on the machine.
        return Promise.reject(new Error("pickPort needs at least one device filter"));
      }
      return show<SerialPort>(
        "Choose the node's port",
        (api) => {
          api.body.append(...paragraphs(req.purpose));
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
      return show<{ infoUf2: string; currentUf2: Uint8Array }>(
        "Choose the bootloader drive",
        (api) => {
          api.body.append(
            ...paragraphs(req.purpose),
            ...paragraphs(
              "Pick the folder of the drive that appeared (it holds INFO_UF2.TXT and CURRENT.UF2). The browser asks you to allow read access. Nothing is written to the drive from here.",
            ),
          );
          const choose = button("Choose drive…", "btn primary");
          const cancel = button("Cancel");
          cancel.addEventListener("click", () => {
            cancelByRejecting(api);
          });
          choose.addEventListener("click", () => {
            choose.disabled = true;
            api.setError("");
            // fsa.pickDrive() opens the picker synchronously (before its first await), so it
            // runs inside this click's user gesture. It also owns the size caps.
            void pickDrive().then(
              (files) => {
                api.resolve(files);
              },
              (e: unknown) => {
                choose.disabled = false;
                api.setError(driveMessage(e));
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
          const cancel = button("Cancel");
          const ok = button("Confirm", typed === undefined ? "btn primary" : "btn red");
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
                h("span", { class: "mono" }, typed),
                " to confirm",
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
  };
}

function driveMessage(e: unknown): string {
  if (e instanceof FsaError) {
    if (e.code === "E_CANCELLED") return "No folder was chosen. Choose again, or cancel.";
    if (e.code === "E_FILE_TOO_BIG") {
      return `${e.message} This is not the bootloader drive.`;
    }
    return "That folder is not the bootloader drive: INFO_UF2.TXT or CURRENT.UF2 is missing.";
  }
  if (e instanceof DOMException) {
    if (e.name === "AbortError") return "No folder was chosen. Choose again, or cancel.";
    if (e.name === "NotFoundError") {
      return "That folder is not the bootloader drive: INFO_UF2.TXT or CURRENT.UF2 is missing.";
    }
    if (e.name === "NotAllowedError" || e.name === "SecurityError") {
      return "The browser did not allow access to that folder. Choose it again and allow read access.";
    }
  }
  return e instanceof Error ? e.message : "The drive could not be read.";
}
