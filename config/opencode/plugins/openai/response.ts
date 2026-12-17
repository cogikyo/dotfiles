import { billing, labelFromDuration, meteredLabel, numeric, reached } from "../usage/openai.ts";
import { num, record, type Json, type UsageWindow } from "../usage/types.ts";
import { capacity, invalidate, observe, type Changes, type Signal, type State } from "./pool.ts";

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
    billing: billing({
      credits: {
        has_credits: flag(headers.get("x-codex-credits-has-credits")),
        unlimited: flag(headers.get("x-codex-credits-unlimited")),
        balance: headers.get("x-codex-credits-balance"),
      },
    }),
    blocked: headers.has("x-codex-rate-limit-reached-type"),
  };
}

function flag(value: string | null) {
  if (value === "true") return true;
  if (value === "false") return false;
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
    billing: billing(data),
    blocked: reached(data) || (limits && reached(limits)),
  };
}

function signal(state: State, line: string) {
  if (
    !line.startsWith("data:") ||
    !/"(?:codex\.rate_limits|response\.(?:failed|completed|incomplete)|error)"/u.test(line)
  )
    return;
  const data = record(JSON.parse(line.slice(5)));
  if (data?.type === "codex.rate_limits") return event(state, data);
  if (data?.type === "response.completed" || data?.type === "response.incomplete") return "accepted";
  if (data?.type !== "response.failed" && data?.type !== "error") return;
  if (quotaError(data)) return { windows: [], quota: true };
}

export function failed(error: unknown) {
  return new Response(new ReadableStream({ start: (controller) => controller.error(error) }));
}

type Flight = { signal: AbortSignal; finish: (changes: Changes) => void; accept: () => Promise<void> };

export async function watch(state: State, response: Response, flight: Flight) {
  const sample = fromHeaders(state, response.headers);
  const changes: Changes = [];
  observe(state, sample, changes);
  if (flight.signal.aborted) {
    flight.finish(changes);
    void response.body?.cancel().catch(() => undefined);
    return failed(flight.signal.reason);
  }
  if (!response.ok) {
    let limited = false;
    if (response.status === 429 || response.status === 402) {
      const data = record(
        await response
          .clone()
          .json()
          .catch(() => undefined),
      );
      limited = sample.blocked || capacity(state).trigger === "100%" || !!(data && quotaError(data));
      if (limited) observe(state, { windows: [], quota: true }, changes);
    }
    if (!limited) invalidate(state);
    flight.finish(changes);
    if (flight.signal.aborted) return failed(flight.signal.reason);
    if (limited) {
      await response.body?.cancel();
      return;
    }
    return response;
  }
  if (!response.body) {
    flight.finish(changes);
    await flight.accept();
    return response;
  }
  return stream(state, response, flight, changes);
}

async function stream(state: State, response: Response, flight: Flight, changes: Changes) {
  const reader = response.body!.getReader();
  let finished = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const idle = setTimeout(() => stop(new Error("OpenAI response idle")), 10 * 60_000);
  idle.unref();
  const abort = () => stop(flight.signal.reason);
  const stop = (reason: unknown) => {
    done();
    controller.error(reason);
    void reader.cancel().catch(() => undefined);
  };
  const done = () => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    flight.signal.removeEventListener("abort", abort);
    flight.finish(changes);
  };
  const decoder = new TextDecoder();
  let partial = "";
  const sse = response.headers.get("content-type")?.includes("text/event-stream");
  const scan = (chunk: Uint8Array) => {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
    partial = lines.pop() ?? "";
    let accepted = false;
    for (const line of lines) {
      try {
        const update = signal(state, line);
        if (!update) continue;
        if (update === "accepted") {
          accepted = true;
          continue;
        }
        observe(state, update, changes);
        if (finished) return;
        if (update.quota) return stop(new Error("OpenAI usage limit"));
      } catch {
        invalidate(state);
      }
    }
    return accepted;
  };
  const wrapped = new Response(
    new ReadableStream<Uint8Array>({
      start(output) {
        controller = output;
        flight.signal.addEventListener("abort", abort, { once: true });
      },
      async pull() {
        try {
          const result = await reader.read();
          if (finished) return;
          if (result.done) {
            done();
            controller.close();
            return;
          }
          if (result.value.byteLength) idle.refresh();
          if (sse && scan(result.value)) await flight.accept();
          if (!finished) controller.enqueue(result.value);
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
  if (!sse) await flight.accept();
  return wrapped;
}
