import { ownerEnv } from "./cli.ts";
import { check, mark, needs, plan, refusal, type Call, type Need } from "./calls.ts";
import type { Owner } from "./gate.ts";

export type CheckRequest =
  | { kind: "native"; call: Call; owner: Owner & { session: string } }
  | { kind: "bridged"; tool: string; input: Record<string, unknown>; owner: Owner & { session: string } };

export type NativeCheck =
  | { refuse: string }
  | { input: Record<string, unknown>; push?: string; overwrite?: Record<string, unknown>; needs: Need[] };

export type BridgedCheck = { refuse: string } | { input: Record<string, unknown> };

const deadline = 8_000;

if (import.meta.main) {
  if (process.argv[2] === "--check") {
    const request: CheckRequest = JSON.parse(await Bun.stdin.text());
    console.log(JSON.stringify(await inspect(request)));
  } else {
    const input = JSON.parse(await Bun.stdin.text());
    const owner: Partial<Owner> = JSON.parse(process.env[ownerEnv] || "{}");
    const timer = setTimeout(() => {
      console.log(JSON.stringify({ decision: "force_ask" }));
      process.exit(0);
    }, deadline);
    const decision = await decide(input.toolCall ?? {}, owner);
    clearTimeout(timer);
    console.log(JSON.stringify(decision));
  }
}

async function inspect(request: CheckRequest): Promise<NativeCheck | BridgedCheck> {
  if (request.kind === "bridged") {
    const checked = await check({ tool: request.tool, input: request.input }, request.owner);
    return "refuse" in checked ? checked : { input: checked.input };
  }
  const steps = plan(request.call, request.owner);
  if ("refuse" in steps) return steps;
  const checked = await check(steps, request.owner);
  if ("refuse" in checked) return checked;
  return {
    input: checked.input,
    push: checked.push,
    overwrite: checked.overwrite,
    needs: needs(steps.tool, checked.input, request.owner),
  };
}

async function decide(call: { id?: unknown; name?: unknown; args?: unknown }, owner: Partial<Owner>) {
  const reason = refusal(call.name);
  if (reason) return { decision: "deny", reason };
  const { session, agent, directory } = owner;
  if (!session || !directory)
    return { decision: "deny", reason: "this request has no OpenCode session to judge tool calls against" };
  const id = String(call.id);
  const lane = { session, agent, directory };
  const steps = plan({ toolCallId: id, name: String(call.name), rawInput: call.args }, lane);
  if ("refuse" in steps) return { decision: "deny", reason: steps.refuse };
  const checked = await check(steps, lane);
  if ("refuse" in checked) return { decision: "deny", reason: checked.refuse };
  if (!checked.overwrite) return { decision: "force_ask" };
  mark(id, checked.overwrite);
  return { decision: "force_ask", overwrite: checked.overwrite };
}
