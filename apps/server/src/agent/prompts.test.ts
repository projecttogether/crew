import { describe, expect, it } from "vitest";
import { contextFilesBlock } from "./prompts";

function build(files: Record<string, string>, contextFiles: string[], limit: number) {
  const refs: string[] = [];
  const snapshot = {
    repository: "example-org/app",
    commit: "0123456789abcdef",
    paths: Object.keys(files),
    files: new Map(Object.entries(files)),
  };
  const result = contextFilesBlock(
    [{ snapshot, contextFiles }],
    (_snapshot, path, lines, total) => {
      refs.push(`${path} ${lines}/${total}`);
      return `F${refs.length}`;
    },
    limit,
  );
  return { ...result, refs };
}

describe("contextFilesBlock", () => {
  const files = {
    "docs/a.md": "one\ntwo\n",
    "docs/b.md": "three\nfour\nfive\n",
    "docs/c.md": "a long line that does not fit any more\n",
    "docs/d.md": "six\n",
  };

  it("adds each file once, in the order of the settings", () => {
    const { refs, block } = build(files, ["docs/d.md", "docs/"], 1000);
    expect(refs).toEqual(["docs/d.md 1/1", "docs/a.md 2/2", "docs/b.md 3/3", "docs/c.md 1/1"]);
    expect(block).not.toContain("<note>");
  });

  it("cuts the first file over the limit at a line, leaves out others that don't fit and names them", () => {
    const { refs, texts, block } = build(files, ["docs/", "gone.md"], 21);
    // d.md is short enough for the room that is left after the cut.
    expect(refs).toEqual(["docs/a.md 2/2", "docs/b.md 2/3", "docs/d.md 1/1"]);
    expect(texts).toEqual(["one\ntwo", "three\nfour", "six"]);
    expect(block).toContain(
      "<note>Not in the repository: gone.md. The context files were cut at 21 characters: docs/b.md after line 2 was cut; docs/c.md left out. Read the rest with read_file.</note>",
    );
  });
});
