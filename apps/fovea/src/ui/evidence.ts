/**
 * Evidence extracted from message text only.
 *
 * Nothing here opens files, calls the network or invents content: every
 * snippet is a verbatim slice of the message that produced it. Local paths
 * are remembered exactly as written in the message (attribution only); files
 * they name are never read.
 */
import type { ChatMessage, MessageRole } from "../model";

export type EvidenceKind = "code" | "doc";

export interface EvidenceItem {
  /** Stable id, safe as a test id: `code-<messageId>-<n>` or `doc-<messageId>-<n>`. */
  id: string;
  kind: EvidenceKind;
  messageId: string;
  /** 1-based position of the source message in the branch message list. */
  messageIndex: number;
  role: MessageRole;
  /** Fence language for a code block; empty for a document excerpt. */
  language: string;
  /** Local path as written in the message, never opened. */
  path: string | null;
  /** Line or line range as written (`12`, `12-15`), when present. */
  line: string | null;
  /** Exact fenced code or quoted excerpt from the message. */
  text: string;
}

export interface LocalRef {
  path: string;
  line: string | null;
  start: number;
  end: number;
}

const DOC_EXTENSIONS = new Set([
  "md",
  "markdown",
  "mdx",
  "txt",
  "rst",
  "adoc",
  "org",
  "tex",
  "csv",
  "tsv",
]);

const BARE_EXTENSIONS = new Set([...DOC_EXTENSIONS, "json", "jsonc", "yaml", "yml", "toml"]);

const PATH_EXTENSIONS = new Set([
  ...BARE_EXTENSIONS,
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "vue",
  "svelte",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "xml",
  "svg",
  "lua",
  "swift",
  "dart",
  "zig",
  "ini",
  "cfg",
  "conf",
  "lock",
]);

const REF_RE =
  /(?:[A-Za-z]:[\\/])?(?:[\w.@+-]+[\\/])*[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:-\d+)?|#L\d+)?/g;

function extensionOf(path: string): string {
  const match = /\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(path);
  return match ? (match[1] ?? "").toLowerCase() : "";
}

