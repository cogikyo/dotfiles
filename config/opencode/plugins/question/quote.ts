import type { Renderable } from "@opentui/core";
import { prompts } from "../statusline/prompt.ts";
import type { Row } from "./rpc.ts";

export type Editor = Renderable & {
  readonly plainText: string;
  readonly logicalCursor: { readonly row: number; readonly col: number };
  setCursor(row: number, col: number): void;
  insertText(text: string): void;
  deleteRange(startLine: number, startCol: number, endLine: number, endCol: number): void;
};

function editable(node: Renderable): node is Editor {
  return (
    "plainText" in node &&
    "logicalCursor" in node &&
    "setCursor" in node &&
    "insertText" in node &&
    "deleteRange" in node
  );
}

export function refKey(row: Pick<Row, "asker" | "id">) {
  return `${row.asker}\0${row.id}`;
}

export function flatText(value: string) {
  return value.replaceAll(/\s+/gu, " ").trim();
}

export function formatQuote(
  row: Row,
  scope: { readonly sessionID: string; readonly rows: readonly Row[]; readonly used?: ReadonlyMap<string, string> },
) {
  const text = flatText(row.text);
  const child = row.asker !== scope.sessionID;
  const sameHeader = scope.rows.some((other) => other.id !== row.id && other.header === row.header);
  const key = refKey(row);
  const taken = (candidate: string) => {
    if (!scope.used) return false;
    for (const [other, line] of scope.used) {
      if (other !== key && line === candidate) return true;
    }
    return false;
  };
  const label = child ? `${row.header} (${row.title})` : row.header;
  const base = `↩ ${label}: ${text}`;
  if (!sameHeader && !taken(base)) return base;
  const tag = child ? `${row.title} · ${row.id.slice(-6)}` : row.id.slice(-6);
  const disambiguated = `↩ ${row.header} (${tag}): ${text}`;
  if (!taken(disambiguated)) return disambiguated;
  return `↩ ${row.header} (${row.id}): ${text}`;
}

export function findEditor(anchor: Renderable | undefined): Editor | undefined {
  const host = anchor?.parent;
  if (!host || host.isDestroyed) return;
  const found = prompts(host).find((node) => !node.isDestroyed && editable(node));
  return found && editable(found) ? found : undefined;
}

export function hasQuote(draft: string, line: string) {
  return draft.split("\n").includes(line);
}

export function insertQuote(editor: Editor, line: string) {
  if (editor.isDestroyed) return false;
  const before = editor.plainText;
  const lines = before.split("\n");
  if (lines.includes(line)) return true;
  let insertRow = 0;
  while (insertRow < lines.length && lines[insertRow]?.startsWith("↩ ")) insertRow++;
  const cursor = editor.logicalCursor;
  editor.setCursor(insertRow, 0);
  editor.insertText(`${line}\n`);
  if (before.length > 0) {
    const nextRow = cursor.row >= insertRow ? cursor.row + 1 : cursor.row;
    editor.setCursor(nextRow, cursor.col);
  }
  return true;
}

export function removeQuote(editor: Editor, line: string) {
  if (editor.isDestroyed) return false;
  const lines = editor.plainText.split("\n");
  const row = lines.indexOf(line);
  if (row === -1) return false;
  const cursor = editor.logicalCursor;
  if (row < lines.length - 1) {
    editor.deleteRange(row, 0, row + 1, 0);
  } else if (row > 0) {
    editor.deleteRange(row - 1, lines[row - 1]?.length ?? 0, row, lines[row]?.length ?? 0);
  } else {
    editor.deleteRange(0, 0, 0, lines[0]?.length ?? 0);
  }
  if (cursor.row > row) {
    editor.setCursor(cursor.row - 1, cursor.col);
  } else if (cursor.row === row) {
    editor.setCursor(Math.max(0, row - (row === lines.length - 1 && row > 0 ? 1 : 0)), 0);
  }
  return true;
}
