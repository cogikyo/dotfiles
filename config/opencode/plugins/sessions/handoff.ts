import type { SessionApi } from "@opencode/client/effect/api";
import type { Plugin } from "@opencode/plugin/effect";
import type { Form } from "@opencode/schema/form";
import { Session } from "@opencode/schema/session";
import { Effect, Fiber } from "effect";

type Location = { directory: string; workspaceID?: string | null };
type Desk = {
  create: SessionApi<unknown>["form"]["create"];
  waiting: (sessionID: string) => Promise<boolean>;
  requests: (sessionID: string) => Promise<{ forms: readonly Form.Info[]; permissions: number }>;
};

declare global {
  var parkDesks: Map<string, Desk> | undefined;
  var parkReady: EventTarget | undefined;
}

const desks = (globalThis.parkDesks ??= new Map());
const ready = (globalThis.parkReady ??= new EventTarget());
const key = (location: Location) => JSON.stringify([location.directory, location.workspaceID]);

export const loaded = (location: Location) => desks.has(key(location));

function forms(
  session: Plugin.Context["session"],
): session is Plugin.Context["session"] & Pick<SessionApi<unknown>, "form"> {
  return "form" in session;
}

export const handoff = (ctx: Plugin.Context) =>
  Effect.gen(function* () {
    if (!forms(ctx.session)) return;
    const id = key(ctx.location);
    const run = Effect.runPromiseWith(yield* Effect.context());
    const form = ctx.session.form;
    const desk: Desk = {
      create: form.create,
      waiting: async (sessionID) =>
        (await run(ctx.permission.list({ sessionID: Session.ID.make(sessionID) }))).length > 0,
      requests: async (sessionID) => {
        const session = Session.ID.make(sessionID);
        const { location } = await run(ctx.session.get({ sessionID: session }));
        if (key(location) !== id) throw new Error(`${sessionID} is no longer in this location`);
        const [listed, asked] = await Promise.all([
          run(form.list({ sessionID: session })),
          run(ctx.permission.list({ sessionID: session })),
        ]);
        return { forms: listed, permissions: asked.length };
      },
    };
    desks.set(id, desk);
    ready.dispatchEvent(new Event(id));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (desks.get(id) === desk) desks.delete(id);
      }),
    );
  });

export function opener(location: Location) {
  const fiber = Fiber.getCurrent();
  const desk = desks.get(key(location));
  if (!desk || !fiber) return;
  const run = Effect.runPromiseWith(fiber.context);
  return (info: Form.Info) => run(desk.create(info));
}

export function requests(location: Location, sessionID: string) {
  return desks.get(key(location))?.requests(sessionID);
}

export async function waiting(location: Location, sessionID: string) {
  const id = key(location);
  if (!desks.has(id))
    await new Promise<void>((resolve) => {
      const onReady = () => {
        clearTimeout(timeout);
        ready.removeEventListener(id, onReady);
        resolve();
      };
      const timeout = setTimeout(onReady, 5000);
      ready.addEventListener(id, onReady);
    });
  const desk = desks.get(id);
  if (!desk) throw new Error("session_park: could not check permissions in the target session");
  return desk.waiting(sessionID);
}
