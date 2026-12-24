import { createServer } from "node:net";

export const socket = (ref: string) => `\0opencode-answer.${ref}`;

/** Sends one of his answers while this process stands ready to tell the ledger that it did. */
export async function vouched<Input extends object, Output>(
  input: Input,
  send: (input: Input & { readonly ref: string }) => Promise<Output>,
) {
  const claim = { ...input, ref: `tui.${process.pid}.${crypto.randomUUID()}` };
  const server = createServer((peer) => {
    peer.on("error", () => peer.destroy());
    peer.once("data", () => peer.end(`${JSON.stringify({ input: claim })}\n`));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket(claim.ref), resolve));
  try {
    return await send(claim);
  } finally {
    server.close();
  }
}
