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
    parts: [{ type: "tool", status: "completed", input: { end: true } }],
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
