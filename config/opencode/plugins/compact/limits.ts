import { isLocationNotFoundError } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin/tui";

type Limit = { input?: number; context: number };
type Session = NonNullable<ReturnType<Plugin.Context["data"]["session"]["get"]>>;
type Ref = { providerID: string; id: string };

const reserve = 16_000;
const share = 0.15;
const buffers = new Map<string, Promise<number | string | undefined>>();

const levels = [
  { tokens: 250_000, kind: "spot" },
  { tokens: 300_000, kind: "plan" },
  { tokens: 350_000, kind: "warn" },
  { tokens: 400_000, kind: "urge" },
] as const;

export const floor = levels[0].tokens;
export const finish = levels[levels.length - 1].tokens;

export type Level = (typeof levels)[number];

export function due(total: number, sent?: { level?: number; id?: string }) {
  const last = sent && (sent.level ?? floor);
  const retry = levels.find((level) => level.tokens === last);
  if (sent?.id !== undefined && retry) return { level: retry, id: sent.id };
  const next = levels.findLast((level) => level.tokens <= total && level.tokens > (last ?? 0));
  return next && { level: next };
}

export function threshold(limit: Limit, buffer: number | string | undefined) {
  const window = limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context;
  const tokens = typeof buffer === "string" ? Math.round((window * Number.parseFloat(buffer)) / 100) : buffer;
  const room =
    tokens !== undefined && tokens < window
      ? tokens
      : Math.max(Math.floor(window * share), window >= 2 * reserve ? reserve : 0);
  const value = window > 0 ? window - room : Number.POSITIVE_INFINITY;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function lane(session: Session) {
  return session.parentID !== undefined;
}

export function scale(context: Plugin.Context, session: Session, buffer: number | string | undefined, reply?: Ref) {
  if (!lane(session)) return finish;
  const selected = session.model ?? reply;
  const model =
    selected &&
    context.data.location.model
      .list(session.location)
      ?.find((entry) => entry.providerID === selected.providerID && entry.id === selected.id);
  return model && threshold(model.limit, buffer);
}

export function configured(context: Plugin.Context, directory: string) {
  const cached = buffers.get(directory);
  if (cached) return cached;
  const pending = context.client.config.get({ location: { directory } }).then(
    (entries) =>
      entries.reduce<number | string | undefined>(
        (value, entry) => (entry.type === "document" ? (entry.info.compaction?.buffer ?? value) : value),
        undefined,
      ),
    (error: unknown) => {
      if (isLocationNotFoundError(error)) return undefined;
      buffers.delete(directory);
      context.ui.toast.show({
        message: `Read compaction config: ${error instanceof Error ? error.message : String(error)}`,
        variant: "error",
      });
      throw error;
    },
  );
  buffers.set(directory, pending);
  return pending;
}
