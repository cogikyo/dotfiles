---
name: explain
description: Use when Cullyn says he's lost or confused, asks to be filled in or caught up, asks what's going on or what this session is doing, wants a write-up or deep dive to read, or invokes /explain.
---

# Explain

> [!INFO] He should finish the page able to say what this session is doing, why, and what he'd pick.
>
> - He reads it slowly, away from chat, maybe tomorrow and maybe on his phone.
> - New work waits until he has read it, because he can't steer what he doesn't follow.

Depth is right here, so the terse defaults for chat don't apply to the page.
Everything on it still has to teach him something he needs.

## Stop

- Start no builds, plan changes, pushes, deploys or posts until he answers the card. Running lanes can finish.
- Work out what lost him from his words and the last thing he was looking at.
  - If that isn't clear, cover the whole session. Don't ask him to diagnose his own confusion.
- When he sent this from a question card, that question is still undecided. Put it on the page and ask it again below.

## Gather

- Rebuild the goal from his own messages, starting with the first, and note each one that changed direction.
  - Read them in the session history, since a summary or a checkpoint may already hold the misunderstanding.
- Check live state for anything the page will call done, running or broken.
- Stop once you can explain it. Put what you couldn't find out on the page as unknown.

## Hand it to Astra

Astra designs and writes the page, because it explains best in few words and a page can show what chat can't.
Launch one `build/general` lane on `openai/gpt-6.3-astra#xhigh` with `fallback: []`.
The page takes a while, so end that turn with the gist in two or three plain sentences and say the page is on its way.
Give the lane what only this session knows, and leave the design to it:

- His exact words about being lost, what he was looking at, and what he first asked for.
- What he should be able to say after reading, including anything he has to decide.
- The facts, each marked as measured, reported or guessed, with paths to the sources, screenshots, clips and data behind them.
- What has gone wrong or looks odd so far, including your own mistakes.

Set these rules for the page:

- **Visuals do the explaining:** diagrams, charts, images, and motion or steps he can play with where something changes over time.
  - Each one shows a real thing from this session. Leave out any drawing whose loss costs no idea.
  - Charts hold only measured numbers, with where they came from.
  - Playing with a part shows a consequence, and never hides a fact he'd miss by not touching it.
- **One idea and one example** carry the whole page, from the moment he lost the thread to what he decides.
- **Words are few and plain**, addressed to him, with every term explained where it first appears.
  - Don't let it fall back to a document of headings, paragraphs and bullets.
- **The first screen gives him the point**, and the rest rewards five to ten slow minutes.
- **One HTML file** up to 2 MiB under `/tmp/opencode/explain/`, for Lab's sandbox: inline scripts and styles, `data:` images, no network, no web fonts, no video files.
- **It works at 360 px and on a wide desktop**, dark like Lab, and still makes sense without scripts or motion.

The lane renders both sizes, looks at them, fixes what's off and returns the file without sending it.

## Send

1. Read the page yourself, at phone and desktop size, and check every claim against what you know.
   - Send wrong facts and unclear parts back to the lane.
2. Run `cogictl preview` with the file's absolute path and take the page link it prints.
   - Do this and the card from the top-level session, because Lab won't open a page a subagent sent.
3. Ask one `questions` card with `read` set to that link.
   - Say in one sentence what the page explains and about how many minutes it takes.
   - Leave `options` out when he only needs to understand. The card offers **Got it** and **Still lost**.
   - To ask an undecided question again, pass its options, its `reraises` ID, and `approval: true` if it had that.
4. End the turn with one line saying the page is ready. Don't repeat the page in chat.

Lab drops the page after a day.
If he says it won't open, or uses Explain on a card that already has a page, close that card if it's still open.
Then fix what has changed, send the page again and put the new link on a new card.

## After

- **Got it**, or saying so in chat, means he has read it. Close the card if it's still open, then carry on with approved work.
  - It approves nothing new.
- **Still lost** means the explanation failed, so change it instead of adding to it.
  - Send the same lane the part he's stuck on, to show again from a different concrete case and cut what got in the way.
- **A question back** gets a short answer in chat, unless it shows the page misled him.
  - Then close the card first, because its pause also stops the lane, fix the page and send it on a new card.
- **If writing it showed the work had drifted** from what he asked, open the page with that and what you'd do about it.
