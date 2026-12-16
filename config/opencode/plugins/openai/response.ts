import { labelFromDuration, meteredLabel, numeric, reached } from "../usage/openai.ts";
import { num, record, type Json, type UsageWindow } from "../usage/types.ts";
import { invalidate, observe, type Signal, type State } from "./pool.ts";

const quota = new Set<unknown>([
  "usage_limit_reached",
  "insufficient_quota",
  "usage_not_included",
  "credit_balance_exhausted",
  "spend_limit_reached",
  "organization_usage_limit_exceeded",
]);

function quotaError(data: Json) {
  const error = record(record(data.response)?.error ?? data.error) ?? data;
  return quota.has(error.type) || quota.has(error.code);
}

type Reading = { used: number; minutes?: number; reset?: number };

function window(feature: unknown, side: string, { used, minutes, reset }: Reading): UsageWindow {
  const label = labelFromDuration(minutes && minutes * 60) ?? side;
  const date = reset && new Date(reset * 1000);
  return {
    label: meteredLabel(label, feature),
    usedPercent: used,
    resetAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
  };
}

function fromHeaders(state: State, headers: Headers): Signal {
  const windows: UsageWindow[] = [];
  for (const [key, value] of headers) {
    const match = /^x-(.+)-(primary|secondary)-used-percent$/u.exec(key);
    if (!match) continue;
    const used = numeric(value);
    if (used === undefined || used < 0) {
      invalidate(state);
      continue;
    }
    const prefix = `x-${match[1]}-${match[2]}`;
    const minutes = numeric(headers.get(`${prefix}-window-minutes`));
    const reset = numeric(headers.get(`${prefix}-reset-at`));
    windows.push(window(match[1], match[2], { used, minutes, reset }));
  }
  return {
    windows,
    balance: numeric(headers.get("x-codex-credits-balance")),
    blocked: !!headers.get("x-codex-rate-limit-reached-type"),
  };
}

function event(state: State, data: Json): Signal {
  const limits = record(data.rate_limits);
  const feature = data.metered_limit_name ?? data.limit_name;
  const windows: UsageWindow[] = [];
  for (const side of ["primary", "secondary"]) {
    const value = record(limits?.[side]);
    if (!value) continue;
    const used = num(value.used_percent);
    if (used === undefined || used < 0) {
      invalidate(state);
      continue;
    }
    windows.push(window(feature, side, { used, minutes: num(value.window_minutes), reset: num(value.reset_at) }));
  }
  return {
    windows,
    balance: numeric(record(data.credits)?.balance),
    blocked: reached(data) || (limits && reached(limits)),
  };
}

function signal(state: State, line: string) {
  if (!line.startsWith("data:") || !/"(?:codex\.rate_limits|response\.failed|error)"/u.test(line)) return;
  const data = record(JSON.parse(line.slice(5)));
  if (data?.type === "codex.rate_limits") return event(state, data);
  if (data?.type !== "response.failed" && data?.type !== "error") return;
  if (quotaError(data)) return { windows: [], blocked: true };
}

export async function watch(state: State, response: Response, finish: (changes: ReturnType<typeof observe>) => void) {
  const sample = fromHeaders(state, response.headers);
  const changes = observe(state, sample);
  if (!response.ok) {
    invalidate(state);
    if (!sample.blocked && (response.status === 429 || response.status === 402)) {
      const data = record(
        await response
          .clone()
          .json()
          .catch(() => undefined),
      );
      if (data && quotaError(data)) observe(state, { windows: [], blocked: true });
    }
    finish(changes);
    return response;
  }
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    finish(changes);
  };
  if (!response.body) {
    done();
    return response;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let partial = "";
  const stream = response.headers.get("content-type")?.includes("text/event-stream");
  const scan = (chunk: Uint8Array) => {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const update = signal(state, line);
        if (!update) continue;
        changes.push(...observe(state, update));
      } catch {
        invalidate(state);
      }
    }
  };
  return new Response(
    new ReadableStream({
      async pull(controller) {
        try {
          const result = await reader.read();
          if (finished) return;
          if (result.done) {
            done();
            controller.close();
            return;
          }
          if (stream) scan(result.value);
          controller.enqueue(result.value);
        } catch (error) {
          if (finished) return;
          invalidate(state);
          done();
          controller.error(error);
        }
      },
      cancel(reason) {
        done();
        return reader.cancel(reason);
      },
    }),
    response,
  );
}
