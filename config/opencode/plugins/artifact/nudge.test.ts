import { describe, expect, test } from "bun:test";
import { ISSUE } from "./harness.ts";
import { opening } from "./targets.ts";

const pull = "https://git.linecode.dev/LeadPier/statistics/pulls/88";
const github = "https://github.com/org/management/pull/88";

describe("opening", () => {
  test.each([
    ISSUE,
    `See ${ISSUE}.`,
    `Read ${ISSUE} and report back`,
    "LeadPier #88",
    "Compare LeadPier #88 with the current build",
    "https://dash.cogikyo.com: details",
    "/repo/a.ts: change this file",
    "LeadPier #88: check #89",
    `LeadPier #88: compare ${pull}`,
    `LeadPier #88: compare ${github}`,
    "LeadPier #88: work on https://dash.cogikyo.com",
    `Other/management#88: see ${ISSUE}`,
  ])("stays quiet for weak or conflicting evidence: %s", (text) => {
    expect(opening(text, "Status")).toBeUndefined();
  });

  test("a conflicting title disqualifies even a ticket heading", () => {
    expect(opening("LeadPier #88: fix status", "LeadPier #87")).toBeUndefined();
    expect(opening("LeadPier #88: fix status", pull)).toBeUndefined();
  });
});
