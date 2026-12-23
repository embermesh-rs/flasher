// The form's contents: what the node has, and what the person changed. No DOM here.
import {
  field,
  fieldsOf,
  formOrder,
  needsRestart,
  problem,
  display,
  type CheckContext,
  type Field,
  type FieldId,
  type FormRole,
} from "./fields";
import type { Change, SaveResult, Settings } from "./node";
import { presetNames, radioText } from "./presets";

const SECRETS: readonly FieldId[] = ["pass", "guest", "ro", "wifiPw"];
/** The name a new node starts with: a companion takes the start of its key in hex. */
const DEFAULT_NAME = { repeater: /^(?:Repeater)?$/, companion: /^(?:[0-9A-F]{8})?$/i };

export class FormModel {
  readonly role: FormRole;
  #settings: Settings;
  #edits = new Map<FieldId, string>();
  /** Saved, and only used after a restart. */
  #restart = new Set<FieldId>();
  /** When the last of those was saved, as `Date.now()`. */
  #restartSince = 0;
  /**
   * What the node was when this page first saw it. `new`: it had no region of its own, so it was
   * not on the air. `unknown`: it had one that waits for a restart, so it may be new or not.
   */
  #start: "new" | "unknown" | "on air" | null = null;
  /** The node was seen transmitting. */
  #heard = false;
  /** An admin password was saved in this session. The node never says whether it is the default. */
  #passSet = false;
  txMax: number | null = null;

  constructor(role: FormRole, settings: Settings) {
    this.role = role;
    this.#settings = settings;
    this.#look(settings.transmit);
  }

