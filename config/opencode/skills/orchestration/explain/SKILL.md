---
name: explain
description: Use only when Cullyn says he's lost or confused, asks for a write-up or deep dive, taps Explain on a card or uses /explain.
---

# Explain

> [!INFO] The page restates the thinking behind the work, so he can check that you both mean the same thing.
>
> - He should finish it able to say what he's after, how the ideas fit together, and where you might have him wrong.
> - New work waits until he has read it, because he can't steer what he doesn't follow.

A log of what the session did explains nothing, however well it's drawn.
Write about his ideas, and mention an event only when it changed one of them.

## Stop

- Make the page only when he says he's lost or confused, asks for a write-up or deep dive, taps Explain or uses `/explain`.
  - Answer questions about status, next steps or one detail in chat.
  - Take corrections and complaints about a page as feedback, not requests for another page.
- Start no new work until he answers the read card or starts the plan below. Running lanes can finish.
- Answer side questions in chat, such as why a step failed or what a card is for. They don't belong on the page.
- Using Explain on a card leaves the question undecided.
  - Before briefing the writer, check the facts each option depends on.
  - Have the page say what changed, what's still uncertain and which options no longer apply.

## Find the question

Write down the one question the page answers, as he would ask it.

- Take it from his words and what he was looking at. Don't ask him to diagnose his own confusion.
- If he only says he's lost, the question is what this work is really for and whether it still makes sense.

Before briefing the writer, search the dated folders in `~/.local/share/cogikyo/lab/write-ups/` on costello by subject.
Skip `work/` except for this project's own work sessions. Never copy page or reply text into public files, including dotfiles.
Match `words.md` and `card.json` to the question, then read his full `answer`, both `choices` and `text`.
Give the writer the relevant paths to read for what helped and what to explain differently. His latest correction wins.

## Get the words right first

Launch one `build/general` lane on `openai/gpt-6.3-astra#xhigh` with `fallback: []`.
The page takes a while, so end that turn with the gist in two or three plain sentences and say the page is on its way.

Give the lane the question, and where to find every message and card answer he wrote about this work.
It reads them all itself, because your summary would carry your misunderstanding along.
Add only the facts it can't find there, each marked as measured, reported or guessed.

The lane writes the words as plain Markdown, in a file under `/tmp/opencode/explain/`, before it draws anything:

- **Its title is his question.** Give the answer in the first sentence, even on a deep dive.
  - Say what you had mixed up.
  - If the work has drifted from what he asked, the answer is where it went off course and how you'd fix it.
- **Each section is one idea**, under a heading that names the idea.
- **It says his ideas better than he did**, joins the ones he left apart, and keeps what he means above how it's built.
- **It separates** what's settled, what's a current bet and what's still open.
- **Keep it short** unless he asks for a deep dive. Cut every sentence he can do without.
- **It leaves out** commit IDs, clock times, session names, test counts and tool names, unless the question is about them.

Check the words yourself against his messages, and send them back until they're right.
If they read like a report on the session, they've failed.

## Then draw it

Resume the lane to turn those words into the page. The design is its own to choose, within these rules:

- **The words stay as checked**, except where a drawing says something better and replaces it.
- **A drawing shows how ideas relate or how something behaves.** Leave out any whose loss costs no idea.
  - Charts hold only measured numbers, with where they came from.
  - Playing with a part shows a consequence, and never hides a fact he'd miss by not touching it.
- **Everything is big:** body text of at least 19 px on a phone and 21 px on a desktop, with drawings that fill the width.
- **One HTML file** up to 2 MiB under `/tmp/opencode/explain/`, for Lab's sandbox: inline scripts and styles, `data:` images, no network, no web fonts, no video files.
- **It works at 360 px and on a wide desktop**, dark like Lab, and still makes sense without scripts or motion.

The lane renders both sizes, looks at them, fixes what's off and returns the file without sending it.

## Send

1. Read the page yourself, at phone and desktop size, and check every claim against what you know.
   - Send wrong facts and unclear parts back to the lane.
2. Run `cogictl preview` with the file's absolute path and take the page link it prints.
   - Do this and the card from the top-level session, because Lab won't open a page a subagent sent.
3. If he only needs to decide whether to start a workflow, put your recommendation in the plan.
   - From top-level Collab, call `questions({ keep: { link, page, words } })` alone.
   - Use the same files and `work` rule as for `read` below. If the save fails, report it and stop.
   - On success, propose the plan with `workflow` alone, without a `read` card or a second link.
   - The plan waits for him to start it. It can't replace a separate approval.
4. Otherwise, ask one `questions` card with `read: { link, page, words }`.
   - `link` is the one you just got, and `page` and `words` are the absolute paths of the HTML you sent and its Markdown.
   - If the page changes after that, send it again and use the new link.
   - Add `work: true` inside `read` for a page about LeadPier or Trend from a session outside `~/LeadPier` and `~/trend`.
   - Write `header` as `Subject · point` (40 characters max). State the thesis or choice in a few words.
   - Start `text` with one short, self-contained question on its own line.
     Keep the scope, consequences and material risks visible in short lines below it.
   - Put background in `context` or on the page. Leave out reading time.
   - If there's a clear next step, offer only that step in `options`. Otherwise omit `options`.
     Name what the choice would do. Distinguish drafting a plan from running it.
5. End the turn with one line saying the page is ready. Don't repeat the page in chat.

The read card saves the page, its words and his answer for good, so don't copy them anywhere yourself.

**If he used Explain on a card**, ask the same question in `text` only if he still has that decision to make.
Otherwise, send the page for reading only. A different decision needs its own approval.

- For the same decision, set `reraises` to the original card's ID and keep its `approval` setting.
- Compare only the choices that still apply and offer just the one you recommend.
- For a different pick or multiple picks, follow up after his reply on a card without `read`.
  - Keep the original `approval` and `multiple` settings and offer only choices that still apply.

If he says it won't open, or uses Explain on a card that already has a page, close that card if it's still open.
Then fix what has changed, send the page again and put the new link on a new card.

## After

- **A reply** on the card or in chat approves nothing new unless he tapped an approval.
  - Unless he's still lost, close the read card if it's still open and answer what he said.
  - Then propose the next workflow or carry on with approved work.
- **If he declines a page**, close its read card if it's still open and carry on in chat.
- **If he says he's still lost**, the explanation failed, so change it instead of adding to it.
  - First close the page's open read card or withdraw the plan offered with it if it's still waiting.
  - Send the same lane the part he's stuck on, to show again from a different concrete case and cut what got in the way.
- **A question back** gets a short answer in chat. If the page was wrong, say so in that answer.
