import { randomUUID } from "node:crypto";

export type Turn = {
  text?: string;
  thinking?: string;
  tools?: { id?: string; name: string; input: Record<string, unknown> }[];
};
export type Captured = { at: number; kind: string; headers: Record<string, string>; body: any };

const closing: Turn = { text: "Done." };

function events(turn: Turn, model: string, size: number) {
  const id = randomUUID().replaceAll("-", "");
  const blocks = [
    ...(turn.thinking
      ? [{ block: { type: "thinking", thinking: "" }, delta: { type: "thinking_delta", thinking: turn.thinking } }]
      : []),
    ...(turn.text ? [{ block: { type: "text", text: "" }, delta: { type: "text_delta", text: turn.text } }] : []),
    ...(turn.tools ?? []).map(({ id: own, name, input }, index) => ({
      block: { type: "tool_use", id: own ?? `toolu_${id.slice(0, 22)}${index}`, name, input: {} },
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    })),
  ];
  const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: Math.ceil(size / 4) };
  return [
    {
      type: "message_start",
      message: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    },
    ...blocks.flatMap(({ block, delta }, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_delta", index, delta },
      ...(block.type === "thinking"
        ? [{ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "bW9jaw==" } }]
        : []),
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: turn.tools?.length ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { ...usage, output_tokens: 20 },
    },
    { type: "message_stop" },
  ];
}

export function reply(turn: Turn = closing, body: { model: string; stream?: boolean }, size: number) {
  const stream = events(turn, body.model, size);
  if (body.stream)
    return new Response(stream.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream", "request-id": `req_${randomUUID()}` },
    });
  const start: any = stream[0];
  const content = stream.flatMap((event: any, index) => {
    if (event.type !== "content_block_start") return [];
    const { delta } = stream[index + 1] as any;
    if (delta.type === "input_json_delta") return [{ ...event.content_block, input: JSON.parse(delta.partial_json) }];
    return [{ ...event.content_block, ...(delta.text ? { text: delta.text } : { thinking: delta.thinking }) }];
  });
  return Response.json({ ...start.message, content, stop_reason: turn.tools?.length ? "tool_use" : "end_turn" });
}
