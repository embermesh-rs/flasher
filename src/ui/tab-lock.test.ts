import { describe, expect, it } from "vitest";
import { fakeLocks } from "../../test/ui/fake-locks";
import { holdNode } from "./tab-lock";

describe("holdNode", () => {
  it("is had by one tab at a time, and by the next once it is given back", async () => {
    const locks = fakeLocks();
    const first = await holdNode(locks);
    expect(first).not.toBeNull();
    expect(await holdNode(locks)).toBeNull();
    first?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(await holdNode(locks)).not.toBeNull();
  });

  it("goes on without a lock where the browser refuses them", async () => {
    const locks = { request: () => Promise.reject(new DOMException("no", "SecurityError")) };
    expect(await holdNode(locks)).toBeTypeOf("function");
  });
});
