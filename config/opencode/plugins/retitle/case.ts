export const MAX_CHARS = 36;
export const MAX_WORDS = 4;

export const MINOR = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "but",
  "by",
  "for",
  "in",
  "nor",
  "of",
  "on",
  "or",
  "the",
  "to",
  "vs",
  "via",
  "with",
]);

export const tokens = (title: string) => title.split(/\s+/u).filter(Boolean);

export const alnum = (token: string) => /[\p{L}\p{N}]/u.test(token);

export function titleCase(title: string) {
  const words = tokens(title);
  const first = words.findIndex(alnum);
  const last = words.findLastIndex(alnum);
  return words
    .map((word, index) => {
      if (/\p{Lu}/u.test(word)) return word;
      if (index > first && index < last && MINOR.has(word)) return word;
      return word.replace(/\p{Ll}/u, (letter) => letter.toUpperCase());
    })
    .join(" ");
}
