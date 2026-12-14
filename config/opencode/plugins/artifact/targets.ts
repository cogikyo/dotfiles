import { split } from "../sessions/tags.ts";

const REFERENCES =
  /https?:\/\/[^\s<>"'`()[\]{}|\\^]+|(?<![\w./-])(?:(?:LeadPier|PR|[\w./-]+\/[\w.-]+)\s+|[\w./-]*)#\d+\b/giu;
const TICKET =
  /^https?:\/\/(github\.com|git\.linecode\.dev)\/([\w.-]+)\/([\w.-]+)\/(issues|pulls?)\/([1-9]\d*)\/?(?:[?#].*)?$/iu;

export type Target = { readonly key: string; readonly label: string; readonly name?: string };

function leadpier(number: string): Target {
  const name = `LeadPier #${number}`;
  return { key: `leadpier#${number}`, label: name, name };
}

export function ticket(value: string): Target | undefined {
  const short = /^(?:LeadPier(?:\/management)?\s*|management)#([1-9]\d*)$/iu.exec(value);
  if (short) return leadpier(short[1]);
  const match = TICKET.exec(value);
  if (!match) return;
  const [, host, owner, repo, kind, number] = match;
  const slug = `${host}/${owner}/${repo}/${kind}`.toLowerCase();
  if (slug === "git.linecode.dev/leadpier/management/issues") return leadpier(number);
  return { key: `${slug}/${number}`, label: `https://${host}/${owner}/${repo}/${kind}/${number}` };
}

function references(text: string) {
  return Array.from(text.matchAll(REFERENCES), (match) => {
    const value = match[0].replace(/[.,;:!?]+$/u, "");
    return { index: match.index, value, target: ticket(value) };
  });
}

export function opening(text: string, title: string) {
  const prompt = text.trim();
  const refs = references(prompt);
  const first = refs.find((ref) => ref.target);
  if (!first?.target) return;
  const { target } = first;
  const titled = references(split(title).plain);
  if (titled.some((ref) => ref.value.startsWith("#") && ref.index !== 0)) return;
  for (const ref of [...refs, ...titled]) {
    if (ref.target?.key === target.key) continue;
    if (!ref.value.startsWith("#") || leadpier(ref.value.slice(1)).key !== target.key) return;
  }
  const heading = first.index === 0 && /^:\s+\S/u.test(prompt.slice(first.value.length));
  return heading || titled.length ? target : undefined;
}
