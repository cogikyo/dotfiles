import {
  detectLinks,
  MAX_LINK_URL_BYTES,
  TextAttributes,
  type RGBA,
  type SimpleHighlight,
  type TextChunk,
} from "@opentui/core";
import { BlockList, isIP } from "node:net";

type Link = { url: string; label?: string };
export type Span = { text: string; bold?: boolean; italic?: boolean; link?: Link };
type Mark = Span & { start: number; end: number };

const local = new BlockList();
local.addAddress("0.0.0.0");
local.addSubnet("127.0.0.0", 8);
local.addSubnet("169.254.0.0", 16);
local.addSubnet("224.0.0.0", 4);
local.addAddress("255.255.255.255");
local.addAddress("::", "ipv6");
local.addAddress("::1", "ipv6");
local.addSubnet("fe80::", 10, "ipv6");
local.addSubnet("ff00::", 8, "ipv6");

function allowed(raw: string) {
  const authority = /^https?:\/\/([^/?#]+)/iu.exec(raw)?.[1].toLowerCase();
  if (!authority || /[\\\s\p{Cc}\p{Cf}<>"`]|%(?![\da-f]{2})/iu.test(raw)) return false;
  const url = URL.parse(raw);
  if (!url || Math.max(Buffer.byteLength(raw), Buffer.byteLength(url.href)) > MAX_LINK_URL_BYTES) return false;
  const host = url.hostname;
  if (authority !== host && authority.replace(/:\d+$/u, "") !== host) return false;
  const ip = host.replace(/^\[|\]$/gu, "");
  if (isIP(ip)) return !local.check(ip, ip === host ? "ipv4" : "ipv6");
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(host) && !host.endsWith(".localhost");
}

function bare(content: string, starts: Set<number>, highlights: SimpleHighlight[], marks: Mark[]) {
  const chunks = detectLinks([{ __isChunk: true, text: content }], { content, highlights });
  let at = 0;
  for (const { text, link } of chunks) {
    const start = at;
    at += text.length;
    if (!link || !starts.has(start)) continue;
    let end = at;
    if (content[end] === "]") {
      let open = 0;
      for (const char of text) {
        if (char === "[") open++;
        if (char === "]" && open) open--;
      }
      while (open-- > 0 && content[end] === "]") end++;
    }
    const url = content.slice(start, end);
    if (allowed(url)) marks.push({ start, end, text: url, link: { url } });
  }
}

function anchor(source: string, start: number, target: number, url: string): Mark | undefined {
  if (!Number.isInteger(target) || !allowed(url) || !source.startsWith(url, target)) return;
  const end = target + url.length;
  const close = target - 2;
  if (source[start] !== "[" || close <= start || source.slice(close, target) !== "](")
    return { start: target, end, text: url, link: { url } };
  const label = source.slice(start + 1, close);
  if (source[end] !== ")") return { start, end, text: source.slice(start, end), link: { url, label } };
  const text = !label || label === url || `https://${label}` === url ? url : `${label} (${url})`;
  return { start, end: end + 1, text, link: { url, label } };
}

function emphasis(source: string, start: number, text: string): Mark | undefined {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ’'-]*$/u.test(text)) return;
  const end = start + text.length + 4;
  if (source.slice(start, end) !== `**${text}**`) return;
  if (start && !/\s/u.test(source[start - 1])) return;
  if (end < source.length && !/[\s.,!?:;]/u.test(source[end])) return;
  return { start, end, text, bold: true };
}

const key = crypto.randomUUID();
const marker = new RegExp(`${key}(\\d+)[;x]`, "gu");
const first = (text: string) => Number(text.matchAll(marker).next().value?.[1]);
const scheme = new RegExp(`https?://${key}(\\d+);`, "giu");
const trailing = new RegExp(`${marker.source}([*_~]*)$`, "u");

function ranges(source: string, prose: boolean) {
  const marks: Mark[] = [];
  const openers = new Map<number, string>();
  const highlights: SimpleHighlight[] = [];
  const wrapped = new Set<number>();
  const scan = source.split("");
  const indexed = source.replaceAll(
    /https?:\/\/|\[|(?:\*+|_+|~+)(?=[\p{L}\p{N}])|(?<=[^\s\\*_~])(?=[*_~])/giu,
    (part, at: number) => {
      if (/[*_~]/u.test(part)) {
        if (at && !/[\s([<“‘:–—"']/u.test(source[at - 1])) return part;
        if (/https?:\/\/[^\s<>"`]*$/iu.test(source.slice(0, at))) return part;
        openers.set(at, part);
      }
      const suffix = part || /[\p{P}\p{S}]/u.test(source[at - 1]) ? ";" : "x";
      return `${part}${key}${at}${suffix}`;
    },
  );
  const paired = (children: string, width: 1 | 2 | "strike") => {
    const run = children.startsWith(key) && openers.get(first(children));
    const url = run && children.matchAll(scheme).next().value;
    if (url && !children.slice(0, url.index).replaceAll(marker, "")) wrapped.add(Number(url[1]));
    const ending = trailing.exec(children);
    if (!ending) return children;
    const close = Number(ending[1]) + ending[2].length;
    const end = close + (width === "strike" ? (source.startsWith("~~", close) ? 2 : 1) : width);
    if (url && source.startsWith(run, close)) {
      const after = close + run.length;
      highlights.push([close, after, "conceal", { conceal: "" }]);
      if (/[:–—]/u.test(source[after])) scan[after] = " ";
    }
    return `${children}${key}${end};`;
  };
  const named = (label: string, href: string) => {
    const start = first(label);
    if (source[start] === "[") scan[start] = " ";
    const mark = anchor(source, start, first(href), href.replaceAll(marker, ""));
    if (mark) marks.push(mark);
    return "";
  };
  const visible = Bun.markdown.render(
    indexed,
    {
      code: () => "",
      codespan: () => "",
      link: (label, { href }) => named(label, href),
      image: (label, { src }) => named(label, src),
      emphasis: (children) => paired(children, 1),
      strikethrough: (children) => paired(children, "strike"),
      strong: (children) => {
        if (prose && children.startsWith(key)) {
          const mark = emphasis(source, first(children), children.replaceAll(marker, ""));
          if (mark) marks.push(mark);
        }
        return paired(children, 2);
      },
    },
    { noHtmlBlocks: true, noHtmlSpans: true, tables: false, tasklists: false, strikethrough: true, autolinks: false },
  );
  const starts = new Set<number>();
  for (const match of visible.matchAll(scheme)) {
    const start = Number(match[1]);
    const before = source.slice(Math.max(0, start - 2), start);
    if (wrapped.has(start) || /(?:^|[\s([<“‘:–—])["']?$|\*\*$/u.test(before)) starts.add(start);
  }
  bare(scan.join(""), starts, highlights, marks);
  return marks.toSorted((a, b) => a.start - b.start);
}

export function inline(source: string, mode: "prose" | "literal" = "prose"): Span[] {
  if (!/https?:\/\/|\*\*/iu.test(source)) return [{ text: source }];
  const spans: Span[] = [];
  let at = 0;
  for (const { start, end, ...span } of ranges(source, mode === "prose")) {
    if (start < at) continue;
    if (start > at) spans.push({ text: source.slice(at, start) });
    spans.push(span);
    at = end;
  }
  if (at < source.length) spans.push({ text: source.slice(at) });
  return spans;
}

export function chunk({ text, link, bold, italic }: Span, fg: RGBA, web: RGBA): TextChunk {
  return {
    __isChunk: true,
    text,
    link,
    fg: link ? web : fg,
    attributes:
      (bold ? TextAttributes.BOLD : 0) | (italic ? TextAttributes.ITALIC : 0) | (link ? TextAttributes.UNDERLINE : 0),
  };
}
