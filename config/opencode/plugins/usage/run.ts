const limit = 25; // limit + grace stays under cache.ts's 10 min stale-lock age
const grace = 3;

export type Ran = { output: string; errors: string; code: number; timedOut: boolean };

/** Bounds the read with `timeout` inside its own session, because Bun's `timeout` kills only `setsid` and the session's children keep the pipes open. */
export async function run(command: string[], env?: Record<string, string | undefined>): Promise<Ran> {
  const proc = Bun.spawn(["setsid", "--wait", "timeout", "-k", `${grace}`, `${limit}`, ...command], {
    ...(env && { env }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: (limit + grace + 5) * 1000,
  });
  const [output, errors, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { output, errors, code, timedOut: proc.signalCode !== null || code === 124 || code === 137 };
}
