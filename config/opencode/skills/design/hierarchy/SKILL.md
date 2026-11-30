---
name: hierarchy
description: Use with design when building or reviewing visual hierarchy, typography, layout, spacing, grouping, cards, borders, or shadows.
---

# Hierarchy

This skill owns visual ordering and structure; use `copy`, `color`, or `motion` for those treatments.

## Order the view

Prominence tells the reader what to notice before they read.
_A clear order lets people find the task without inspecting every element._

- Give each screen **one focal point** based on the user's current task.
  - A title and a primary action should not compete at equal strength.
- **De-emphasize to emphasize** before making the focal point louder.
  - Reduce supporting elements' size, weight, or relative contrast while keeping them readable.
- Use **size, weight, contrast, and position** to express importance consistently.
  - Start with a small type scale, usually three or four sizes and two or three weights.
- Check the rendered reading order and readability.

## Hang content on edges

_People hunt for one answer instead of reading, and shared edges give the eye rails to scan._

- Start or end each element on an **edge** the padding or another element already uses.
  - Aim for one dominant start edge and one end edge.
  - List each element's start and end x or TUI column; one on no shared edge is a floater to move or justify.
- In a row, put **lead text on the start edge** and the scanned or compared value on the end edge.
  - End values such as price, time, or state in one column with tabular figures.
  - Move metadata off ragged text to the end edge or a second line on the text's start.
  - When a wide row separates the pair, cap the width or pull the value column in.
  - Check that end-edge values share one end x and no accessory's x shifts between rows.
- **Close each row** on one bottom line: its leading visual should not extend below its text.
  - A taller visual needs real second-line data, never filler; otherwise shrink it.
- When a **group fits no edge**, demote it, stretch it to both edges, or move content to share a line.
  - Only then reuse an existing structural element, such as a title row, as the line.
  - Do not center it in leftover space or add content to fill a gap; rare actions may go in an overflow menu.
- **Exceptions:** inline items in a text run and single-focus surfaces: empty states, confirmations, sign-in.

## Group before enclosing

- Use **whitespace and proximity** to show what belongs together.
  - Keep related items closer than separate groups; even spacing between rows differentiates nothing.
- On surfaces people operate, give similar rows **landmarks from their own data** before adding space.
  - Group by the attribute people look things up by, under a short label on the start edge.
  - Give recurring entities a consistent icon or avatar beside their name.
- Add a **container** only when it explains a boundary or interaction.
  - Prefer spacing or a divider to nesting cards inside cards.
  - Align first, then drop the box; headings join the page title's edge.
- Check whether grouping remains clear after removal, including at narrow widths.
- Declare an edge or elevation **once**: choose a border or a shadow when both do the same job.
  - _Repeated outlines make readers sort the containers before reaching their content._
- Make **structural markers** carry information.
  - Numbering needs a real sequence; a link arrow needs to explain direction or behavior.
  - Use one icon per action consistently across the product.

## Clutter tells

Apply the parent's test to these examples of **borrowed importance** or unneeded structure:

- **Accessories:** a badge or pill above a headline, a tracked ALL-CAPS eyebrow, or status chips adding no useful grouping or interaction.
- **Template prominence:** hero stat rows, big numbers with small labels, or decorative icon tiles.
  - Keep a metric-led view when the metric genuinely leads the task.
- **Container accumulation:** nested cards, every item boxed, or a border and shadow defining the same surface.
- **False order:** `01/02/03` section markers on content with no sequence.
- **Floaters:** sub-width control rows centered in leftover space, or tags trailing ragged text.
- **Uniform rows:** a long run of same-shaped rows with nothing on the end edge and no group label.
