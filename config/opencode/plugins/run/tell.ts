import type { Text } from "../question/notice.ts";
import type { Result } from "./runner.ts";
import { clean, tail } from "./text.ts";

type Run = { readonly id: string; readonly terminal?: { readonly command: string } };

function outcome({ reason, index, exit, denied, detail }: Result, commands: readonly string[]) {
  const where =
    commands.length > 1 && index ? ` at command ${index} of ${commands.length} (\`${commands[index - 1]}\`)` : "";
  switch (reason) {
    case "exited":
      return exit === 0 ? "It finished: exit 0." : `It failed${where}: exit ${exit}. Nothing after it ran.`;
    case "stopped":
      return `Cullyn stopped it${where}. Don't run it again unless he asks.`;
    case "refused":
      if (denied)
        return "Cullyn refused root, so nothing ran. Don't ask again, and don't look for another way to do it.";
      return index
        ? `It stopped${where || " at the command"}, which never started. Nothing after it ran. That's not Cullyn's answer. Why: ${detail}`
        : `It couldn't start, so nothing ran. That's not Cullyn's answer. Why: ${detail}`;
    case "lost":
      return "Lost: it may have run. It was not started again. Check what it changed before you ask again.";
  }
}

export function ended({ id, terminal }: Run, result: Result): Text {
  const output = tail(clean(result.tail), result.cut);
  const status = outcome(result, terminal?.command.split("\n") ?? []);
  return {
    text: [
      `Run ${id} ended. ${status}`,
      ...(result.typed
        ? ["Cullyn typed into it, so the output stops at his first key. Ask him if you need what came after."]
        : []),
      "",
      ...(output.text ? [output.cut ? "Output (end only):" : "Output:", output.text] : ["No output."]),
    ].join("\n"),
    description: `Run ${result.reason === "exited" ? `exit ${result.exit}` : result.reason === "refused" && !result.denied ? "failed to start" : result.reason}`,
  };
}

export const vanished = ({ id }: Run, started: boolean): Text => ({
  text: started
    ? `Run ${id} is lost: it may have run. It was not started again. Check what it changed before you ask again.`
    : `Run ${id} is gone and its card is closed. Nothing ran. Ask again if it's still needed.`,
  description: "Run lost",
});
