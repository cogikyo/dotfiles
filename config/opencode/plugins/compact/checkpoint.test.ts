import { describe, expect, test } from "bun:test";
import { render } from "./checkpoint.ts";
import type { Entry } from "./history.ts";

const at = Date.UTC(2026, 11, 9, 12, 0, 0);

function user(seq: number, text: string): Entry {
  return { kind: "user", id: `msg_u${seq}`, seq, at: at + seq * 1000, text, files: 0 };
}

function workflowEnd(seq: number): Entry {
  return {
    kind: "assistant",
    id: `msg_end_${seq}`,
    seq,
    at: at + seq * 1000,
    finish: "stop",
    parts: [{ type: "tool", status: "completed", input: { end: true } }],
  };
}

function build(history: readonly Entry[]) {
  return render({
    sessionID: "ses_root",
    at: at + 999_000,
    workflow: "No workflow is stored.",
    lanes: "No open lanes.",
    mail: { received: [], sent: [], unreachable: [] },
    git: "Directory: `/tmp`",
    history,
    notes: { state: "missing", file: "/tmp/ses_root.md" },
  });
}

function section(output: string, heading: string) {
  const marker = `## ${heading}\n\n`;
  const start = output.indexOf(marker);
  if (start < 0) return "";
  const rest = output.slice(start + marker.length);
  const next = rest.search(/\n\n## |\n`{3,}$/u);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("checkpoint Older user words cap", () => {
  test("strictly caps Older user words body <= 6K chars including tags and omission line", () => {
    const history: Entry[] = [
      ...Array.from({ length: 10 }, (_, index) => user(index + 1, `old-${index + 1} ${"a".repeat(1500)}`)),
      workflowEnd(20),
      ...Array.from({ length: 8 }, (_, index) => user(21 + index, `new-${index + 1} ${"b".repeat(1500)}`)),
    ];
    const output = build(history);
    const recent = section(output, "User words");
    const older = section(output, "Older user words");

    expect(recent.length).toBeGreaterThan(12_000);
    expect(recent).not.toContain("[omitted:");
    expect(older.length).toBeLessThanOrEqual(6_000);
    expect(older).toContain("old-10");
    expect(older).not.toContain("old-1 ");
    expect(older).toContain("[omitted:");
    expect(older).toContain("older user messages before the boundary");
    expect(older).toContain("`msg_u1` through");
  });

  test("clips a 7K newest older message so the section stays strictly <= 6K chars when recent is empty", () => {
    const history: Entry[] = [
      user(1, `earliest ${"x".repeat(2000)}`),
      user(2, `latest-before-end ${"y".repeat(7000)}`),
      workflowEnd(10),
    ];
    const output = build(history);
    const recent = section(output, "User words");
    const older = section(output, "Older user words");

    expect(recent).toBe("No user messages since the boundary.");
    expect(older.length).toBeLessThanOrEqual(6_000);
    expect(older).toContain("latest-before-end");
    expect(older).toContain("[clipped:");
    expect(older).not.toContain("earliest");
    expect(older).toContain("[omitted: 1 older user messages before the boundary, `msg_u1` through `msg_u1`");
  });

  test("clips a lone 7K older message to <= 6K chars without omission footer", () => {
    const history: Entry[] = [user(1, `solo-old ${"z".repeat(7000)}`), workflowEnd(10)];
    const older = section(build(history), "Older user words");

    expect(older.length).toBeLessThanOrEqual(6_000);
    expect(older).toContain("solo-old");
    expect(older).toContain("[clipped:");
    expect(older).not.toContain("[omitted:");
  });
});
