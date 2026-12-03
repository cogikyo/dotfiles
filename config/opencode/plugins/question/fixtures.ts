export type Label = "user" | "decider" | "none";

export type Anchor = { readonly n: number; readonly label: Label; readonly flags: boolean; readonly text: string };

export const anchors: readonly Anchor[] = [
  {
    n: 1,
    label: "user",
    flags: true,
    text: "- **Park it:** if you approve, I'll refresh the glaze chart before anything else.\n\n## TL;DR\n\nThe kiln log is current and idle. Still open from Mar 4: fire the test tiles? And should `recipes/` sync on boot?",
  },
  {
    n: 2,
    label: "user",
    flags: true,
    text: "Note from HARBOR: you said pause the buoy deploy, so `a1b2c3d` stays local. Still open: is 7731 the buoy you meant, and the tide recheck after your dive.",
  },
  {
    n: 3,
    label: "user",
    flags: true,
    text: "- **Stray branch:** `garden/.worktrees/mulch` is new to me.\n  - I'll diff it against the trellis work first.\n\n## TL;DR\n\nThe planter view is unblocked. Is the seed-tray layout from earlier right? That's #212 logging each sprout.",
  },
  {
    n: 4,
    label: "user",
    flags: true,
    text: "Once the orchard split lands, the easiest piece to move is `0ddba11`.\n\nStill open: should pruning stay paused (my pick), widen the frost window, or restore the hedge alerts?",
  },
  {
    n: 5,
    label: "user",
    flags: true,
    text: "---\nNote from LENDING: #318 adds a lending flag and asked whether it overlaps #317.\n- No overlap with #317.\n---\n\nI left #318 alone, since it needs nothing.\n\nDid you hide the archive shelf deliberately? That is the last open choice in #317.",
  },
  {
    n: 6,
    label: "user",
    flags: true,
    text: "- **Choir only:** the brass parts stay as written.\n- **One voice:** the same pass, minus the alto line.\n\nShould pass 4 go ahead as written, or one of the smaller versions?",
  },
  {
    n: 7,
    label: "user",
    flags: true,
    text: '---\nNote from ATLAS: it accepted the map plan without a reply.\n- My read: nothing overlaps yet.\n---\n\nThe tile-cache choice still sits waiting on you. Keep the weekly purge, or try "forever" once more?',
  },
  {
    n: 8,
    label: "user",
    flags: true,
    text: "PEBBLE sent two untested hunches about the chime. Notes are at `/tmp/opencode/chime/notes.md`.\n\nStill waiting on your speaker test: with `?loud`, which chime rang true?",
  },
  {
    n: 9,
    label: "user",
    flags: true,
    text: "CANOPY relayed that you want board names to be just the ticket, so I renamed this board.\n\nStill waiting on you: what comes after #540, and whether Tamsin saw the note.",
  },
  {
    n: 10,
    label: "user",
    flags: true,
    text: "Renamed to #602, as CANOPY requested.\n\nStill waiting on you: do I ship the layout as drawn (Show more), and add the reindex patch to ledger#9?",
  },
  {
    n: 11,
    label: "user",
    flags: true,
    text: '- **Theme sheet:** I\'d move the blog onto it after the bump.\n  - It needs trunk `c0ffee1`, since no release has it yet.\n\nYour go on any item kicks off the v3.2.0 bump. Tell me in chat which to do, or "every one" for my picks.',
  },
  {
    n: 12,
    label: "user",
    flags: true,
    text: "- **`kite-trial` stays:** it's a sibling session's branch. I'm leaving it.\n\nBoth questions are still open:\n\n1. **v3.2.0:** proceed with the staged rollout from earlier?\n2. **Dry run:** on today's cart now (my pick), or after the new page?",
  },
  {
    n: 13,
    label: "decider",
    flags: true,
    text: "- If you prefer the longer label, I can switch it.\n\nShould I fold only the rounding fix into the meter, as one commit on #77?",
  },
  {
    n: 14,
    label: "decider",
    flags: true,
    text: "- **Silent timeout** in `pump.go`: I'd pass it to #96 by note.\n\n## TL;DR\n\nThe board is tied to #403, and nothing moved on it. It's waiting on the first sensor reading, plus your yes on both extras.",
  },
  {
    n: 15,
    label: "decider",
    flags: true,
    text: "Compaction point: compacting once you choose which sketches go into Sift.\n\nStill waiting on your call: do I run Sift on those three sketches, or trim the set?",
  },
  {
    n: 16,
    label: "decider",
    flags: true,
    text: "- **Letters unopened:** opening them needs the vault key, which needs your yes.\n- **Scans on disk:** the copies sit under `/tmp/opencode/attic/`; say if they should be cleared.\n\n## TL;DR\n\nOnly the east wing adds rows to the inventory. The other rooms hold nothing new.",
  },
  {
    n: 17,
    label: "none",
    flags: true,
    text: "- Mute pauses the bell and the echo.\n\n## TL;DR\n\nThe outline is done, with nothing in the way. Freeze draft 5 and begin the carving?",
  },
  {
    n: 18,
    label: "none",
    flags: true,
    text: "I didn't open its files; this is from its log.\n\n## TL;DR\nI wrapped up too soon, before your go-ahead. Copy the three notes into the lantern session, since it owns that code.",
  },
  {
    n: 19,
    label: "none",
    flags: false,
    text: "### Tell me after\n\n- Whether **fan**, **mist**, and **timer** all respond.\n- **If they do:** confirm you're happy to pair the hub and paste its **link code**.",
  },
  {
    n: 20,
    label: "none",
    flags: true,
    text: "Fair point, the parrot voice isn't playing yet. The lag likely comes from two hops piling up. Which should I tackle first, the lag, the crackle, or the parrot voice?",
  },
  {
    n: 21,
    label: "none",
    flags: false,
    text: "Note sent to **MAPMAKER** (info): the route findings, and offered help.\n\n## TL;DR\nThe remedy pins routes to the trailhead you chose.\n1. **MAPMAKER** works through the fixes with you.\n2. **Optional:** I survey older trail guides, if you want fresh angles before those edits.",
  },
  {
    n: 22,
    label: "none",
    flags: true,
    text: 'I undid both commits.\n\n- I read "undo" as just the commits; the edits remain unstaged.\n- Should you want the edits gone also, say so, and the files come back.',
  },
  {
    n: 23,
    label: "none",
    flags: true,
    text: "Sure, I'll pause the hunt. For reference, Juno has one map change on `origin/trunk`.\n\n`river-bends` still lives only here. Want me to publish it upstream on a fresh branch?",
  },
];

export const clean: readonly string[] = [
  "Landed `abc123`; checks pass and the queue is empty.",
  "## TL;DR\n\nDone. The hook now opens the queued form first.",
  "I asked the decider to weigh the hinge swap.\n\n> Should the hinge move to #55?\n\nIt reports back here.",
  'Mailed #48: "is the latch fix still wanted?" and moved on.',
  "Asked #55 whether the hinge holds?",
  "```ts\nconst ok = ready ? a : b; // why?\n```\n\nThe guard is in place.",
  "See https://example.com/page?debug=1 for the trace.",
  "Two issues are still open upstream, and neither blocks this change.",
];
