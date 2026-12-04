export const states = ["closed", "archived", "research"] as const;
export const reopen = "open" as const;
export const flags = ["fix", "issues", "reviewme", "todo", "refusals"] as const;

export type State = (typeof states)[number];
export type StateChange = State | typeof reopen;
export type Flag = (typeof flags)[number];
export type Tag = { readonly state?: State; readonly flags: readonly Flag[] };

const pattern = /^\[([A-Z,]+)\] /u;

function read(title?: string) {
  const match = pattern.exec(title ?? "");
  if (!match) return undefined;
  const names = match[1].split(",");
  const state = states.find((name) => name.toUpperCase() === names[0]);
  const found = names.slice(state ? 1 : 0).map((name) => flags.find((flag) => flag.toUpperCase() === name));
  if (found.some((flag) => !flag)) return undefined;
  return {
    tag: { state, flags: found.filter((flag) => flag !== undefined) },
    plain: match.input.slice(match[0].length),
  };
}

export const tag = (title?: string): Tag | undefined => read(title)?.tag;

export function split(title: string) {
  const plain = read(title)?.plain ?? title;
  return { prefix: title.slice(0, title.length - plain.length), plain };
}

export type Change = { readonly state?: StateChange; readonly flags?: readonly Flag[]; readonly add?: readonly Flag[] };

function nextState(current: State | undefined, requested: StateChange | undefined): State | undefined {
  if (requested !== reopen) return requested ?? current;
  if (current && current !== "closed") {
    throw new Error(`session_tag: state "${reopen}" only reopens closed sessions; this session is ${current}`);
  }
  return undefined;
}

export function revise(current: Tag | undefined, change: Change): Tag {
  if (!change.state && !change.flags && !change.add) throw new Error("session_tag: pass state, flags, or add");
  const state = nextState(current?.state, change.state);
  // Only the TUI toggle can clear REFUSALS.
  const sticky = current?.flags.filter((name) => name === "refusals") ?? [];
  const base = change.flags ?? current?.flags.filter((name) => name !== "refusals") ?? [];
  const next: Tag = { state, flags: [...new Set([...base, ...(change.add ?? []), ...sticky])] };
  if (!next.state && next.flags.includes("todo")) {
    throw new Error(
      change.state === reopen
        ? "session_tag: cannot reopen while todo is set; pass flags without todo to clear it explicitly"
        : "session_tag: todo needs a state; open sessions keep no todo flag",
    );
  }
  return next;
}

export function same(a: Tag | undefined, b: Tag | undefined) {
  const flagged = (value?: Tag) => flags.filter((flag) => value?.flags.includes(flag)).join();
  return a?.state === b?.state && flagged(a) === flagged(b);
}

export function retag(title: string, next: Tag) {
  const plain = read(title)?.plain ?? title;
  const names = [...(next.state ? [next.state] : []), ...flags.filter((flag) => next.flags.includes(flag))];
  return names.length ? `[${names.join(",").toUpperCase()}] ${plain}` : plain;
}

export const title = (session: { readonly title?: string; readonly time: { readonly created: number } }) =>
  session.title ?? `New session - ${new Date(session.time.created).toISOString()}`;
