import { describe, expect, it } from "vitest";
import { gunzipSync } from "node:zlib";
import { tarball } from "../test/github";
import { TarReader } from "./tar";

function read(archive: Buffer, chunkSize: number, accept = () => true) {
  const files: Record<string, string> = {};
  const reader = new TarReader(accept, (entry, data) => (files[entry.path] = data.toString("utf8")));
  for (let offset = 0; offset < archive.length; offset += chunkSize) {
    reader.push(archive.subarray(offset, offset + chunkSize));
  }
  return { files, finished: reader.finished };
}

describe("TarReader", () => {
  const archive = gunzipSync(
    tarball([
      {
        path: "pax_global_header",
        content: "52 comment=0123456789abcdef0123456789abcdef01234567\n",
        type: "g",
      },
      { path: "example-org-app-0123456/", type: "5" },
      { path: "example-org-app-0123456/README.md", content: "# App\n" },
      { path: `example-org-app-0123456/${"deep/".repeat(30)}notes.md`, content: "Long path" },
      { path: "example-org-app-0123456/empty.txt", content: "" },
    ]),
  );

  it.each([1, 7, 512, 100_000])("reads files, pax paths and the end in chunks of %i bytes", (size) => {
    const { files, finished } = read(archive, size);
    expect(files).toEqual({
      "example-org-app-0123456/README.md": "# App\n",
      [`example-org-app-0123456/${"deep/".repeat(30)}notes.md`]: "Long path",
      "example-org-app-0123456/empty.txt": "",
    });
    expect(finished).toBe(true);
  });

  it("keeps only the files it accepts", () => {
    const { files } = read(archive, 4096, () => false);
    expect(files).toEqual({});
  });

  it("is not finished on a cut archive", () => {
    expect(read(archive.subarray(0, 1024), 512).finished).toBe(false);
  });
});
