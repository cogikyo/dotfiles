import { describe, expect, test } from "bun:test";
import { propose } from "../sessions/roles.ts";
import { ISSUE, SILENT } from "./harness.ts";
import { exempt, phrase } from "./nudge.ts";
import { opening, ticket } from "./targets.ts";

const pull = "https://git.linecode.dev/LeadPier/statistics/pulls/88";
const github = "https://github.com/org/management/pull/88";

describe("ticket identity", () => {
  test.each([
    ISSUE,
    `${ISSUE}#issuecomment-4`,
    `${ISSUE}/?x=1`,
    "LeadPier #88",
    "LeadPier/management#88",
    "management#88",
  ])("identifies %s as the LeadPier management ticket", (value) => {
    expect(ticket(value)).toEqual({ key: "leadpier#88", name: "LeadPier #88", label: "LeadPier #88" });
  });

  test.each([pull, github, ISSUE.replace("issues", "pulls"), ISSUE.replace("git.linecode.dev", "github.com")])(
    "scopes %s by forge, owner, repo and kind",
    (value) => {
      const target = ticket(`${value}#comment`);
      expect(target?.key).toBe(value.slice(8).toLowerCase());
      expect(target?.label).toBe(value);
      expect(target?.name).toBeUndefined();
    },
  );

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
  test("a dedicated heading or matching session title supports one target", () => {
    expect(opening(`LeadPier #88: fix the status shown in ${ISSUE}.`, "Partner Status")).toEqual(ticket(ISSUE));
    expect(opening(`Fix ${ISSUE}.`, "[FIX] LeadPier #88 Status")).toEqual(ticket(ISSUE));
    expect(opening(`${github}: review the changes`, "")).toEqual(ticket(github));
    expect(opening(`${pull}: implement the review`, "")).toEqual(ticket(pull));
  });

  test.each([
    ["LeadPier #74: fix payment settings", "#74 Payment Settings"],
    ["Fix LeadPier #74", "[FIX] #74 Payment Settings"],
    ["LeadPier #74: finish #74", "Payment Settings"],
    ["Check #74 against LeadPier/management#74", "#74 Payment Settings"],
    [`Fix #74 using ${ISSUE.replace("88", "74")}`, "[FIX,ISSUES] #74 Payment Settings"],
    ["Fix management#74 (#74)", "LeadPier #74"],
  ])("resolves repeated numbers in %s with title %s", (text, title) => {
    expect(opening(text, title)).toEqual(ticket("LeadPier #74"));
  });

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
    "hello",
    ISSUE,
    `See ${ISSUE}.`,
    `Read ${ISSUE} and report back`,
    "LeadPier #88",
    "Compare LeadPier #88 with the current build",
    "https://dash.cogikyo.com: details",
    "http://localhost:3000: demo",
    "~/apps/dash: check this directory",
    "/repo/a.ts: change this file",
    "LeadPier #88: check #89",
    "LeadPier #88: check management#89",
    "LeadPier #88: compare LeadPier #89 and LeadPier #87",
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

  test("the reminder is conditional, silent and limited to its own destination", () => {
    const target = ticket(ISSUE);
    if (!target) throw new Error("missing ticket");
    const note = phrase(target);
    expect(note).toContain("`LeadPier #88`");
    expect(note).toContain("only when this session itself owns one lasting");
    expect(note).toContain("without asking");
    expect(note).toContain("34 display cells");
    expect(note).toContain(SILENT);
    expect(note).not.toContain("moved");
  });
});

describe("eligible sessions", () => {
  const session = { id: "ses_root", time: {} };
  test("children, archived, closed, tagged and refusing sessions are exempt", () => {
    expect(exempt(session)).toBe(false);
    expect(exempt({ ...session, parentID: "ses_p" })).toBe(true);
    expect(exempt({ ...session, time: { archived: 1 } })).toBe(true);
    expect(exempt({ ...session, metadata: { closed: {} } })).toBe(true);
    for (const title of ["[CLOSED] x", "[RESEARCH] x", "[ARCHIVED] x", "[REFUSALS] x"])
      expect(exempt({ ...session, title })).toBe(true);
    expect(exempt({ ...session, title: "[FIX] x" })).toBe(false);
  });

  test("only valid coordinator roles count, with an uppercase fallback for legacy PMs", () => {
    const role = propose(session.id, "coordinator", "Migration");
    const assigned = (sessionRole: unknown) => exempt({ ...session, metadata: { sessionRole } });
    expect(assigned(role)).toBe(true);
    expect(assigned({ ...role, root: "ses_other" })).toBe(false);
    expect(assigned({ ...role, scope: "" })).toBe(false);
    expect(assigned({ ...role, extra: 1 })).toBe(false);
    for (const kind of ["owner", "task", "ongoing"] as const)
      expect(assigned(propose(session.id, kind, "Dash"))).toBe(false);
    for (const title of ["LEADPIER PM", "[FIX] RELEASE PM", "LEADPIER ISSUES", "[ISSUES] LEADPIER ISSUES"])
      expect(exempt({ ...session, title })).toBe(true);
    for (const title of ["LEADPIER", "DASH", "Update PM", "PM Report", "BUILD RPM"])
      expect(exempt({ ...session, title })).toBe(false);
  });
});
