// The rows of unproven-table.ts that cut off: Update the bootloader.
import { vi } from "vitest";
import { UPDATE_ROWS, cutTable } from "./unproven-table";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

cutTable(UPDATE_ROWS);
