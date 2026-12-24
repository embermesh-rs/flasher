// The rows of unproven-table.ts that cut off: Finish the update.
import { vi } from "vitest";
import { FINISH_ROWS, cutTable } from "./unproven-table";

vi.mock("../../src/config/keys", async () => (await import("./keys-mock")).mock);

cutTable(FINISH_ROWS);
