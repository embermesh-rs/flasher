import { afterEach, describe, expect, it, vi } from "vitest";
import { flush, installFakeDom, type FakeDocument, type FakeElement } from "../../test/ui/fake-dom";
import {
  ACTION_STEPS,
  CONNECT_STEPS,
  INSTALL_STEPS,
  createUserPort,
  portStep,
  stepTitle,
  UserCancelledError,
} from "./userport";

afterEach(() => {
  vi.unstubAllGlobals();
});

const FILTERS: USBDeviceFilter[] = [{ vendorId: 0x2886, productId: 0x0066 }];

describe("pickPort", () => {
  it("refuses an empty filter list before showing anything", async () => {
    await expect(createUserPort().pickPort({ purpose: "x", filters: [] })).rejects.toThrow(
      /at least one device filter/,
    );
  });
});

async function dialogOf(doc: FakeDocument): Promise<FakeElement> {
  await flush(); // the port queues each dialog behind the previous one
  const d = doc.dialogs()[0];
  if (d === undefined) throw new Error("no dialog is open");
  return d;
}

describe("pickUsbDevice", () => {
  it("refuses an empty filter list before showing anything", async () => {
    const doc = installFakeDom({ usb: { requestDevice: vi.fn() } });
    await expect(createUserPort().pickUsbDevice?.({ purpose: "x", filters: [] })).rejects.toThrow(
      /at least one device filter/,
    );
    expect(doc.dialogs()).toHaveLength(0);
  });

  it("calls requestDevice synchronously inside the click, with the filters, and returns the device", async () => {
    const device = { vendorId: 0x2886, productId: 0x0066 };
    let inClick = false;
    let calledInClick = false;
    const requestDevice = vi.fn((): Promise<typeof device> => {
      calledInClick = inClick;
      return Promise.resolve(device);
    });
    const doc = installFakeDom({ usb: { requestDevice } });
    const p = createUserPort().pickUsbDevice?.({ purpose: "Select the probe", filters: FILTERS });
    const dlg = await dialogOf(doc);
    expect(dlg.open).toBe(true);
    expect(dlg.textContent).toContain("Select the probe");
    // Nothing is requested until the user clicks.
    expect(requestDevice).not.toHaveBeenCalled();
    const choose = dlg.byText("BUTTON", "Choose probe…");
    if (choose === undefined) throw new Error("no choose button");
    expect(doc.activeElement).toBe(choose);
    inClick = true;
    choose.click();
    inClick = false;
    expect(calledInClick).toBe(true);
    expect(requestDevice).toHaveBeenCalledWith({ filters: FILTERS });
    expect(await p).toBe(device);
    expect(doc.dialogs()).toHaveLength(0);
  });

  it("stays open with a message when the chooser is dismissed, and can try again", async () => {
    const device = { vendorId: 0x2886 };
    const requestDevice = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("none", "NotFoundError"))
      .mockResolvedValueOnce(device);
    const doc = installFakeDom({ usb: { requestDevice } });
    const p = createUserPort().pickUsbDevice?.({ purpose: "x", filters: FILTERS });
    const dlg = await dialogOf(doc);
    const choose = dlg.byText("BUTTON", "Choose probe…");
    if (choose === undefined) throw new Error("no choose button");
    choose.click();
    expect(choose.disabled).toBe(true); // no double click while the chooser is up
    await flush();
    expect(choose.disabled).toBe(false);
    const alert = dlg.all().find((e) => e.attrs.get("role") === "alert");
    expect(alert?.hidden).toBe(false);
    expect(alert?.textContent).toMatch(/No device was chosen/);
    choose.click();
    expect(await p).toBe(device);
  });

  it("rejects with UserCancelledError on Cancel", async () => {
    const requestDevice = vi.fn();
    const doc = installFakeDom({ usb: { requestDevice } });
    const p = createUserPort().pickUsbDevice?.({ purpose: "x", filters: FILTERS });
    (await dialogOf(doc)).byText("BUTTON", "Cancel")?.click();
    await expect(p).rejects.toBeInstanceOf(UserCancelledError);
    expect(requestDevice).not.toHaveBeenCalled();
  });

  it("without WebUSB shows 'Use Chrome or Edge on desktop' and no choose button", async () => {
    const doc = installFakeDom({});
    const p = createUserPort().pickUsbDevice?.({ purpose: "x", filters: FILTERS });
    const dlg = await dialogOf(doc);
    expect(dlg.textContent).toContain("Use Chrome or Edge on desktop");
    expect(dlg.byText("BUTTON", "Choose probe…")).toBeUndefined();
    dlg.byText("BUTTON", "Cancel")?.click();
    await expect(p).rejects.toBeInstanceOf(UserCancelledError);
  });
});

