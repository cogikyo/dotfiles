import type { Plugin } from "@opencode/plugin/tui";
import { digest, send, type Bound } from "./item.ts";
import { ordinary } from "./offer.ts";

type Input = Parameters<Plugin.Context["client"]["session"]["prompt"]>[0] & { prepare?: () => Promise<unknown> };
type Card = NonNullable<ReturnType<Plugin.Context["data"]["session"]["form"]["list"]>>[number];
type Session = {
  form: { list(sessionID: string): readonly Pick<Card, "id" | "metadata">[] | undefined };
  prompt?: (input: Input) => Promise<unknown>;
};

const plain = (input: Input) =>
  input.delivery === "steer" &&
  input.prepare &&
  !input.id &&
  !input.metadata &&
  !input.files?.length &&
  !input.agents?.length &&
  !input.skills?.length;

const key = Symbol.for("opencode.publish.composers");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<Session, () => void> };
const mounted = (shared[key] ??= new WeakMap());

export function composer(session: Session, offer: Bound, ready: () => boolean) {
  mounted.get(session)?.();
  const original = session.prompt;
  if (typeof original !== "function" || !ordinary(offer.items)) return;
  const post = { form: offer.form, digest: digest(offer) };
  let pending: { text: string; expires: number } | undefined;
  const eligible = () => {
    const list = session.form.list(offer.root);
    return (
      ready() && list?.some(({ id }) => id === offer.form) && !list.some((row) => row.metadata?.kind === "workflow")
    );
  };
  const submit = (input: Input) => {
    const picked = pending;
    pending = undefined;
    if (
      picked &&
      Date.now() < picked.expires &&
      input.text === picked.text &&
      input.sessionID === offer.root &&
      plain(input) &&
      eligible()
    )
      return original.call(session, { ...input, metadata: { post } });
    return original.call(session, input);
  };
  const dispose = () => {
    pending = undefined;
    if (session.prompt === submit) session.prompt = original;
    if (mounted.get(session) === dispose) mounted.delete(session);
  };
  session.prompt = submit;
  mounted.set(session, dispose);
  return {
    dispose,
    snapshot(text?: string) {
      pending = undefined;
      if (
        mounted.get(session) !== dispose ||
        !text?.trim() ||
        send(text) ||
        /^[!/]/u.test(text.trimStart()) ||
        !eligible()
      )
        return;
      pending = { text, expires: Date.now() + 10_000 };
    },
  };
}
