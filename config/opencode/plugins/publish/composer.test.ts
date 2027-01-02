import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { composer } from "./composer.ts";
import { digest } from "./item.ts";

const offer = {
  root: "ses_review",
  form: "frm_first",
  items: [{ id: "i1", kind: "deploy", target: "production", body: "release", ask: false }],
} as const;

const echo = async (data: unknown) => data;

function desk() {
  const input = {
    sessionID: offer.root,
    text: "ship the whole set",
    delivery: "steer",
    prepare: async () => {},
  } as const;
  const rows = [{ id: offer.form as string, metadata: { kind: "publish" } }];
  const session = { prompt: echo, form: { list: () => rows } };
  let held = false;
  const mount = () => composer(session, offer, () => !held)!;
  return {
    input,
    session,
    rows,
    mount,
    hold: () => {
      held = true;
    },
  };
}

test("only the same normal submit carries the card across async preparation and reload", async () => {
  const { input, session, mount } = desk();
  const first = mount();
  first.snapshot(input.text);
  const submitting = session.prompt;
  const previous = Promise.resolve().then(() => submitting(input));
  const next = mount();
  first.dispose();
  next.snapshot(input.text);
  expect(await previous).toBe(input);
  await input.prepare();
  expect(await session.prompt(input)).toEqual({
    ...input,
    metadata: { post: { form: offer.form, digest: digest(offer) } },
  });
  expect(await session.prompt(input)).toBe(input);
  next.snapshot(input.text);
  next.dispose();
  expect(session.prompt).toBe(echo);
  expect(await session.prompt(input)).toBe(input);
});

test("a desk submit snapshot expires and cannot leak past another submit or cleared draft", async () => {
  const { input, session, mount } = desk();
  const chat = mount();
  const start = Date.now();
  setSystemTime(start);
  onTestFinished(() => setSystemTime());
  chat.snapshot(input.text);
  setSystemTime(start + 10_000);
  expect(await session.prompt(input)).toBe(input);
  chat.snapshot(input.text);
  await session.prompt({ ...input, text: "another message" });
  expect(await session.prompt(input)).toBe(input);
  chat.snapshot(input.text);
  chat.snapshot(undefined);
  expect(await session.prompt(input)).toBe(input);
  chat.dispose();
});

test("unticked items, other cards and non-plain sends leave desk prompts untouched", async () => {
  const { input, session, rows, mount, hold } = desk();
  const chat = mount();
  const attempts = [
    { text: "just send it" },
    { text: "/goal deploy" },
    { files: [{}] },
    { skills: [{}] },
    { delivery: "queue" },
    { metadata: { plan: "frm_other" } },
    { sessionID: "ses_other" },
    { prepare: undefined },
  ];
  await Promise.all(
    attempts.map(async (change) => {
      const attempt = { ...input, ...change };
      chat.snapshot(attempt.text);
      expect(await session.prompt(attempt)).toBe(attempt);
    }),
  );
  chat.snapshot(input.text);
  rows[0].id = "frm_second";
  expect(await session.prompt(input)).toBe(input);
  rows[0].id = offer.form;
  rows.push({ id: "frm_plan", metadata: { kind: "workflow" } });
  chat.snapshot(input.text);
  rows.pop();
  expect(await session.prompt(input)).toBe(input);
  chat.snapshot(input.text);
  hold();
  expect(await session.prompt(input)).toBe(input);
  chat.dispose();
});