describe("step counter", () => {
  it("tells the bootloader port, maintenance tool and node port apart by their purpose", () => {
    expect(
      portStep("Choose the board's serial port in the browser's list, then press Connect."),
    ).toBe(1);
    expect(
      portStep("The board restarted into its bootloader. Choose its bootloader port in the list."),
    ).toBe(2);
    expect(portStep("Choose the maintenance tool's port in the list, then press Connect.")).toBe(4);
  });
  it("words the title with the step number only, or plainly without", () => {
    expect(stepTitle(2, 1)).toBe("Step 1: choose the bootloader port");
    expect(stepTitle(3, 2)).toBe("Step 2: choose the bootloader drive");
    expect(stepTitle(4, 3)).toBe("Step 3: choose the maintenance tool's port");
    expect(stepTitle(3, null)).toBe("Choose the bootloader drive");
  });
  it("counts the pickers actually shown: a reused port leaves the drive as Step 1", async () => {
    const doc = installFakeDom({ serial: { requestPort: vi.fn() } });
    const ui = createUserPort();
    ui.setSteps(INSTALL_STEPS);
    const p = ui.pickDrive({ purpose: "Open the drive (a drive named X)." });
    const dlg = await dialogOf(doc);
    expect(dlg.textContent).toContain("Step 1: choose the bootloader drive");
    expect(dlg.textContent).not.toContain(" of ");
    // The instruction is given once: the purpose says to open the drive, the dialog how to pick.
    expect(dlg.textContent.match(/INFO_UF2\.TXT/g)).toHaveLength(1);
    dlg.byText("BUTTON", "Cancel")?.click();
    await expect(p).rejects.toBeInstanceOf(UserCancelledError);
    // A new run starts counting again.
    ui.setSteps(ACTION_STEPS);
    const q = ui.pickDrive({ purpose: "Open the drive." });
    const dlg2 = await dialogOf(doc);
    expect(dlg2.textContent).toContain("Step 1: choose the bootloader drive");
    dlg2.byText("BUTTON", "Cancel")?.click();
    await expect(q).rejects.toBeInstanceOf(UserCancelledError);
  });
  it("counts in the dialog title and lists the steps before the first pick", async () => {
    const doc = installFakeDom({ serial: { requestPort: vi.fn() } });
    const ui = createUserPort();
    ui.setSteps(ACTION_STEPS);
    const first = ui.pickPort({
      purpose: "The board restarted. Choose its bootloader port.",
      filters: [{ usbVendorId: 1 }],
    });
    const dlg = await dialogOf(doc);
    expect(dlg.textContent).toContain("Step 1: choose the bootloader port");
    expect(dlg.textContent).toContain("You'll be asked to choose up to 3 things:");
    expect(dlg.textContent).toContain("the maintenance tool's port");
    expect(dlg.textContent).toContain("Nothing is written until you confirm.");
    dlg.byText("BUTTON", "Cancel")?.click();
    await expect(first).rejects.toBeInstanceOf(UserCancelledError);
  });
  it("asks Connect for one thing, with no counting", async () => {
    const doc = installFakeDom({ serial: { requestPort: vi.fn() } });
    const ui = createUserPort();
    ui.setSteps(CONNECT_STEPS);
    const p = ui.pickPort({
      purpose: "Choose the board's serial port.",
      filters: [{ usbVendorId: 1 }],
    });
    const dlg = await dialogOf(doc);
    expect(dlg.textContent).toContain("Choose the node's port");
    expect(dlg.textContent).not.toContain("Step 1");
    expect(dlg.textContent).toContain("You'll be asked to choose 1 thing:");
    dlg.byText("BUTTON", "Cancel")?.click();
    await expect(p).rejects.toBeInstanceOf(UserCancelledError);
  });
  it("keeps the plain title and no list for a board that does not count steps", async () => {
    const doc = installFakeDom({ serial: { requestPort: vi.fn() } });
    const p = createUserPort().pickPort({ purpose: "Choose it.", filters: [{ usbVendorId: 1 }] });
    const dlg = await dialogOf(doc);
    expect(dlg.textContent).toContain("Choose the node's port");
    expect(dlg.textContent).not.toContain("Step 1");
    dlg.byText("BUTTON", "Cancel")?.click();
    await expect(p).rejects.toBeInstanceOf(UserCancelledError);
  });
});