/** Local file references written in `text` (URLs are not local references). */
export function findLocalRefs(text: string): LocalRef[] {
  const refs: LocalRef[] = [];
  const re = new RegExp(REF_RE.source, "g");
  let match = re.exec(text);
  while (match !== null) {
    const raw = match[0];
    const start = match.index;
    const before = start > 0 ? text.slice(start - 1, start) : "";
    const after = text.slice(start + raw.length, start + raw.length + 1);
    const prefix = text.slice(Math.max(0, start - 8), start);
    if (/[\w@:/\\]/.test(before) || /\/\//.test(prefix) || /:\/$/.test(prefix) || /[\w]/.test(after)) {
      match = re.exec(text);
      continue;
    }
    let path = raw;
    let line: string | null = null;
    const suffix = /(?::(\d+)(?:-(\d+))?|#L(\d+))$/.exec(raw);
    if (suffix) {
      line = suffix[2] ? `${suffix[1]}-${suffix[2]}` : suffix[1] ?? suffix[3] ?? null;
      path = raw.slice(0, raw.length - suffix[0].length);
    }
    const ext = extensionOf(path);
    const hasDir = /[\\/]/.test(path);
    if (hasDir ? PATH_EXTENSIONS.has(ext) : BARE_EXTENSIONS.has(ext)) {
      refs.push({ path, line, start, end: start + raw.length });
    }
    match = re.exec(text);
  }
  return refs;
}

/** `path:line` when a line is present, otherwise just the path. */
export function refLabel(path: string | null, line: string | null): string | null {
  if (!path) return null;
  return line ? `${path}:${line}` : path;
}

/** A whole line that is only a local file reference (with optional attribution words). */
function attributionLine(line: string): LocalRef | null {
  let text = line.trim();
  if (!text) return null;
  text = text.replace(/^(?:来源|出自|文件|引用|摘自|from|file|source)\s*(?:[:：]\s*)?/i, "");
  text = text.replace(/^[—–\-·*•]+\s*/, "");
  text = text.replace(/^[`"'“”‘’（(【\[]+\s*/, "").replace(/\s*[`"'“”‘’）)】\]]+$/, "");
  text = text.replace(/[。.,，;；]\s*$/, "");
  text = text.replace(/[:：]\s*$/, "");
  const refs = findLocalRefs(text);
  if (refs.length !== 1) return null;
  const ref = refs[0];
  if (!ref) return null;
  const rest = (text.slice(0, ref.start) + text.slice(ref.end)).replace(
    /[\s`"'“”‘’（）()【】\[\]—–\-·*•]/g,
    "",
  );
  return rest.length === 0 ? ref : null;
}

interface Fence {
  info: string;
  content: string[];
  next: number;
}

function readFence(lines: string[], start: number): Fence | null {
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[start] ?? "");
  if (!open) return null;
  const marker = open[1] ?? "";
  const markerChar = marker.slice(0, 1);
  const markerLength = marker.length;
  const info = (open[2] ?? "").trim();
  if (markerChar === "`" && info.includes("`")) return null;
  const content: string[] = [];
  let index = start + 1;
  while (index < lines.length) {
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[index] ?? "");
    if (close) {
      const closing = close[1] ?? "";
      if (closing.slice(0, 1) === markerChar && closing.length >= markerLength) {
        index += 1;
        break;
      }
    }
    content.push(lines[index] ?? "");
    index += 1;
  }
  return { info, content, next: index };
}

function fenceLanguage(info: string, path: string | null): string {
  const first = info.split(/\s+/).filter((token) => token.length > 0)[0] ?? "";
  if (!first) return "";
  if (path && first === path) return "";
  const braced = /^\{\.?([\w+#.-]+)\}$/.exec(first);
  const raw = braced ? braced[1] ?? "" : first;
  if (findLocalRefs(raw).length > 0) return "";
  const cleaned = /^[A-Za-z0-9_+#.-]+$/.exec(raw) ? raw : "";
  return cleaned.slice(0, 24);
}

function trimBlankLines(text: string): string {
  const lines = text.split(/\r?\n/);
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim() === "") start += 1;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end -= 1;
  return lines.slice(start, end).join("\n");
}

/** A label-like line right before a block: a whole-line reference or one ending in a colon. */
function previousLineRef(line: string): LocalRef | null {
  if (!line || /^ {0,3}>/.test(line)) return null;
  const direct = attributionLine(line);
  if (direct) return direct;
  const refs = findLocalRefs(line);
  if (refs.length !== 1) return null;
  return /[：:]\s*$/.test(line.trim()) ? refs[0] ?? null : null;
}

/**
 * Extracts fenced code blocks and local document excerpts from messages, in
 * the order they appear. Supported document excerpts:
 * - a `>` Markdown blockquote, optionally attributed by a whole-line local
 *   reference right above it or by a reference on the quote's first line;
 * - a fenced block whose info string names a local document path
 *   (e.g. ```` ```docs/notes.md ````).
 */
export function extractEvidence(messages: readonly ChatMessage[]): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  messages.forEach((message, position) => {
    const messageIndex = position + 1;
    const lines = message.text.split(/\r?\n/);
    let codeCount = 0;
    let docCount = 0;

    const pushDoc = (ref: LocalRef | null, text: string) => {
      const body = trimBlankLines(text);
      if (!body) return;
      docCount += 1;
      items.push({
        id: `doc-${message.id}-${docCount}`,
        kind: "doc",
        messageId: message.id,
        messageIndex,
        role: message.role,
        language: "",
        path: ref?.path ?? null,
        line: ref?.line ?? null,
        text: body,
      });
    };

    let index = 0;
    while (index < lines.length) {
      const fence = readFence(lines, index);
      if (fence) {
        const text = fence.content.join("\n");
        if (text.trim().length > 0) {
          const refs = findLocalRefs(fence.info);
          let ref = refs.length > 0 ? refs[0] ?? null : null;
          if (!ref && index > 0) ref = previousLineRef(lines[index - 1] ?? "");
          if (ref && DOC_EXTENSIONS.has(extensionOf(ref.path))) {
            pushDoc(ref, text);
          } else {
            codeCount += 1;
            items.push({
              id: `code-${message.id}-${codeCount}`,
              kind: "code",
              messageId: message.id,
              messageIndex,
              role: message.role,
              language: fenceLanguage(fence.info, ref?.path ?? null),
              path: ref?.path ?? null,
              line: ref?.line ?? null,
              text,
            });
          }
        }
        index = fence.next;
        continue;
      }

      if (/^ {0,3}>/.test(lines[index] ?? "")) {
        const quoted: string[] = [];
        let next = index;
        while (next < lines.length && /^ {0,3}>/.test(lines[next] ?? "")) {
          quoted.push((lines[next] ?? "").replace(/^ {0,3}> ?/, ""));
          next += 1;
        }
        let ref: LocalRef | null = null;
        let bodyLines = quoted;
        const firstAttribution = attributionLine(quoted[0] ?? "");
        const lastAttribution =
          quoted.length > 1 ? attributionLine(quoted[quoted.length - 1] ?? "") : null;
        if (firstAttribution) {
          ref = firstAttribution;
          bodyLines = quoted.slice(1);
        } else if (lastAttribution) {
          ref = lastAttribution;
          bodyLines = quoted.slice(0, -1);
        } else {
          ref = previousLineRef(index > 0 ? lines[index - 1] ?? "" : "");
        }
        pushDoc(ref, bodyLines.join("\n"));
        index = next;
        continue;
      }

      index += 1;
    }
  });
  return items;
}
