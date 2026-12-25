import { launches, options, type Spec } from "./shell.ts";

export const sudo: Spec = {
  short: "aCcDghpRrTtUu",
  long: [
    "auth-type",
    "close-from",
    "login-class",
    "chdir",
    "group",
    "host",
    "prompt",
    "chroot",
    "role",
    "command-timeout",
    "type",
    "other-user",
    "user",
  ],
};
const failures = ["sudo: a terminal is required", "sudo: a password is required"];
const route = "use the `run` tool, with `ssh -t` in the command for remote sudo";
export const blocked = `\`sudo\` without \`-n\` prompts for a password the shell cannot supply; ${route}.`;
const hint = `sudo needed a password the shell cannot supply; ${route}.`;

export function prompts(command: string) {
  return launches(command).some(
    ({ command: [name, ...args] }) =>
      name === "sudo" && !options(args, 0, sudo).found.some(({ flag }) => flag === "n" || flag === "non-interactive"),
  );
}

export function hinted(text: string) {
  return failures.some((failure) => text.includes(failure)) ? hint : undefined;
}
