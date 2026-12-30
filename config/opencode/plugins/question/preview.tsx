import { createMemo, createSignal, For, Show } from "solid-js";
import { open, tint } from "../artifact/link.ts";
import { inline } from "./inline.ts";
import { hasRunner, readLabel, readLink, type Row } from "./rpc.ts";
import { Action, parchment, scroll, type Context } from "./sidebar.tsx";

const icon = { image: "\u{f02e9}", page: "\u{f059f}" };

const address = /^https:\/\/lab\.cogikyo\.com\/sessions\/(?:media\/[0-9a-f]{32}|html\/[0-9a-f]{64})$/u;

function previews(row: Row) {
  if (hasRunner(row)) return [];
  const found = new Map<string, string>();
  const page = readLink(row);
  if (page) found.set(page, readLabel);
  for (const text of [row.text, row.context, ...row.options.map((option) => option.description ?? "")]) {
    for (const { link } of inline(text)) {
      if (!link || !address.test(link.url)) continue;
      const { url } = link;
      const name = link.label?.trim() ?? "";
      found.set(url, found.get(url) || (name.includes(url) ? "" : name));
    }
  }
  return [...found].map(([url, label], index) => ({
    url,
    icon: url === page ? scroll : url.includes("/html/") ? icon.page : icon.image,
    tone: url === page ? parchment : undefined,
    label: label || (found.size > 1 ? `Preview ${index + 1}` : "Preview"),
  }));
}

export function DockPreviews(props: { context: Context; row: Row; maxHeight: number }) {
  const links = createMemo(() => previews(props.row));
  return (
    <Show when={links().length}>
      <scrollbox
        maxHeight={props.maxHeight}
        contentOptions={{ minHeight: 0 }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <For each={links()}>
          {(link) => {
            const [over, hover] = createSignal(false);
            return (
              <box
                alignSelf="flex-start"
                maxWidth="100%"
                flexShrink={0}
                onMouseOver={() => hover(true)}
                onMouseOut={() => hover(false)}
              >
                <Action
                  context={props.context}
                  prefix={`${link.icon} `}
                  label={link.label}
                  tone={link.tone && !over() ? link.tone : tint(props.context, over())}
                  run={() => open(props.context, link.url)}
                />
              </box>
            );
          }}
        </For>
      </scrollbox>
    </Show>
  );
}
