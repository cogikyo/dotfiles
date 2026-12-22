import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Logger } from "effect";
import { block, roleEntry, slot } from "../collab/rules.ts";
import { propose, type Role } from "../sessions/roles.ts";
import { SYSTEM_IDENTITY, transformBody } from "./claude-auth/transforms.js";
import { type Draft, freezing, type Turn } from "./freeze.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const roster = "\n\nAvailable subagents:\n- build/general: builds";

function draft(prompt: string | undefined, listing: string | undefined, head = "hello"): Draft {
  return {
    model: "claude-opus-5-5",
    system: [
      { type: "text", text: SYSTEM_IDENTITY },
      { type: "text", text: prompt ?? "default prompt" },
      { type: "text", text: "# Your Model" },
    ],
    tools: [{ name: "subagent", description: `Run a subagent.${listing ?? ""}` }],
    messages: [{ role: "user", content: head }],
  };
}

function turn(source: string | undefined, kind = "primary"): Turn {
  return { sessionID: "s", kind, agent: "a", account: "anthropic-personal", ttl: 60_000, source };
}

const texts = (sent: Draft) => sent.system.map((entry) => entry.text);
const description = (sent: Draft) => sent.tools?.[0]?.description;

describe("freeze", () => {
  test("a cold request publishes only when committed", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW);
    const next = freeze(draft("new", roster), turn("new"), NOW + 1);
    expect(texts(next.draft)[1]).toBe("new");
  });

  test("a committed snapshot freezes prompt and roster while warm", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const next = freeze(draft("new", "\n\nAvailable subagents:\n- other"), turn("new"), NOW + 1);
    expect(texts(next.draft)[1]).toBe("old");
    expect(description(next.draft)).toBe(`Run a subagent.${roster}`);
  });

  test("an older response cannot overwrite a newer commit", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    const early = freeze(draft("one", roster), turn("one"), NOW);
    const late = freeze(draft("two", roster), turn("two"), NOW + 1);
    late.commit(NOW + 1);
    early.commit(NOW);
    expect(texts(freeze(draft("three", roster), turn("three"), NOW + 2).draft)[1]).toBe("two");
  });

  test("non-primary requests reuse a warm snapshot without writing it", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const compaction = freeze(draft("new", roster), turn("new", "compaction"), NOW + 1);
    expect(texts(compaction.draft)[1]).toBe("old");
    const flattened = freeze(draft("new", roster, "checkpoint"), turn("new", "compaction"), NOW + 2);
    expect(texts(flattened.draft)[1]).toBe("new");
    flattened.commit(NOW + 2);
    expect(texts(freeze(draft("new", roster), turn("new"), NOW + 3).draft)[1]).toBe("old");
  });

  test("an emptied roster keeps the held listing", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    expect(description(freeze(draft("old", undefined), turn("old"), NOW + 1).draft)).toBe(`Run a subagent.${roster}`);
  });

  test("a request without the verified agent prompt stays untouched", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    const sent = freeze(draft(undefined, roster), turn(undefined), NOW + 1).draft;
    expect(texts(sent)).toEqual([SYSTEM_IDENTITY, "default prompt", "# Your Model"]);
  });

  test("an expired snapshot refreshes", () => {
    const freeze = freezing(
      () => {},
      () => {},
    );
    freeze(draft("old", roster), turn("old"), NOW).commit(NOW);
    expect(texts(freeze(draft("new", roster), turn("new"), NOW + 60_000).draft)[1]).toBe("new");
  });
});

const rules = (text: string) => block([{ label: "collab/opus.md", path: "", text }]) ?? "";
const artifact = 'This session is attached to the artifact "site".';

function ruled(text: string, options: { model?: string; joined?: boolean } = {}): Draft {
  const system = [
    { type: "text", text: SYSTEM_IDENTITY },
    { type: "text", text: "prompt" },
    { type: "text", text: "# Your Model" },
    ...(options.joined ? [{ type: "text", text: artifact }] : []),
    { type: "text", text },
    { type: "text", text: "Drive is off." },
  ];
  return {
    model: options.model ?? "claude-opus-5-5",
    system,
    tools: [],
    messages: [{ role: "user", content: "hello" }],
  };
}

