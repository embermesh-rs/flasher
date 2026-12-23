// The settings form. It is built once per visit; typing only updates the parts that depend on it,
// so the caret and the focus stay where they are.
import { fill, h, svgIcon } from "../ui/dom";
import { FORMS, field, type Field, type FieldId, type Section } from "./fields";
import { visible } from "./lines";
import type { FormModel } from "./model";
import { PRESETS, presetNames, radioText } from "./presets";
import { button, shown } from "./ui";

export interface FormActions {
  review: () => void;
  readAgain: () => void;
}

const CHECK =
  '<path d="M5 9.4l2.7 2.6L13 6.6" fill="none" stroke="currentColor" stroke-width="2"/>';

interface Control {
  id: FieldId;
  input: HTMLElement;
  sync(): void;
  reset(): void;
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

/** What stands under a password field. It never says more than whether there is one. */
function secretNote(m: FormModel, f: Field): string {
  const set = m.base(f.id) !== "";
  if (f.id === "guest")
    return set
      ? "One is set. Leave empty to keep it."
      : "None is set, so anyone can log in as a guest. Leave empty to keep it that way.";
  if (f.id === "ro")
    return set
      ? "One is set. Leave empty to keep it."
      : "None is set. Optional, for people who may look but not change.";
  return f.note;
}

interface Note {
  text: string;
  /** What the node has, shown after the text. */
  was?: string;
  tone: "" | "bad" | "changed";
}

function noteOf(m: FormModel, f: Field): Note {
  if (m.unread.has(f.id))
    return {
      text: "The node did not answer for this setting. Read it again to change it.",
      tone: "",
    };
  const wrong = m.problemOf(f.id);
  if (wrong !== "") return { text: wrong, tone: "bad" };
  if (!m.changed(f.id)) return { text: f.secret === true ? secretNote(m, f) : f.note, tone: "" };
  return f.secret === true
    ? { text: "This will be the new password.", tone: "changed" }
    : { text: "Changed. Was ", was: m.words(f.id, m.base(f.id), true), tone: "changed" };
}

function wrap(
  m: FormModel,
  f: Field,
  label: string,
  id: string,
  input: HTMLInputElement | HTMLSelectElement,
): { element: HTMLElement; sync: () => void } {
  const note = h("p", { class: "cfg-note", id: `${id}-note` });
  input.disabled = m.unread.has(f.id);
  const element = h(
    "div",
    { class: f.wide === true ? "cfg-field wide" : "cfg-field" },
    h("label", { for: id }, label),
    input,
    note,
  );
  return {
    element,
    sync: () => {
      const { text, was, tone } = noteOf(m, f);
      if (was !== undefined) fill(note, text, shown(was), ".");
      else if (note.textContent !== text) note.textContent = text;
      element.dataset["tone"] = tone;
      if (tone === "bad") input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    },
  };
}

function plainControl(m: FormModel, f: Field, onEdit: () => void): [HTMLElement, Control] {
  const id = `f-${f.id}`;
  const options = f.options;
  let input: HTMLInputElement | HTMLSelectElement;
  if (options === undefined) {
    input = h("input", {
      id,
      type: f.secret === true ? "password" : "text",
      // "new-password" keeps the browser from filling in, or offering to store, a login.
      autocomplete: f.secret === true ? "new-password" : "off",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-describedby": `${id}-note`,
    });
  } else {
    // A value of a newer firmware stays in the list, so that it is shown and kept.
    const known = options.some(([v]) => v === m.base(f.id));
    const all = known ? options : [[m.base(f.id), visible(m.base(f.id))] as const, ...options];
    input = h(
      "select",
      { id, "aria-describedby": `${id}-note` },
      ...all.map(([v, t]) => h("option", { value: v }, t)),
    );
  }
  const { element, sync } = wrap(
    m,
    f,
    f.secret === true ? `New ${f.label.toLowerCase()}` : f.label,
    id,
    input,
  );
  input.addEventListener("input", () => {
    m.put(f.id, input.value);
    onEdit();
  });
  return [
    element,
    {
      id: f.id,
      input,
      sync,
      reset: () => {
        input.value = m.value(f.id);
      },
    },
  ];
}

/** The region list, and four values of one's own when "Other settings" is chosen. */
function radioControl(m: FormModel, onEdit: () => void): [HTMLElement[], Control] {
  const f = field("radio");
  const base = m.base("radio");
  const select = h(
    "select",
    { id: "f-radio", "aria-describedby": "f-radio-note" },
    h(
      "option",
      { value: "keep" },
      base === "" ? "Choose your region" : `${presetNames(base) ?? "Other settings"} (now)`,
    ),
    ...PRESETS.map(([name], i) => h("option", { value: String(i) }, name)),
    h("option", { value: "custom" }, "Other settings"),
  );
  const custom = h("input", {
    id: "f-custom",
    type: "text",
    autocomplete: "off",
    spellcheck: "false",
    "aria-describedby": "f-custom-note",
  });
  const main = wrap(m, f, f.label, "f-radio", select);
  const own = wrap(m, f, "Frequency, bandwidth, SF, CR", "f-custom", custom);
  const isCustom = (): boolean => select.value === "custom";
  const showCustom = (): void => {
    own.element.hidden = !isCustom();
  };
  select.addEventListener("input", () => {
    if (isCustom()) custom.value = m.value("radio");
    const preset = PRESETS[Number(select.value)];
    if (!isCustom()) m.put("radio", select.value === "keep" ? base : (preset?.[1] ?? base));
    showCustom();
    onEdit();
  });
  custom.addEventListener("input", () => {
    m.put("radio", custom.value);
    onEdit();
  });
  return [
    [main.element, own.element],
    {
      id: "radio",
      get input() {
        return isCustom() ? custom : select;
      },
      sync: () => {
        own.sync();
        main.sync();
        const note = main.element.querySelector(".cfg-note");
        if (isCustom()) {
          // The values are in the other field, and so is what is wrong with them.
          main.element.dataset["tone"] = "";
          select.removeAttribute("aria-invalid");
          if (note !== null) note.textContent = "Ask your local mesh for the values.";
        } else if (note !== null && m.value("radio") !== "" && !m.unread.has("radio"))
          note.textContent = radioText(m.value("radio"));
        if (isCustom() && !m.changed("radio")) {
          const hint = own.element.querySelector(".cfg-note");
          if (hint !== null) hint.textContent = "For example 910.525,62.5,7,5";
        }
      },
      reset: () => {
        const v = m.value("radio");
        const at = PRESETS.findIndex(([, r]) => r === v);
        select.value = !m.changed("radio") ? "keep" : at === -1 ? "custom" : String(at);
        custom.value = v;
        showCustom();
      },
    },
  ];
}

/** The form for the model's values as they are now. After a template it is built again. */
export function createForm(m: FormModel, a: FormActions): HTMLElement {
  const controls: Control[] = [];
  const bar = h("span", { role: "status" });
  const undo = button("Undo all", { key: "undo" }, () => {
    m.undo();
    reset();
    review.focus();
  });
  const review = button("Review changes", { key: "review", primary: true }, () => undefined);
  review.addEventListener("click", () => {
    const [bad] = m.problems();
    if (bad !== undefined) focusField(bad);
    else if (m.changes().length > 0) a.review();
  });
  const todo = h("ul", { class: "cfg-todo" });

  const focusField = (id: FieldId): void => {
    const c = controls.find((x) => x.id === id);
    if (c === undefined) return;
    const folded = c.input.closest("details");
    if (folded !== null) folded.open = true;
    c.input.focus();
  };

  const sync = (): void => {
    for (const c of controls) c.sync();
    const n = m.changes().length;
    const bad = m.problems().length;
    const text =
      bad > 0
        ? count(bad, "setting needs fixing", "settings need fixing")
        : n > 0
          ? count(n, "change not saved", "changes not saved")
          : "No changes yet";
    // Set only when it differs: a screen reader reads this line out.
    if (bar.textContent !== text) bar.textContent = text;
    undo.hidden = n === 0;
    review.classList.toggle("dim", n === 0 || bad > 0);
    if (n === 0) review.setAttribute("aria-disabled", "true");
    else review.removeAttribute("aria-disabled");
    fill(
      todo,
      ...m
        .todo()
        .map((t) =>
          h(
            "li",
            { class: t.done ? "done" : "" },
            svgIcon("0 0 18 18", t.done ? CHECK : ""),
            t.text,
            h("span", { class: "sr-only" }, t.done ? " (done)" : " (to do)"),
          ),
        ),
    );
  };
  const reset = (): void => {
    for (const c of controls) c.reset();
    sync();
  };

  const section = (s: Section): HTMLElement | null => {
    const parts = s.fields
      .filter((id) => m.has(id))
      .flatMap((id) => {
        const [elements, control] =
          id === "radio"
            ? radioControl(m, sync)
            : ((): [HTMLElement[], Control] => {
                const [e, c] = plainControl(m, field(id), sync);
                return [[e], c];
              })();
        controls.push(control);
        return elements;
      });
    if (parts.length === 0) return null;
    return h(
      "section",
      { class: "cfg-section", "aria-labelledby": `s-${s.id}` },
      h("h2", { id: `s-${s.id}`, tabindex: "-1" }, s.name),
      s.text === "" ? null : h("p", { class: "mute" }, s.text),
      h("div", { class: "cfg-grid" }, ...parts),
    );
  };

  const form = FORMS[m.role];
  const sections = form.sections.map((s) => ({ s, element: section(s) }));
  const more = form.more.map(section);
  const jump = (s: Section): HTMLElement => {
    const link = h("a", { href: `#s-${s.id}` }, s.name);
    // The hash of this page chooses the view, so the jump leaves it alone.
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const target = document.getElementById(`s-${s.id}`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView();
    });
    return h("li", {}, link);
  };