describe("typed confirmation", () => {
  it("names the danger button for what it does, shows the word as code, and ignores case", async () => {
    const doc = installFakeDom({});
    const p = createUserPort().confirm({ title: "Erase now?", body: "x", typed: "ERASE" });
    const dlg = await dialogOf(doc);
    const ok = dlg.byText("BUTTON", "Erase node");
    if (ok === undefined) throw new Error("no Erase node button");
    expect(ok.attrs.get("class")).toBe("btn red");
    expect(ok.disabled).toBe(true);
    expect(dlg.byText("CODE", "ERASE")).toBeDefined();
    const input = dlg.all().find((e) => e.tagName === "INPUT");
    if (input === undefined) throw new Error("no input");
    (input as unknown as { value: string }).value = "erase";
    input.dispatch("input");
    expect(ok.disabled).toBe(false);
    ok.click();
    expect(await p).toBe(true);
  });
});

describe("typed confirmation for an unknown bootloader", () => {
  it("labels the button Continue anyway", async () => {
    const doc = installFakeDom({});
    const p = createUserPort().confirm({ title: "Erase data", body: "x", typed: "UNKNOWN" });
    const dlg = await dialogOf(doc);
    expect(dlg.byText("BUTTON", "Continue anyway")?.disabled).toBe(true);
    dlg.byText("BUTTON", "Cancel")?.click();
    expect(await p).toBe(false);
  });
});

describe("confirm with answer labels", () => {
  it("labels both buttons for a yes/no question, and No answers false", async () => {
    const doc = installFakeDom({});
    const p = createUserPort().confirm({
      title: "Is the board in its bootloader?",
      body: "x",
      action: "Yes, in its bootloader",
      cancel: "No",
    });
    const dlg = await dialogOf(doc);
    expect(dlg.byText("BUTTON", "Yes, in its bootloader")).toBeDefined();
    expect(dlg.byText("BUTTON", "Cancel")).toBeUndefined();
    dlg.byText("BUTTON", "No")?.click();
    expect(await p).toBe(false);
  });
});

describe("confirm body", () => {
  it("shows each line of a paragraph on a line of its own, not as one run of text", async () => {
    const doc = installFakeDom({});
    const p = createUserPort().confirm({
      title: "Install an unverified file",
      body: "Intro.\n\nfirst warning\nsecond warning\nthird warning",
    });
    const dlg = await dialogOf(doc);
    const paragraphs = dlg.all().filter((e) => e.tagName === "P" && e.textContent !== "");
    expect(paragraphs.map((e) => e.textContent)).toEqual([
      "Intro.",
      "first warningsecond warningthird warning",
    ]);
    // A line break between every two lines of the second paragraph.
    expect(paragraphs[1]?.all().filter((e) => e.tagName === "BR")).toHaveLength(2);
    dlg.byText("BUTTON", "Confirm")?.click();
    expect(await p).toBe(true);
  });
});

