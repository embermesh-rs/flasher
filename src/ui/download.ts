// Save bytes the page already holds (and has verified) as a file download, with no request.
import { h } from "./dom";

/** How long the Blob URL lives after the click, so the browser can start reading it. */
const REVOKE_AFTER_MS = 1000;

/**
 * Offer `bytes` as a download called `name`: a Blob URL on a throwaway `<a download>` that is
 * clicked, then revoked. `name` is a plain file name chosen by the caller, not a path.
 */
export function downloadBytes(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
  const a = h("a", { href: url, download: name, hidden: true });
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, REVOKE_AFTER_MS);
  }
}
