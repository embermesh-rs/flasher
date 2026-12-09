// Dedicated module worker: opens a backup off the main thread, so a high Argon2id work factor
// does not freeze the tab. The wasm is fetched from the site's own origin (CSP: connect-src
// 'self', script-src 'wasm-unsafe-eval'; the worker script itself is covered by script-src
// 'self'). The page terminates the worker after one job, which frees the wasm memory.
import { decryptBackup, initEm } from "../wasm/em";
import { runOpen, type OpenReply, type OpenRequest } from "./open-job";

self.addEventListener("message", (ev: MessageEvent<OpenRequest>) => {
  const req = ev.data;
  void (async () => {
    let reply: OpenReply;
    try {
      await initEm();
      reply = runOpen(req, decryptBackup);
    } catch {
      req.file.fill(0);
      reply = {
        ok: false,
        kind: "other",
        message: "The decoder could not be loaded.",
        code: null,
      };
    }
    if (reply.ok) self.postMessage(reply, { transfer: [reply.jsonl.buffer] });
    else self.postMessage(reply);
  })();
});
