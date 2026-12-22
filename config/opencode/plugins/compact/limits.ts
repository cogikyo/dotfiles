import { isLocationNotFoundError } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin/tui";

type Limit = { input?: number; context: number };
type Session = NonNullable<ReturnType<Plugin.Context["data"]["session"]["get"]>>;
export type Ref = { readonly providerID: string; readonly id: string };

export const STANDBY = 200_000;
const reserve = 16_000;
const share = 0.15;
const buffers = new Map<string, Promise<number | string | undefined>>();

export type Level = { readonly tokens: number; readonly kind: "target" | "urge" };
export type Ladder = {
  readonly levels: readonly [
    { readonly tokens: number; readonly kind: "target" },
    { readonly tokens: number; readonly kind: "urge" },
  ];
  readonly floor: number;
  readonly target: number;
  readonly urge: number;
  readonly nativeClose: boolean;
};

function make(floor: number, target: number, urge: number, nativeClose: boolean): Ladder {
  return {
    levels: [
      { tokens: target, kind: "target" },
      { tokens: urge, kind: "urge" },
    ],
    floor,
    target,
    urge,
    nativeClose,
  };
}

const SMALL = make(120_000, 150_000, 165_000, true);
const ASTRA = make(250_000, 350_000, 360_000, true);
const FOUR_HUNDRED = make(300_000, 350_000, 375_000, true);
const GEMINI = make(400_000, 500_000, 600_000, false);
const DEFAULT = make(300_000, 350_000, 380_000, true);

const RANK: Record<Level["kind"], number> = { target: 1, urge: 2 };
const ASTRA_ID = /(?:^|[/.:-])astra(?:[/.:-]|$)/iu;

export function ladder(ref?: Ref, focus = false): Ladder {
  const own = family(ref);
  return focus ? { ...own, floor: Math.min(own.floor, STANDBY) } : own;
}

function family(ref?: Ref): Ladder {
  const providerID = ref?.providerID;
  if (providerID === "cursor" || providerID === "neumann") return SMALL;
  if (providerID === "openai" && ASTRA_ID.test(ref?.id ?? "")) return ASTRA;
  if (providerID === "openai" || providerID === "xai" || ref?.id.startsWith("grok-")) return FOUR_HUNDRED;
  if (providerID === "agy") return GEMINI;
  return DEFAULT;
}

export function due(total: number, highest?: Level["kind"], ref?: Ref): Level | undefined {
  const floor = highest ? RANK[highest] : 0;
  return ladder(ref).levels.findLast((level) => level.tokens <= total && RANK[level.kind] > floor);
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
  const selected = session.model ?? reply;
  if (!lane(session)) return ladder(selected).target;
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