describe("chooseData", () => {
  const MAGIC = "EMBK";
  const Q = {
    title: "Is the node's data complete?",
    body: "It may not be.\n\nBest: open the file.",
    open: "Open the backup file",
    goOn: "Go on with what is on the node",
  };
  /** A dialog whose file picker gives `text` as a file (null: the picker is closed). */
  async function opened(text: string | null, error?: string, goOnFirst?: boolean) {
    let inClick = false;
    const picker = vi.fn(() => {
      expect(inClick).toBe(true);
      return text === null
        ? Promise.reject(new DOMException("closed", "AbortError"))
        : Promise.resolve([{ getFile: () => Promise.resolve(new File([text], "mine.embackup")) }]);
    });
    const doc = installFakeDom({});
    vi.stubGlobal("showOpenFilePicker", picker);
    const answer = createUserPort().chooseData({
      ...Q,
      ...(error === undefined ? {} : { error }),
      ...(goOnFirst === undefined ? {} : { goOnFirst }),
    });
    const dlg = await dialogOf(doc);
    const click = async (label: string): Promise<void> => {
      const b = dlg.byText("BUTTON", label);
      if (b === undefined) throw new Error(`no button ${label}`);
      inClick = true;
      b.click();
      inClick = false;
      await flush();
      await flush();
    };
    const alert = (): string => {
      const a = dlg.all().find((e) => e.attrs.get("role") === "alert");
      return a === undefined || a.hidden ? "" : a.textContent;
    };
    return { doc, dlg, answer, click, alert, picker };
  }

  it("offers the file first, with the focus on it, then going on, and Cancel", async () => {
    const { doc, dlg, answer, click, alert } = await opened("x");
    const labels = dlg.all().filter((e) => e.tagName === "BUTTON");
    expect(labels.map((b) => b.textContent)).toEqual(["Cancel", Q.goOn, `${Q.open}…`]);
    expect(doc.activeElement).toBe(labels[2]);
    expect(alert()).toBe("");
    await click(Q.goOn);
    expect(await answer).toEqual({ from: "hand" });
  });

  it("puts going on last, as the default, when the question says so", async () => {
    const { doc, dlg, answer, click } = await opened("x", undefined, true);
    const labels = dlg.all().filter((e) => e.tagName === "BUTTON");
    expect(labels.map((b) => b.textContent)).toEqual(["Cancel", `${Q.open}…`, Q.goOn]);
    expect(labels.map((b) => b.attrs.get("class")?.includes("primary") === true)).toEqual([
      false,
      false,
      true,
    ]);
    expect(doc.activeElement).toBe(labels[2]);
    await click(Q.goOn);
    expect(await answer).toEqual({ from: "hand" });
  });

  it("answers null for Cancel, and writes nothing off as an answer", async () => {
    const { answer, click } = await opened("x");
    await click("Cancel");
    expect(await answer).toBeNull();
  });

  it("opens the picker inside the click; a plain file needs no passphrase", async () => {
    const { answer, click, picker } = await opened("plain tar");
    await click(`${Q.open}…`);
    expect(picker).toHaveBeenCalledTimes(1);
    const bytes = new TextEncoder().encode("plain tar");
    expect(await answer).toEqual({ from: "file", name: "mine.embackup", bytes, passphrase: null });
  });

  it("asks for the passphrase of an encrypted file in the same dialog", async () => {
    const { doc, dlg, answer, click } = await opened(`${MAGIC}rest`);
    await click(`${Q.open}…`);
    expect(dlg.textContent).toContain("This backup file is encrypted: mine.embackup");
    const input = dlg.all().find((e) => e.tagName === "INPUT");
    const use = dlg.byText("BUTTON", "Use this file");
    if (input === undefined || use === undefined) throw new Error("no passphrase field");
    expect(doc.activeElement).toBe(input);
    // Not a password field: the browser is not to keep it (dom.ts secretAttrs).
    expect(input.attrs.get("class")).toContain("secret");
    expect(use.disabled).toBe(true);
    input.value = "my secret words";
    input.dispatch("input");
    expect(use.disabled).toBe(false);
    use.click();
    expect(await answer).toMatchObject({ from: "file", passphrase: "my secret words" });
  });

  it("stays open when no file is chosen, and shows why the last one did not do", async () => {
    const { answer, click, alert } = await opened(null, "That file cannot be used.");
    expect(alert()).toBe("That file cannot be used.");
    await click(`${Q.open}…`);
    expect(alert()).toBe("No file was chosen.");
    await click("Cancel");
    expect(await answer).toBeNull();
  });
});

describe("pickDrive", () => {
  it("offers only the two-files picker, since Chrome refuses a drive root as a folder", async () => {
    const doc = installFakeDom({});
    void createUserPort()
      .pickDrive({ purpose: "Open the drive." })
      .catch(() => undefined);
    const dlg = await dialogOf(doc);
    expect(dlg.byText("BUTTON", "Choose the two files…")).toBeDefined();
    expect(dlg.byText("BUTTON", "Choose folder…")).toBeUndefined();
    expect(dlg.textContent).toContain("INFO_UF2.TXT and CURRENT.UF2");
  });
});
