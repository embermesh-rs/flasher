// Small pieces the views of the configure page share.
import { h, type Child } from "../ui/dom";

export interface ButtonOptions {
  key: string;
  primary?: boolean;
}

export function button(label: string, o: ButtonOptions, onClick: () => void): HTMLButtonElement {
  const b = h(
    "button",
    {
      type: "button",
      class: o.primary === true ? "btn primary big" : "btn",
      "data-key": o.key,
    },
    label,
  );
  // An unavailable button stays focusable and says so, instead of vanishing from the tab order.
  b.addEventListener("click", () => {
    if (b.getAttribute("aria-disabled") !== "true") onClick();
  });
  return b;
}

/** A question in a dialog. Resolves to whether the person agreed; Escape is a no. */
export function askPerson(title: string, text: string, yes: string, no: string): Promise<boolean> {
  return new Promise((resolve) => {
    const before = document.activeElement;
    const done = (v: boolean): void => {
      dialog.close();
      dialog.remove();
      if (before instanceof HTMLElement && before.isConnected) before.focus();
      resolve(v);
    };
    const go = button(yes, { key: "dlg-yes", primary: true }, () => {
      done(true);
    });
    const dialog = h(
      "dialog",
      { class: "dlg", "aria-labelledby": "ask-h", "aria-describedby": "ask-p" },
      h("h2", { id: "ask-h" }, title),
      h("p", { id: "ask-p", class: "dlg-body" }, text),
      h(
        "div",
        { class: "row dlg-foot" },
        button(no, { key: "dlg-no" }, () => {
          done(false);
        }),
        go,
      ),
    );
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      done(false);
    });
    document.body.append(dialog);
    dialog.showModal();
    go.focus();
  });
}

/** A heading that takes the focus when its part of the page appears. */
export function heading(tag: "h1" | "h2", text: string): HTMLHeadingElement {
  return h(tag, { tabindex: "-1", "data-focus": true }, text);
}

export function actions(...children: Child[]): HTMLElement {
  return h("div", { class: "row cfg-actions" }, ...children);
}
