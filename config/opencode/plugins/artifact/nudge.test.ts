import { describe, expect, test } from "bun:test";
import { ISSUE } from "./harness.ts";
import { opening, ticket } from "./targets.ts";

const pull = "https://git.linecode.dev/LeadPier/statistics/pulls/88";
const github = "https://github.com/org/management/pull/88";

describe("ticket identity", () => {
  test.each([
    "web#88",
    "Other/management#88",
    "LeadPier/statistics#88",
    "#88",
    `${ISSUE}extra`,
    `${ISSUE}/files`,
    "https://localhost:3000",
    "/repo/code",
  ])("does not infer a ticket from %s", (value) => expect(ticket(value)).toBeUndefined());
});

describe("opening", () => {
  test.each([
    ["#88: fix status", "#88 Status"],
    ["Fix #88", "LeadPier #88"],
    ["#88: see LeadPier #88", "Status"],
    ["Fix LeadPier #88", "Status #88"],
    ["Fix LeadPier #88", "[FIX] #89 Status"],
    ["Fix #89 and LeadPier #88", "#88 Status"],
    ["Fix LeadPier #88", "web#88 Status"],
    ["Fix LeadPier #88 and Other/management#88", "#88 Status"],
    ["Fix LeadPier #88 and LeadPier/statistics #88", "#88 Status"],
    ["Fix LeadPier #88 and PR #88", "#88 Status"],
    [`Fix LeadPier #88 and ${pull}`, "#88 Status"],
    [`Fix ${github}`, "#88 Status"],
    [`${pull}: review #88`, "Status"],
    [`Fix ${ISSUE.replace("management", "statistics")}`, "#88 Status"],
    ["Fix LeadPier #88 and https://example.org/88", "#88 Status"],
  ])("does not infer scope from %s with title %s", (text, title) => {
    expect(opening(text, title)).toBeUndefined();
  });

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
