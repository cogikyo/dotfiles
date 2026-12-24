import type { Plugin } from "@opencode/plugin/effect";
import { Effect } from "effect";

type Storage = Plugin.Context["storage"];
type Entry = Effect.Success<ReturnType<Storage["scan"]>>["entries"][number];

export const scan = Effect.fn("publish.scan")(function* (storage: Storage, prefix: string) {
  const found: Entry[] = [];
  let after: string | undefined;
  do {
    const page = yield* storage.scan({ prefix, after, limit: 1000 });
    found.push(...page.entries);
    after = page.next;
  } while (after);
  return found;
});
