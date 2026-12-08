import { generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";

/** A GitHub App key for tests, made on the fly (GitHub hands out PKCS#1 PEM files). */
export function testAppKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKey, publicKey };
}

function header(path: string, size: number, type: string): Buffer {
  const block = Buffer.alloc(512);
  block.write(path.slice(0, 100), 0, "utf8");
  block.write("0000644\0", 100, "ascii");
  block.write("0000000\0", 108, "ascii");
  block.write("0000000\0", 116, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  block.write("00000000000\0", 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

const pad = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

export type TarItem = { path: string; content?: string | Buffer; type?: "0" | "5" | "g" | "x" };

/** A tar archive as GitHub sends it, gzipped: long paths get a pax header. */
export function tarball(items: TarItem[]): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const data =
      typeof item.content === "string" ? Buffer.from(item.content) : (item.content ?? Buffer.alloc(0));
    let name = item.path;
    if (Buffer.byteLength(name) > 100 && (item.type ?? "0") === "0") {
      const record = (value: string) => {
        const body = ` path=${value}\n`;
        let length = body.length;
        while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
        return `${length}${body}`;
      };
      const pax = Buffer.from(record(name));
      parts.push(header("PaxHeader", pax.length, "x"), pad(pax));
      name = name.slice(0, 99);
    }
    parts.push(header(name, data.length, item.type ?? "0"), pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