function watched() {
  const lines: unknown[] = [];
  const shared: string[][] = [];
  const logger = Logger.layer([Logger.make(({ message }) => lines.push(message))]);
  const log = (effect: Effect.Effect<void>) => Effect.runSync(effect.pipe(Effect.provide(logger)));
  return { lines, shared, freeze: freezing(log, (_turn, files) => shared.push(files)) };
}

const prefix = (sent: Draft) => {
  const body = transformBody(JSON.stringify(sent));
  if (typeof body !== "string") throw new Error("transformBody returned a non-string body");
  return JSON.stringify(JSON.parse(body).messages[0].content);
};

const leaks = (sent: Draft) => sent.system.some((entry) => entry.text === slot) || prefix(sent).includes(slot);

describe("collab model rules", () => {
  test("a deleted file fills its slot so the moved prefix stays byte-identical", () => {
    const { freeze } = watched();
    const first = freeze(ruled(rules("old")), turn("prompt"), NOW);
    first.commit(NOW);
    const sent = freeze(ruled(slot), turn("prompt"), NOW + 1).draft;
    expect(texts(sent)).toEqual(texts(first.draft));
    expect(prefix(sent)).toBe(prefix(first.draft));
  });

  test("a block that joins while warm stays ahead of a deleted file", () => {
    const { freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const second = freeze(ruled(rules("old"), { joined: true }), turn("prompt"), NOW + 1);
    second.commit(NOW + 1);
    const third = freeze(ruled(slot, { joined: true }), turn("prompt"), NOW + 2).draft;
    expect(texts(third).slice(3, 5)).toEqual([artifact, rules("old")]);
    expect(prefix(third)).toBe(prefix(second.draft));
  });

  test("a block that joins while the file is gone keeps its order when the file returns", () => {
    const { freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const second = freeze(ruled(slot), turn("prompt"), NOW + 1);
    second.commit(NOW + 1);
    const third = freeze(ruled(slot, { joined: true }), turn("prompt"), NOW + 2);
    third.commit(NOW + 2);
    const fourth = freeze(ruled(rules("old"), { joined: true }), turn("prompt"), NOW + 3).draft;
    expect(texts(third.draft).slice(3, 5)).toEqual([artifact, rules("old")]);
    expect(prefix(fourth)).toBe(prefix(third.draft));
    expect([second.draft, third.draft, fourth].some(leaks)).toBe(false);
  });

  test("a file added while warm stays out until the next cold point", () => {
    const { freeze } = watched();
    const first = freeze(ruled(slot), turn("prompt"), NOW);
    first.commit(NOW);
    const sent = freeze(ruled(rules("added")), turn("prompt"), NOW + 1).draft;
    expect(texts(sent)).toEqual(texts(first.draft));
    expect(prefix(sent)).toBe(prefix(first.draft));
  });

  test("the slot never reaches Anthropic", () => {
    const { freeze } = watched();
    const cold = freeze(ruled(slot), turn("prompt"), NOW);
    expect(leaks(cold.draft)).toBe(false);
    cold.commit(NOW);
    expect(leaks(freeze(ruled(slot), turn("prompt"), NOW + 1).draft)).toBe(false);
    expect(leaks(freeze(ruled(slot), turn("prompt", "title"), NOW + 2).draft)).toBe(false);
    expect(leaks(freeze(ruled(slot), turn("prompt", "compaction"), NOW + 3).draft)).toBe(false);
  });

  test("a cold point captures fresh rules and reports the change", () => {
    const { lines, freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const expired = freeze(ruled(rules("new")), turn("prompt"), NOW + 60_000);
    expect(texts(expired.draft)[3]).toBe(rules("new"));
    expired.commit(NOW + 60_000);
    expect(JSON.stringify(lines)).toContain('"parts":"rules"');
    expect(texts(freeze(ruled(rules("newer")), turn("prompt"), NOW + 60_001).draft)[3]).toBe(rules("new"));
  });

  test("compaction requests keep their own rules while warm", () => {
    const { freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const compaction = freeze(draft("prompt", undefined), turn("prompt", "compaction"), NOW + 1).draft;
    expect(texts(compaction).some((text) => text === rules("old"))).toBe(false);
  });

  test("a model switch is cold and drops the old model's block", () => {
    const { freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const switched = freeze(ruled(slot, { model: "gemini-4-neon" }), turn("prompt"), NOW + 1);
    expect(texts(switched.draft)).toEqual([SYSTEM_IDENTITY, "prompt", "# Your Model", "Drive is off."]);
  });
});

describe("sent model files", () => {
  test("a warm request freezes only the model, never the assignment, term or scope", () => {
    const { shared, freeze } = watched();
    mkdirSync("/tmp/opencode", { recursive: true });
    const root = mkdtempSync("/tmp/opencode/freeze-roles-test.");
    try {
      mkdirSync(path.join(root, "roles"), { recursive: true });
      writeFileSync(path.join(root, "roles/owner.md"), "# Owner\n");
      writeFileSync(path.join(root, "roles/contributor.md"), "# Contributor\n");
      writeFileSync(path.join(root, "roles/maintainer.md"), "# Maintainer\n");
      const stage = (role: Role, scope: string, at: number) => {
        const request = ruled(at === NOW ? rules("original") : slot);
        const entry = roleEntry(propose("ses_a", role, scope), root);
        if (!entry) throw new Error(`Missing ${role} role file`);
        request.system.push({ type: "text", text: entry.text });
        const result = freeze(request, turn("prompt"), at);
        expect(texts(result.draft)).toContain(rules("original"));
        expect(prefix(result.draft)).toContain(scope);
        expect(prefix(result.draft)).toContain(entry.label);
        result.commit(at);
        expect(shared.at(-1)).toEqual(["collab/opus.md", entry.label]);
        return result.draft;
      };
      stage("owner", "Original domain", NOW);
      const task = stage("task", "First task", NOW + 1);
      expect(prefix(task)).not.toContain("Original domain");
      const ongoing = stage("ongoing", "First task", NOW + 2);
      expect(prefix(ongoing)).not.toContain("contributor.md");
      const updated = stage("ongoing", "Other work", NOW + 3);
      expect(prefix(updated)).not.toContain("First task");
      const cleared = freeze(ruled(slot), turn("prompt"), NOW + 4);
      expect(prefix(cleared.draft)).not.toContain("Collab role:");
      cleared.commit(NOW + 4);
      expect(shared.at(-1)).toEqual(["collab/opus.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("only the winning attempt reports its role file, including a cold failover without model rules", () => {
    const { shared, freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    const request = ruled(slot);
    const entry = roleEntry(propose("ses_a", "coordinator", "Delivery"));
    if (!entry) throw new Error("Missing coordinator role file");
    request.system.push({ type: "text", text: entry.text });
    const first = freeze(request, turn("prompt"), NOW + 1);
    expect(texts(first.draft)).toContain(rules("old"));
    const next = freeze(request, { ...turn("prompt"), account: "anthropic-cullyn" }, NOW + 2);
    expect(shared).toEqual([["collab/opus.md"]]);
    expect(texts(next.draft)).not.toContain(rules("old"));
    expect(prefix(next.draft)).toContain("# PM");
    next.commit(NOW + 2);
    expect(shared).toEqual([["collab/opus.md"], ["collab/roles/coordinator.md"]]);
  });

  test("only the attempt that commits reports its files, even when empty", () => {
    const { shared, freeze } = watched();
    freeze(ruled(rules("old")), turn("prompt"), NOW).commit(NOW);
    expect(shared).toEqual([["collab/opus.md"]]);
    freeze(ruled(slot), turn("prompt"), NOW + 1);
    const failover = freeze(ruled(slot), { ...turn("prompt"), account: "anthropic-cullyn" }, NOW + 2);
    failover.commit(NOW + 2);
    expect(shared).toEqual([["collab/opus.md"], []]);
  });

  test("non-primary and stale commits report nothing", () => {
    const { shared, freeze } = watched();
    const early = freeze(ruled(rules("old")), turn("prompt"), NOW);
    freeze(ruled(slot), turn("prompt"), NOW + 1).commit(NOW + 1);
    early.commit(NOW);
    freeze(ruled(slot), turn("prompt", "compaction"), NOW + 2).commit(NOW + 2);
    expect(shared).toEqual([[]]);
  });
});
