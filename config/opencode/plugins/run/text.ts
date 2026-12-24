import { stripVTControlCharacters } from "node:util";

const limit = 6000;

export function clean(raw: string) {
  const lines = stripVTControlCharacters(raw)
    .split("\n")
    .map((line) => line.replace(/\r+$/u, "").split("\r").at(-1) ?? "");
  return lines.join("\n").trim();
}

export function tail(text: string, cut: boolean) {
  if (text.length <= limit && !cut) return { text, cut };
  const rest = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  const line = rest.indexOf("\n");
  return { text: line < 0 ? rest : rest.slice(line + 1), cut: true };
}

export function label(title: string | undefined) {
  return (title ?? "").replace(/\p{Cc}+/gu, " ").trim() || "OpenCode";
}
