import type { ContextMenuEvent } from "nsh";
import { TextView } from "nsh/base";
import { t } from "nsh/i18n";

/** Reading typography of message bodies, built on the theme's semantic tokens. */
const prose = "text-(--size-reading) leading-[1.6]";
const section = "text-(--size-title) leading-[1.35] font-semibold text-ink";
const minorHeading = "text-(--size-reading) leading-[1.4] font-semibold text-ink";
const BASE_CLASSES = {
  root: `${prose} text-ink`,
  paragraph: `${prose} text-ink`,
  heading: section,
  heading1: section,
  heading2: section,
  heading3: minorHeading,
  heading4: minorHeading,
  heading5: minorHeading,
  heading6: minorHeading,
  blockquote: `${prose} text-muted-foreground`,
  alert: prose,
  list: prose,
  listItem: prose,
  listMarker: "text-subtle",
  code: "rounded-(--radius-control) bg-surface px-1 font-mono text-(--size-label) text-ink",
  codeBlock: "w-full min-w-0 rounded-(--radius-control) border border-rule-soft bg-surface",
  codeBlockCode: "font-mono text-(--size-label) leading-[1.5] text-ink",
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
const USER_CLASSES = {
  ...BASE_CLASSES,
  root: `${prose} font-medium text-ink`,
  paragraph: `${prose} font-medium text-ink`,
};

const OPTIONS = { preserveLineBreaks: true };
const STREAM_OPTIONS = { streaming: true, preserveLineBreaks: true };
const copyActions = () => [{ id: "copy", label: t("common.copy") }];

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
  /** User speech carries one quiet weight step above the assistant reply. */
  emphasis?: boolean;
}) {
  return (
    <TextView
      markdown={props.text()}
      selectable
      options={props.streaming ? STREAM_OPTIONS : OPTIONS}
      classes={props.emphasis ? USER_CLASSES : BASE_CLASSES}
      codeBlockActions={copyActions()}
      contextMenu={props.onContextMenu ? [] : copyActions()}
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
