// A minimal age v1 passphrase encryptor (scrypt recipient, one chunk) for the tests, built from
// node:crypto, so the fixtures are made here and the real wasm decoder opens them.
import { createCipheriv, createHmac, hkdfSync, randomBytes, scryptSync } from "node:crypto";

const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64").replace(/=+$/, "");

function seal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Buffer {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

/** `plain` (under 64 KiB, not empty) as an age file for `passphrase`. */
export function ageEncrypt(plain: Uint8Array, passphrase: string, logN = 10): Uint8Array {
  if (plain.length === 0 || plain.length > 65536) throw new Error("one chunk only");
  const fileKey = randomBytes(16);
  const salt = randomBytes(16);
  const wrapKey = scryptSync(
    passphrase,
    Buffer.concat([Buffer.from("age-encryption.org/v1/scrypt"), salt]),
    32,
    { N: 2 ** logN, r: 8, p: 1 },
  );
  const wrapped = seal(wrapKey, Buffer.alloc(12), fileKey);
  const head = `age-encryption.org/v1\n-> scrypt ${b64(salt)} ${String(logN)}\n${b64(wrapped)}\n---`;
  const macKey = Buffer.from(hkdfSync("sha256", fileKey, Buffer.alloc(0), "header", 32));
  const mac = createHmac("sha256", macKey).update(head).digest();
  const nonce = randomBytes(16);
  const streamKey = Buffer.from(hkdfSync("sha256", fileKey, nonce, "payload", 32));
  const lastChunkNonce = Buffer.alloc(12);
  lastChunkNonce[11] = 1;
  return Buffer.concat([
    Buffer.from(`${head} ${b64(mac)}\n`),
    nonce,
    seal(streamKey, lastChunkNonce, plain),
  ]);
}
