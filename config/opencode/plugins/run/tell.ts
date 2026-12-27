import type { Text } from "../question/notice.ts";
import type { Result } from "./runner.ts";
import { clean, tail } from "./text.ts";

type Run = { readonly id: string; readonly terminal?: { readonly command: string } };

function lost({ exit, stop_by, detail }: Result, command: string) {
  if (exit >= 0)
    return `${command || "the command"} exited with code ${exit}, but work it started may still be running`;
  const warning = stop_by && detail ? detail : "it could still be running";
  return `${command || "it"} may have run; ${warning}`;
}

function outcome(result: Result, commands: readonly string[]) {
  const { reason, index, exit, stop_by, denied, detail } = result;
  const command =
    commands.length > 1 && index ? `command ${index} of ${commands.length} (\`${commands[index - 1]}\`)` : "";
  const where = command ? ` ${exit === 0 ? "after" : "at"} ${command}` : "";
  const stop =
    stop_by === "Cullyn"
      ? "Cullyn asked to stop the run. "
      : stop_by === "systemd"
        ? "The runner received a shutdown signal. "
        : "";
  switch (reason) {
    case "exited":
      return exit === 0 ? "It finished: exit 0." : `It failed${where}: exit ${exit}. Nothing after it ran.`;
    case "stopped": {
      const position = index > 0 && exit === -1 ? ` before ${command || "the command"} started` : where;
      return `${stop}It stopped${position}. Don't run it again unless he asks.`;
    }
    case "refused":
      if (denied)
        return "Cullyn refused root, so nothing ran. Don't ask again, and don't look for another way to do it.";
      return index
        ? `It stopped${where || " at the command"}, which never started. Nothing after it ran. That's not Cullyn's answer. Why: ${detail}`
        : `It couldn't start, so nothing ran. That's not Cullyn's answer. Why: ${detail}`;
    case "lost":
      return `${stop}Lost: ${lost(result, command)}. It was not started again. Check what it changed before you ask again.`;
  }
}

export function ended({ id, terminal }: Run, result: Result): Text {
  const commands = terminal?.command.split("\n") ?? [];
  if (result.reason === "exited") {
    if (result.exit < 0) result = { ...result, reason: "lost", index: result.index || 1 };
    else if (result.exit === 0 && result.index < commands.length)
      result = { ...result, reason: "lost", index: result.index + 1, exit: -1 };
  }
  const output = tail(clean(result.tail), result.cut);
  const status = outcome(result, commands);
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
