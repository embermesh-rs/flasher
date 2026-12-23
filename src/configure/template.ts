// A template: the settings of one repeater to use on the next. It holds no passwords, no name, no
// position and nothing else that belongs to one node, and it only ever fills in the form.
import { FIELDS, fieldsOf, problem, type FieldId } from "./fields";
import { lineProblem } from "./lines";

const KIND = "embermesh-repeater-template";
const VERSION = 1;
/** Far more than a template needs. */
export const MAX_TEMPLATE_BYTES = 16 * 1024;

const allowed = fieldsOf("repeater").filter((f) => f.secret !== true && f.local !== true);

/** The template for the form's `values`. A setting that is empty or wrong is left out. */
export function makeTemplate(values: ReadonlyMap<FieldId, string>): string {
  const settings: Record<string, string> = {};
  for (const f of allowed) {
    const v = values.get(f.id);
    if (v !== undefined && check(f.id, v) !== null) settings[f.id] = v;
  }
  return `${JSON.stringify({ type: KIND, version: VERSION, settings }, null, 2)}\n`;
}

/** The clean value, or null when the form would not take it. */
function check(id: FieldId, v: string): string | null {
  const f = FIELDS.get(id);
  if (f === undefined || lineProblem(v) !== "") return null;
  const clean = f.clean(v);
  return problem(f, clean, { role: "repeater", txMax: null, passwords: {} }) === "" ? clean : null;
}

export interface LoadedTemplate {
  values: Map<FieldId, string>;
  /** Labels of known settings whose value the form does not take. */
  refused: string[];
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Read a template file. The file can come from anyone: every value passes the form's own checks. */
export function readTemplate(bytes: Uint8Array): LoadedTemplate {
  if (bytes.length > MAX_TEMPLATE_BYTES)
    throw new Error("This file is too large to be a template.");
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (e) {
    throw new Error("This file is not a template.", { cause: e });
  }
  if (!isObject(data) || data["type"] !== KIND || !isObject(data["settings"]))
    throw new Error("This file is not a repeater template.");
  if (data["version"] !== VERSION)
    throw new Error(
      typeof data["version"] === "number" && data["version"] > VERSION
        ? "This template was made by a newer version of this page."
        : "This template has a version that this page does not know.",
    );
  const values = new Map<FieldId, string>();
  const refused: string[] = [];
  for (const f of allowed) {
    if (!Object.hasOwn(data["settings"], f.id)) continue;
    const raw = data["settings"][f.id];
    const clean = typeof raw === "string" ? check(f.id, raw) : null;
    if (clean === null) refused.push(f.label);
    else values.set(f.id, clean);
  }
  return { values, refused };
}
