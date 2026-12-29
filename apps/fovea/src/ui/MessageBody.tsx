import type { ContextMenuEvent } from "nsh";
import { TextView } from "nsh/base";

/** Reading typography of message bodies, built on the theme's semantic tokens. */
const CLASSES = {
  root: "text-(--size-body) leading-[1.7] text-ink",
  paragraph: "text-(--size-body) leading-[1.7] text-ink",
  heading: "text-(--size-title) font-semibold text-ink",
  heading1: "text-(--size-heading) font-semibold text-ink",
  heading2: "text-(--size-title) font-semibold text-ink",
  heading3: "text-(--size-title) font-semibold text-ink",
  heading4: "text-(--size-body) font-semibold text-ink",
  heading5: "text-(--size-label) font-semibold text-muted-foreground",
  heading6: "text-(--size-label) font-semibold text-muted-foreground",
  blockquote: "text-(--size-body) text-muted-foreground",
  alert: "text-(--size-body) leading-[1.6]",
  list: "text-(--size-body) leading-[1.7]",
  listItem: "text-(--size-body) leading-[1.7]",
  listMarker: "text-subtle",
  code: "rounded-(--radius-control) bg-surface px-[4px] font-mono text-(--size-caption) text-ink",
  codeBlock: "rounded-(--radius-control) border border-rule bg-surface",
  codeBlockCode: "font-mono text-(--size-caption) leading-[1.6] text-ink",
  strong: "font-semibold text-ink",
  emphasis: "italic",
  link: "text-ink underline",
  table: "text-(--size-label)",
  tableCell: "text-(--size-label) text-ink",
  tableHeaderCell: "text-(--size-label) font-semibold text-ink",
  rule: "border-rule",
  summary: "text-(--size-label) text-ink",
  footnotes: "text-(--size-caption) text-muted-foreground",
};

const OPTIONS = { preserveLineBreaks: true };
const STREAM_OPTIONS = { streaming: true, preserveLineBreaks: true };
const CODE_ACTIONS = [{ id: "copy", label: "复制" }];
const CONTEXT_MENU = [{ id: "copy", label: "复制" }];

/**
 * A message body: Markdown paragraphs, lists and code blocks with native
 * selection, copying and code-block copy. Reads its text through an accessor
 * so recycled List cells update in place.
 */
export function MessageBody(props: {
  text: () => string;
  streaming?: boolean;
  /**
   * When set, the message's own context menu handles right-press (and
   * Shift+F10) instead of TextView's built-in copy menu, so right-drag can
   * start on the message body. Text stays selectable and copyable by keyboard.
   */
  onContextMenu?: (event: ContextMenuEvent) => void;
}) {
  return (
    <TextView
      markdown={props.text()}
      selectable
      options={props.streaming ? STREAM_OPTIONS : OPTIONS}
      classes={CLASSES}
      codeBlockActions={CODE_ACTIONS}
      contextMenu={props.onContextMenu ? [] : CONTEXT_MENU}
      onContextMenu={props.onContextMenu}
    />
  );
}

/**
 * Long notes and Markdown documents read as full-width prose, not as a
 * chat bubble; short replies stay in the right-aligned bubble.
 */
export function isReadingLayout(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 120) return true;
  if (trimmed.split(/\r?\n/).length >= 3) return true;
  if (trimmed.includes("```") || trimmed.includes("~~~")) return true;
  if (/^\s{0,3}(#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/m.test(trimmed)) return true;
  return /^\s*\|.*\|\s*$/m.test(trimmed);
}
