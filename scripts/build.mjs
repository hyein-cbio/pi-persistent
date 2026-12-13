import { build } from "esbuild";
import { writeFile, mkdir } from "node:fs/promises";
import { relative, dirname } from "node:path";

import * as schemas from "../extensions/lib/schema.ts";

// Pi resolves extensions/index.ts first in the checkout and index.js in the tarball.
// Materialize JSON Schema once. A bare TypeBox import in the published shell can
// force Pi to fall back from native ESM to JIT even when the file is already JS.
const { outputFiles, metafile } = await build({
  entryPoints: ["extensions/index.ts"],
  outdir: "extensions",
  chunkNames: "dist/[name]",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  minify: true,
  lineLimit: 120,
  splitting: true,
  packages: "external",
  plugins: [
    {
      name: "static-tool-schemas",
      setup(builder) {
        builder.onLoad({ filter: /schema\.ts$/ }, () => ({
          contents: Object.entries(schemas)
            .map(([name, value]) => "export const " + name + " = " + JSON.stringify(value) + ";")
            .join("\n"),
        }));
      },
    },
  ],
  write: false,
  metafile: true,
});
const shell = metafile.outputs["extensions/index.js"];
if (
  outputFiles.length !== 2 ||
  !metafile.outputs["extensions/dist/controller.js"] ||
  Object.keys(shell.inputs).some(
    (path) => !["extensions/index.ts", "extensions/lib/schema.ts", "extensions/lib/entries.ts"].includes(path),
  ) ||
  shell.imports.length !== 1 ||
  !shell.imports.some((i) => i.kind === "dynamic-import" && i.path === "extensions/dist/controller.js")
) {
  throw Error("Expected a standalone registration shell and one lazy controller bundle");
}
for (const file of outputFiles) {
  await mkdir(dirname(file.path), { recursive: true });
  await writeFile(file.path, file.contents);
  console.log(`${relative(process.cwd(), file.path)}: ${file.contents.length} bytes`);
}
