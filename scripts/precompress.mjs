// Writes a Brotli and a gzip copy next to every script and style sheet of a build:
//   node scripts/precompress.mjs <directory>...
// The server sends the copy a browser accepts (apps/server/src/http/static.ts).
// Run it last: the copies must match the finished files.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const directories = process.argv.slice(2);
if (directories.length === 0) throw new Error("Name the directories with the built files.");

let before = 0;
let after = 0;
for (const directory of directories) {
  const names = (await readdir(directory)).filter((name) => /\.(js|css)$/.test(name));
  await Promise.all(
    names.map(async (name) => {
      const file = path.join(directory, name);
      const content = await readFile(file);
      const [br, gz] = await Promise.all([
        promisify(brotliCompress)(content, {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
            [constants.BROTLI_PARAM_SIZE_HINT]: content.length,
          },
        }),
        promisify(gzip)(content, { level: constants.Z_BEST_COMPRESSION }),
      ]);
      await Promise.all([writeFile(`${file}.br`, br), writeFile(`${file}.gz`, gz)]);
      before += content.length;
      after += br.length;
    }),
  );
}
process.stdout.write(
  `Compressed ${Math.round(before / 1024)} KB of scripts and styles to ${Math.round(after / 1024)} KB\n`,
);
