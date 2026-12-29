import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";

const file = process.argv[2];
const require = createRequire(import.meta.url);
const mason = `${process.env.HOME}/.local/share/nvim/mason/packages/prettierd/node_modules/@fsouza/prettierd`;
const prettier = require(require.resolve("prettier", { paths: [dirname(file), mason] }));

const text = await readFile(file, "utf8");
const { ignored } = await prettier.getFileInfo(file, { ignorePath: ".prettierignore", resolveConfig: false });
let formatted = text;
if (!ignored) {
  const options = await prettier.resolveConfig(file, { editorconfig: true });
  formatted = await prettier.format(text, { ...options, filepath: file });
}

let end = formatted.length;
while (end > 0 && formatted[end - 1] === "\n") end--;
const output = formatted.slice(0, end) + "\n";
if (output !== text) await writeFile(file, output);
