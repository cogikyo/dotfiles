import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { finishEnv } from "./cli.ts";

type Input = { toolCall?: { id?: string }; result?: string; error?: string };

const input: Input = JSON.parse(await Bun.stdin.text());
const note = input.result && !input.error ? await finish(process.env[finishEnv], input.toolCall?.id) : "";
console.log(JSON.stringify(note ? { overwriteResult: `${input.result}\n\n${note}` } : {}));

async function finish(file: string | undefined, id: string | undefined) {
  if (!file || !id) return "";
  const socket = connect(file);
  socket.write(`${id}\n`);
  return text(socket);
}
