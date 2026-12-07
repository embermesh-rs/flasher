import { afterEach, describe, expect, it, vi } from "vitest";
import { flush, installFakeDom, type FakeDocument, type FakeElement } from "../../test/ui/fake-dom";
import { createUserPort, UserCancelledError } from "./userport";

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