  #look(transmit: Settings["transmit"]): void {
    if (transmit === "not configured") this.#start = "new";
    else if (transmit === "pending reboot") this.#start ??= "unknown";
    else if (transmit === "open") {
      this.#start ??= "on air";
      this.#heard = true;
    }
  }

  get transmit(): Settings["transmit"] {
    return this.#settings.transmit;
  }
  /** What was saved and only starts with the next restart. */
  get restartNeeded(): boolean {
    return this.#restart.size > 0 || this.#settings.transmit === "pending reboot";
  }
  /** Since when a restart is due, or null when nothing that was saved here waits for one. */
  get restartSince(): number | null {
    return this.#restart.size > 0 ? this.#restartSince : null;
  }
  /** New radio settings were saved and wait for a restart. */
  get radioWaits(): boolean {
    return this.#restart.has("radio");
  }
  /** The node has been on the air since this page knows it. */
  get heard(): boolean {
    return this.#heard;
  }
  get unread(): ReadonlySet<FieldId> {
    return this.#settings.unread;
  }

  /** Settings read again. Changes that the node has by now are no changes any more. */
  update(settings: Settings): void {
    this.#settings = settings;
    this.#look(settings.transmit);
    // The node says "pending reboot" itself while its radio runs older settings than it has saved.
    if (settings.transmit === "open") this.#restart.delete("radio");
    for (const [id, v] of this.#edits) this.put(id, v);
  }

  restarted(transmit: Settings["transmit"]): void {
    this.#settings.transmit = transmit;
    this.#look(transmit);
    this.#restart.clear();
  }

  has(id: FieldId): boolean {
    const f = field(id);
    if (!f.roles.includes(this.role) || this.#settings.missing.has(id)) return false;
    // WiFi is on unless somebody switched it off; only then is the switch worth a line.
    return id !== "wifiOn" || this.base(id) === "off";
  }

  fields(): readonly Field[] {
    return fieldsOf(this.role).filter((f) => this.has(f.id));
  }

  /** What the node has. For a password: "set", or "" for none or not known. */
  base(id: FieldId): string {
    return this.#settings.values.get(id) ?? "";
  }

  /** What the form shows. A password shows only what was typed. */
  value(id: FieldId): string {
    return this.#edits.get(id) ?? (field(id).secret === true ? "" : this.base(id));
  }

  changed(id: FieldId): boolean {
    return this.#edits.has(id);
  }

  put(id: FieldId, typed: string): void {
    const f = field(id);
    const v = f.clean(typed);
    if (v === (f.secret === true ? "" : this.base(id))) this.#edits.delete(id);
    else this.#edits.set(id, v);
  }

  undo(): void {
    this.#edits.clear();
  }

  /** Forget typed passwords, as when the connection ends. Says whether there were any. */
  dropSecrets(): boolean {
    return SECRETS.map((id) => this.#edits.delete(id)).some(Boolean);
  }

  /** The changes in the order they are sent. */
  changes(): Change[] {
    return this.fields().flatMap((f) => {
      const value = this.#edits.get(f.id);
      return value === undefined || this.unread.has(f.id) ? [] : [{ id: f.id, value }];
    });
  }

  problemOf(id: FieldId): string {
    const v = this.#edits.get(id);
    return v === undefined ? "" : problem(field(id), v, this.#context());
  }

  /** The fields that need fixing, in the order of the form. */
  problems(): FieldId[] {
    const changed = new Set(this.changes().map((c) => c.id));
    return formOrder(this.role).filter((id) => changed.has(id) && this.problemOf(id) !== "");
  }

  /** Whether a change of this setting only starts after a restart. */
  waits(id: FieldId): boolean {
    return needsRestart(id, this.role);
  }

  /**
   * What to know about who can log in to a repeater that is new, or may be. `changes`: what is
   * about to be saved. Empty for a node that was on the air already when this page first saw it.
   */
  airWarnings(changes: readonly Change[] = []): string[] {
    if (this.role !== "repeater" || this.#start === null || this.#start === "on air") return [];
    const coming = (id: FieldId): boolean => changes.some((c) => c.id === id);
    const out: string[] = [];
    if (!this.#passSet && !coming("pass")) {
      const first =
        this.#start === "new"
          ? "No admin password was set in this form. A new repeater has a public default password."
          : "This page cannot read the admin password, and none was set in this form since you connected, so it may still be the public default.";
      out.push(
        `${first} ${this.#heard ? "Anyone" : "Once the repeater is on the air, anyone"} in range can log in with the default password and take over.`,
      );
    }
    if (this.#settings.values.get("guest") === "" && !coming("guest"))
      out.push("Guest access is open: no guest password is set, so anyone can log in as a guest.");
    return out;
  }

  /** Take over what a save did. `at`: when the last of it was saved, as `Date.now()`. */
  saved(
    changes: readonly Change[],
    r: Pick<SaveResult, "saved" | "unconfirmed">,
    at = Date.now(),
  ): void {
    for (const { id, value } of changes) {
      if (!r.saved.includes(id)) continue;
      const f = field(id);
      const now = r.unconfirmed.find((u) => u.id === id)?.now;
      this.#settings.values.set(id, f.secret === true ? "set" : (now ?? value));
      this.#edits.delete(id);
      if (id === "pass") this.#passSet = true;
      if (this.waits(id)) {
        this.#restart.add(id);
        this.#restartSince = at;
      }
    }
  }

  /** The values a template is made from: the form as it stands. */
  values(): Map<FieldId, string> {
    return new Map(this.fields().map((f) => [f.id, this.value(f.id)]));
  }

  /**
   * Fill in a template's values as unsaved changes. Gives how many fields it changed, and which
   * ones this node does not have or did not answer for.
   */
  apply(values: ReadonlyMap<FieldId, string>): { changed: number; absent: FieldId[] } {
    let changed = 0;
    const absent: FieldId[] = [];
    for (const [id, v] of values) {
      if (!this.has(id) || this.unread.has(id)) absent.push(id);
      else if (this.value(id) !== v) {
        this.put(id, v);
        changed++;
      }
    }
    return { changed, absent };
  }

  /** A value in words; `old` is the node's own. */
  words(id: FieldId, v: string, old: boolean): string {
    const f = field(id);
    if (f.secret === true) {
      if (!old) return "a new one";
      if (f.get === null) return "the current one";
      return v === "" ? "none" : "the current one";
    }
    if (id === "radio") {
      if (v === "") return "not set";
      const name = presetNames(v);
      return name === null ? radioText(v) : `${name} (${radioText(v)})`;
    }
    return display(f, v);
  }

  /** What a new node still needs before it is of use. */
  todo(): { text: string; done: boolean }[] {
    const out = [
      { text: "Choose your region", done: this.value("radio") !== "" },
      { text: "Name it", done: !DEFAULT_NAME[this.role].test(this.value("name")) },
    ];
    if (this.role === "repeater")
      out.push(
        {
          text: "Replace the default admin password",
          done: this.changed("pass") || this.#passSet,
        },
        {
          text: "Set its position (optional)",
          done: this.value("lat") !== "0" || this.value("lon") !== "0",
        },
      );
    return out;
  }

  #context(): CheckContext {
    const passwords: Partial<Record<FieldId, string>> = {};
    for (const id of ["pass", "guest", "ro"] as const) {
      const v = this.#edits.get(id);
      if (v !== undefined) passwords[id] = v;
    }
    return { role: this.role, txMax: this.txMax, passwords };
  }
}
