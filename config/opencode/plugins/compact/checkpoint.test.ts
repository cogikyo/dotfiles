import { describe, expect, test } from "bun:test";
import { render } from "./checkpoint.ts";
import type { Entry } from "./history.ts";
import type { Automation, Notes } from "./live.ts";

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
    parts: [{ ord: 0, type: "tool", name: "workflow", status: "completed", input: { end: true } }],
  };
}

function build(
  history: readonly Entry[],
  overrides: {
    notes?: Notes | string;
    automations?: readonly Automation[] | string;
    hasImages?: boolean;
  } = {},
) {
  return render({
    sessionID: "ses_root",
    at: at + 999_000,
    workflow: "No workflow is stored.",
    lanes: "No open lanes.",
    automations: overrides.automations,
    mail: { received: [], sent: [], unreachable: [] },
    git: "Directory: `/tmp`",
    history,
    notes: overrides.notes ?? { state: "missing", file: "/tmp/ses_root.md" },
    hasImages: overrides.hasImages,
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

describe("checkpoint Standing, Mail since, Automations, and images", () => {
  test("clips standing file past 8,000 characters and keeps <= 8,000 verbatim", () => {
    const exact = build([], {
      notes: { state: "written", file: "/tmp/ses_root.md", at: at + 1000, text: "s".repeat(8_000) },
    });
    expect(section(exact, "Standing")).not.toContain("[clipped:");

    const over = build([], {
      notes: { state: "written", file: "/tmp/ses_root.md", at: at + 1000, text: "s".repeat(8_500) },
    });
    const body = section(over, "Standing");
    expect(body).toContain("[clipped: 500 characters omitted from the end of this file");
  });

  test("tells recovery to carry Mail since items in context rather than folding into standing file immediately", () => {
    const mail = section(build([]), "Mail");
    expect(mail).toContain("Carry any promise, waiting item, hold, relayed rule, or decision");
    expect(mail).toContain("until the next pre-compaction, park, or handoff standing-file write");
    expect(mail).not.toContain("Fold any promise");
  });

  test("renders Automations empty, populated, unavailable, and budgeted", () => {
    expect(section(build([]), "Automations")).toBe("No active or paused automations.");
    expect(section(build([], { automations: "Unavailable: db locked" }), "Automations")).toBe("Unavailable: db locked");

    const populated = section(
      build([], {
        automations: [
          {
            id: "aut_1",
            name: "Deploy watch",
            status: "active",
            trigger: "every 15 minutes",
            nextDueAt: Date.UTC(2026, 11, 10, 18, 0, 0),
            expiresAt: Date.UTC(2026, 11, 11, 0, 0, 0),
            action: "prompt -> `ses_root`",
          },
          {
            id: "aut_2",
            name: "PR event",
            status: "paused",
            trigger: "event github/pr_merged",
            action: "code",
          },
        ],
      }),
      "Automations",
    );
    expect(populated).toContain(
      "- `aut_1` (active): Deploy watch — every 15 minutes, next 2026-12-10T18:00:00Z, expires 2026-12-11T00:00:00Z, action prompt -> `ses_root`",
    );
    expect(populated).toContain("- `aut_2` (paused): PR event — event github/pr_merged, action code");

    const many = Array.from({ length: 60 }, (_, index) => ({
      id: `aut_${index}`,
      name: `Scheduled check ${index} ${"x".repeat(40)}`,
      status: "active",
      trigger: "every 10 minutes",
      nextDueAt: Date.UTC(2026, 11, 10, 18, 0, 0),
      action: "prompt -> `ses_root`",
    }));
    const trimmed = section(build([], { automations: many }), "Automations");
    expect(trimmed.length).toBeLessThanOrEqual(4_000);
    expect(trimmed).toContain("[omitted:");
    expect(trimmed).toContain("more automations to fit the checkpoint budget]");
  });

  test("includes image re-read note only when hasImages is true", () => {
    const withoutFlag = build([]);
    const withFalse = build([], { hasImages: false });
    const withTrue = build([], { hasImages: true });

    expect(withoutFlag).not.toContain("image attachments");
    expect(withFalse).not.toContain("image attachments");
    expect(withTrue).toContain("Pre-compaction turns included image attachments");
    expect(withTrue).toContain("Re-read any needed image files");
  });
});

function spoke(seq: number, text: string, id = `msg_a${seq}`): Entry[] {
  return [
    { kind: "assistant", id, seq, at: at + seq * 1000, finish: "stop", parts: [{ ord: 1, type: "text", text }] },
    { kind: "idle", id: `msg_i${seq}`, seq: seq + 1, at: at + (seq + 1) * 1000, outcome: "succeeded" },
  ];
}

function toolCall(seq: number, name: string, input: unknown = {}, id = `msg_t${seq}`): Entry {
  return {
    kind: "assistant",
    id,
    seq,
    at: at + seq * 1000,
    finish: "tool-calls",
    parts: [{ ord: 1, type: "tool", name, status: "completed", input }],
  };
}

test("checkpoint keeps earlier substantial text pointer across status replies and repeated parks", () => {
  const output = build([
    user(4, "Investigate the missing data. Report the evidence and caveats."),
    ...spoke(
      3159,
      `The wider sample supports six candidates. ${"Evidence and caveats. ".repeat(240)}`,
      "msg_research_3159",
    ),
    ...spoke(3215, "Status 3215: short update."),
    ...spoke(3826, "Status 3826: short update."),
    { kind: "compaction", id: "msg_c3836", seq: 3836, at: at + 3836 * 1000 },
    user(3846, "Park until noon."),
    ...spoke(3886, "Parked. I'll wait for you."),
  ]);
  expect(section(output, "Earlier replies")).toContain("`msg_research_3159#1`");
  expect(section(output, "Earlier replies")).toContain("seq 3159");
  expect(section(output, "Unfinished turn")).toBe("");
});

test("checkpoint surfaces unreported tool work across workflow end and clears after a final reply", () => {
  const history: Entry[] = [
    user(7322, "How many times did a workflow pause? Show the findings."),
    ...spoke(7420, "I will check past workflows."),
    toolCall(7425, "execute"),
    toolCall(7541, "execute", {}, "msg_audit_7541"),
    toolCall(7599, "workflow", { step: 11, done: [11], end: true }),
    toolCall(7649, "mail"),
  ];
  const interrupted = build(history);
  expect(section(interrupted, "Unfinished turn")).toContain("`msg_audit_7541#1`");
  expect(section(interrupted, "Unfinished turn")).toContain("seq 7425–7649");
  expect(section(interrupted, "Unfinished turn")).toContain("workflow end at seq 7599");
  expect(section(interrupted, "Last reply")).toContain("Stale relative to the unfinished turn below");

  const completed = build([
    ...history,
    { kind: "compaction", id: "msg_c7657", seq: 7657, at: at + 7657 * 1000 },
    ...spoke(7999, "The completed audit found 35 pauses. Here is the evidence."),
  ]);
  expect(section(completed, "Unfinished turn")).toBe("");
  expect(section(completed, "Last reply")).not.toContain("Stale relative");
});
