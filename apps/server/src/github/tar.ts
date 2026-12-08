/**
 * A small streaming reader of tar archives (ustar, with pax and GNU long
 * names), enough for GitHub's tarballs. It keeps only the files `accept`
 * wants, so an archive full of large or binary files never fills the memory.
 */

const BLOCK = 512;

export type TarEntry = { path: string; size: number };

/** Entry types: regular files, pax headers (`x` for the next entry, `g` global) and GNU long names (`L`). */
const FILE_TYPES = new Set(["0", "\0", "7"]);

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function octal(block: Buffer, start: number, length: number): number {
  const field = block.subarray(start, start + length);
  // Base-256 (a high bit set) is for sizes over 8 GB, which no kept file has.
  if (field[0]! & 0x80) return Number.MAX_SAFE_INTEGER;
  const value = text(block, start, length).trim();
  return value ? parseInt(value, 8) : 0;
}

/** `path=…` from pax records ("<length> <key>=<value>\n"). */
function paxPath(data: Buffer): string | null {
  let offset = 0;
  let path: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals !== -1 && record.slice(0, equals) === "path") path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

/** Longest pax header or GNU long name read; longer ones are skipped. */
const MAX_META_BYTES = 64 * 1024;

export class TarReader {
  private buffer: Buffer = Buffer.alloc(0);
  /** Bytes of the current entry's data still to read, then its padding. */
  private remaining = 0;
  private padding = 0;
  private current: { kind: "file" | "pax" | "long" | "skip"; entry: TarEntry; chunks: Buffer[] } | null =
    null;
  private nextPath: string | null = null;
  private done = false;

  constructor(
    /** Whether to keep the data of an entry (called before its data is read). */
    private readonly accept: (entry: TarEntry) => boolean,
    private readonly onFile: (entry: TarEntry, data: Buffer) => void,
  ) {}

  /** Whether the archive's end (two empty blocks) was read. */
  get finished(): boolean {
    return this.done;
  }

  push(chunk: Buffer): void {
    if (this.done) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.current) {
        if (!this.readData()) return;
        continue;
      }
      if (this.padding > 0) {
        const skip = Math.min(this.padding, this.buffer.length);
        this.buffer = this.buffer.subarray(skip);
        this.padding -= skip;
        if (this.padding > 0) return;
      }
      if (this.buffer.length < BLOCK) return;
      const header = this.buffer.subarray(0, BLOCK);
      this.buffer = this.buffer.subarray(BLOCK);
      if (header.every((byte) => byte === 0)) {
        // The end: two empty blocks; one is enough to stop.
        this.done = true;
        return;
      }
      this.startEntry(header);
    }
  }

  private startEntry(header: Buffer) {
    const type = text(header, 156, 1) || "0";
    const size = octal(header, 124, 12);
    const name = text(header, 0, 100);
    const prefix = text(header, 345, 155);
    const path = this.nextPath ?? (prefix ? `${prefix}/${name}` : name);
    const entry = { path, size };
    let kind: "file" | "pax" | "long" | "skip" = "skip";
    if (type === "x" || type === "L") {
      kind = size <= MAX_META_BYTES ? (type === "x" ? "pax" : "long") : "skip";
    } else {
      // Only the next entry gets an extended name.
      this.nextPath = null;
      if (FILE_TYPES.has(type) && this.accept(entry)) kind = "file";
    }
    this.current = { kind, entry, chunks: [] };
    this.remaining = size;
    this.padding = (BLOCK - (size % BLOCK)) % BLOCK;
  }

  /** Reads the current entry's data; false when more input is needed. */
  private readData(): boolean {
    const current = this.current!;
    const take = Math.min(this.remaining, this.buffer.length);
    if (take > 0) {
      if (current.kind !== "skip") current.chunks.push(this.buffer.subarray(0, take));
      this.buffer = this.buffer.subarray(take);
      this.remaining -= take;
    }
    if (this.remaining > 0) return false;
    this.current = null;
    const data = Buffer.concat(current.chunks);
    if (current.kind === "file") this.onFile(current.entry, data);
    else if (current.kind === "pax") this.nextPath = paxPath(data) ?? this.nextPath;
    else if (current.kind === "long") this.nextPath = data.toString("utf8").replace(/\0+$/, "");
    return true;
  }
}
