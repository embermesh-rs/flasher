// Whether a page is shown inside another page. The pages that open a device chooser refuse to run
// there.

/**
 * Whether this page is inside another page. With `serial=(self)` and `bluetooth=(self)` in the
 * Permissions-Policy a frame cannot get a device by itself, but on a host that cannot send headers
 * (the Pages fallback) any site could frame a page with `allow="bluetooth"` and sit invisible
 * controls over the device chooser. Reading `top` from a cross-origin frame is allowed (only its
 * properties are blocked), and anything odd counts as framed.
 */
export function isFramed(win: { readonly top: unknown; readonly self: unknown }): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}