  const element = h(
    "div",
    {},
    m.transmit === "not configured" && !m.restartNeeded
      ? h(
          "div",
          { class: "cfg-fresh" },
          h(
            "b",
            {},
            m.role === "repeater"
              ? "This repeater is not transmitting yet. Before you put it up:"
              : "This companion is not transmitting yet. To get it on the air:",
          ),
          todo,
        )
      : null,
    m.unread.size > 0
      ? h(
          "div",
          { class: "cfg-fresh" },
          h("b", {}, "The node did not answer for every setting."),
          h("p", {}, "The ones without an answer cannot be changed until they are read."),
          button("Read again", { key: "read-again" }, a.readAgain),
        )
      : null,
    h(
      "div",
      { class: "cfg-cols" },
      h(
        "nav",
        { class: "cfg-nav", "aria-label": "Sections" },
        h("ul", {}, ...sections.filter((x) => x.element !== null).map((x) => jump(x.s))),
      ),
      h(
        "div",
        { class: "cfg-main" },
        ...sections.map((x) => x.element),
        more.some((e) => e !== null)
          ? h(
              "details",
              { class: "cfg-more" },
              h("summary", {}, "Spam rules and hardware"),
              ...more,
            )
          : null,
        h(
          "p",
          { class: "cfg-section" },
          "Need a command that is not here? ",
          h("a", { href: "#terminal" }, "Open the terminal"),
          ". It keeps this connection.",
        ),
        m.role === "companion"
          ? h(
              "section",
              { class: "cfg-section" },
              h("h2", {}, "Then finish in the phone app"),
              h(
                "p",
                {},
                "Pair the phone with the node's Bluetooth PIN, which is 123456 on a new node, then change the PIN in the app. The default is public, and anyone who can pair can export this node's identity key.",
              ),
            )
          : null,
      ),
    ),
    h("div", { class: "cfg-bar" }, bar, undo, review),
  );
  reset();
  return element;
}
