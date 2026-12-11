import { describe, expect, test } from "bun:test";
import { RGBA, type Renderable } from "@opentui/core";
import { runs, walk, type Item, type Lane, type Letter } from "./lane.ts";

const tone = RGBA.fromHex("#7aa2f7");
const pink = RGBA.fromHex("#f7768e");

let seq = 0;
function node(label = `n${++seq}`): Renderable {
  return { id: label } as unknown as Renderable;
}

function laneNotice() {
  const row = node("notice");
  const lane = { tone, role: "build", actor: "build/general", state: "finished", title: "", summary: "" } as Lane;
  return { item: { kind: "notice", row, lane } satisfies Item, row, lane };
}

function deliveredMail() {
  const row = node("mail");
  const lane = { tone: pink, full: "Mail from PM: ping" } as Letter;
  return { item: { kind: "mail", row, lane } satisfies Item, row, lane };
}

function block(opts: { hr?: boolean; tail?: boolean; mail?: boolean } = {}) {
  return { node: node("block"), hr: opts.hr ?? false, tail: opts.tail ?? false, mail: opts.mail ?? false };
}

describe("byline/lane unboxed streaming replies", () => {
  test("plain unboxed streaming reply after lane notice gets no speculative tint and no snap-back", () => {
    const { item: notice, row: noticeRow, lane } = laneNotice();
    const replyRow = node("reply");
    const p1 = block();
    const p2 = block();

    const streaming = walk([
      notice,
      { kind: "markdown", row: replyRow, blocks: [p1, p2], streaming: true, done: false, stub: false },
    ]);
    expect(streaming.units.map((unit) => ({ node: unit.node, lane: unit.lane }))).toEqual([
      { node: noticeRow, lane },
      { node: p1.node, lane: undefined },
      { node: p2.node, lane: undefined },
    ]);
    expect(runs(streaming.units)).toEqual([{ lane, top: noticeRow, bottom: noticeRow }]);
    expect(streaming.closed.has(lane)).toBe(false);

    const finished = walk([
      notice,
      { kind: "markdown", row: replyRow, blocks: [p1, p2], streaming: false, done: true, stub: false },
    ]);
    expect(finished.units.map((unit) => ({ node: unit.node, lane: unit.lane }))).toEqual([
      { node: noticeRow, lane },
      { node: p1.node, lane: undefined },
      { node: p2.node, lane: undefined },
    ]);
    expect(runs(finished.units)).toEqual([{ lane, top: noticeRow, bottom: noticeRow }]);
    expect(finished.closed.has(lane)).toBe(true);
  });

  test("plain unboxed streaming reply after delivered mail gets no speculative tint and no snap-back", () => {
    const { item: mail, row: mailRow, lane } = deliveredMail();
    const toolRow = node("tool");
    const replyRow = node("reply");
    const p1 = block();

    const streaming = walk([
      mail,
      { kind: "content", row: toolRow },
      { kind: "markdown", row: replyRow, blocks: [p1], streaming: true, done: false, stub: false },
    ]);
    expect(streaming.units.map((unit) => ({ node: unit.node, lane: unit.lane }))).toEqual([
      { node: mailRow, lane },
      { node: toolRow, lane: undefined },
      { node: p1.node, lane: undefined },
    ]);
    expect(runs(streaming.units)).toEqual([{ lane, top: mailRow, bottom: mailRow }]);
    expect(streaming.closed.has(lane)).toBe(false);

    const finished = walk([
      mail,
      { kind: "content", row: toolRow },
      { kind: "markdown", row: replyRow, blocks: [p1], streaming: false, done: true, stub: false },
    ]);
    expect(finished.units.map((unit) => ({ node: unit.node, lane: unit.lane }))).toEqual([
      { node: mailRow, lane },
      { node: toolRow, lane: undefined },
      { node: p1.node, lane: undefined },
    ]);
    expect(runs(finished.units)).toEqual([{ lane, top: mailRow, bottom: mailRow }]);
    expect(finished.closed.has(lane)).toBe(true);
  });
});

describe("byline/lane legacy boxed replies", () => {
  test("legacy --- boxed reply boxes cleanly while streaming and after completion", () => {
    const { item: notice, row: noticeRow, lane } = laneNotice();
    const replyRow = node("reply");
    const openRule = block({ hr: true });
    const body = block();
    const closeRule = block({ hr: true });
    const after = block();

    const streaming = walk([
      notice,
      { kind: "markdown", row: replyRow, blocks: [openRule, body], streaming: true, done: false, stub: false },
    ]);
    expect(
      streaming.units.map((unit) => ({ node: unit.node, rule: unit.rule, flush: unit.flush, lane: unit.lane })),
    ).toEqual([
      { node: noticeRow, rule: false, flush: undefined, lane },
      { node: openRule.node, rule: true, flush: undefined, lane },
      { node: body.node, rule: false, flush: true, lane },
    ]);
    expect(runs(streaming.units)).toEqual([{ lane, top: noticeRow, bottom: body.node }]);
    expect(streaming.closed.has(lane)).toBe(false);

    const finished = walk([
      notice,
      {
        kind: "markdown",
        row: replyRow,
        blocks: [openRule, body, closeRule, after],
        streaming: false,
        done: true,
        stub: false,
      },
    ]);
    expect(finished.units.map((unit) => ({ node: unit.node, rule: unit.rule, lane: unit.lane }))).toEqual([
      { node: noticeRow, rule: false, lane },
      { node: openRule.node, rule: true, lane },
      { node: body.node, rule: false, lane },
      { node: closeRule.node, rule: true, lane },
      { node: after.node, rule: false, lane: undefined },
    ]);
    expect(runs(finished.units)).toEqual([{ lane, top: noticeRow, bottom: body.node }]);
    expect(finished.closed.has(lane)).toBe(true);
  });

  test("legacy --- boxed reply handles setext tail close and mail lead routing", () => {
    const { item: notice, lane: noticeLane } = laneNotice();
    const { item: mail, row: mailRow, lane: mailLane } = deliveredMail();
    const replyRow = node("reply");
    const openMail = block({ hr: true, mail: true });
    const tailBody = block({ tail: true });

    const finished = walk([
      notice,
      mail,
      { kind: "markdown", row: replyRow, blocks: [openMail, tailBody], streaming: false, done: true, stub: false },
    ]);
    expect(finished.units.find((unit) => unit.node === tailBody.node)).toMatchObject({
      lane: mailLane,
      cut: true,
      flush: true,
    });
    expect(runs(finished.units)).toContainEqual({ lane: mailLane, top: mailRow, bottom: tailBody.node });
    expect(finished.closed.has(mailLane)).toBe(true);
    expect(finished.closed.has(noticeLane)).toBe(false);
  });
});
