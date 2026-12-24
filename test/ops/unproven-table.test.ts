// The rows of unproven-table.ts that cut off: Back up, Restore, Install and Erase.
import { vi } from "vitest";
import { NODE_ROWS, cutTable } from "./unproven-table";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

cutTable(NODE_ROWS);
