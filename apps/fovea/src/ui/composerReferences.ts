export interface WorkspaceFileLike {
  name?: string;
  path: string;
}

export interface MentionRange {
  start: number;
  end: number;
  query: string;
}

export interface ReferenceToken {
  path: string;
  start: number;
  end: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isReferenceBoundary(char: string | undefined): boolean {
  return char === undefined || !/[A-Za-z0-9._%+-]/.test(char);
}

function escapeQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function unescapeQuoted(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

/** The active `@` token ending at the caret, if the caret is inside one. */
export function activeMention(text: string, caret: number): MentionRange | null {
  const end = clamp(caret, 0, text.length);
  if (end === 0) return null;
  const before = text.slice(0, end);
  const quoted = /(^|[^A-Za-z0-9._%+-])@"([^"\n]*)$/.exec(before);
  if (quoted) {
    const query = quoted[2] ?? "";
    return { start: end - query.length - 2, end, query };
  }
  const bare = /(^|[^A-Za-z0-9._%+-])@([^\s@]*)$/.exec(before);
  if (!bare) return null;
  const query = bare[2] ?? "";
  return { start: end - query.length - 1, end, query };
}

export function referenceToken(path: string): string {
  const clean = path.replace(/\\/g, "/");
  return /[\s"@]/.test(clean)
    ? `@"${escapeQuoted(clean)}"`
    : `@${clean}`;
}

/** All `@path` and `@"path with spaces"` references in a draft. */
export function findReferences(text: string): ReferenceToken[] {
  const found: ReferenceToken[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "@" || !isReferenceBoundary(text[index - 1])) continue;
    if (text[index + 1] === '"') {
      let cursor = index + 2;
      let raw = "";
      let closed = false;
      while (cursor < text.length) {
        const char = text[cursor];
        if (char === "\\" && cursor + 1 < text.length) {
          raw += char + text[cursor + 1];
          cursor += 2;
          continue;
        }
        if (char === '"') {
          closed = true;
          cursor += 1;
          break;
        }
        if (char === "\n") break;
        raw += char;
        cursor += 1;
      }
      if (!closed) continue;
      const path = unescapeQuoted(raw).trim();
      if (path) found.push({ path, start: index, end: cursor });
      index = cursor - 1;
      continue;
    }
    let cursor = index + 1;
    while (cursor < text.length && !/[\s@]/.test(text[cursor])) cursor += 1;
    if (cursor === index + 1) continue;
    found.push({ path: text.slice(index + 1, cursor), start: index, end: cursor });
    index = cursor - 1;
  }
  return found;
}

export function uniqueReferencePaths(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of findReferences(text)) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    result.push(item.path);
  }
  return result;
}

export function insertReference(
  text: string,
  range: MentionRange | null,
  path: string,
  caret = text.length,
): { text: string; caret: number } {
  const token = referenceToken(path);
  const start = range ? clamp(range.start, 0, text.length) : clamp(caret, 0, text.length);
  const end = range ? clamp(range.end, start, text.length) : start;
  const before = text.slice(0, start);
  const after = text.slice(end);
  const leading = !range && before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trailing = /^\s/.test(after) ? "" : " ";
  const inserted = `${leading}${token}${trailing}`;
  return {
    text: `${before}${inserted}${after}`,
    caret: start + inserted.length,
  };
}

export function removeReference(text: string, path: string): { text: string; caret: number } {
  let next = text;
  let caret = text.length;
  for (;;) {
    const occurrence = findReferences(next).find((item) => item.path === path);
    if (!occurrence) break;
    let start = occurrence.start;
    let end = occurrence.end;
    if (next[end] === " " || next[end] === "\t") end += 1;
    else if (start > 0 && (next[start - 1] === " " || next[start - 1] === "\t")) start -= 1;
    next = `${next.slice(0, start)}${next.slice(end)}`;
    caret = start;
  }
  return { text: next, caret: Math.min(caret, next.length) };
}

export function filterWorkspaceFiles<T extends WorkspaceFileLike>(
  files: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const seen = new Set<string>();
  const unique = files.filter((file) => {
    if (!file || typeof file.path !== "string" || seen.has(file.path)) return false;
    seen.add(file.path);
    return true;
  });
  const needle = query.trim().replace(/\\/g, "/").toLowerCase();
  if (!needle) return unique.slice(0, limit);
  const ranked: { file: T; score: number; index: number }[] = [];
  unique.forEach((file, index) => {
    const path = file.path.replace(/\\/g, "/");
    const lower = path.toLowerCase();
    const base = (file.name ?? path.slice(path.lastIndexOf("/") + 1)).toLowerCase();
    let score = -1;
    if (base === needle) score = 0;
    else if (base.startsWith(needle)) score = 1;
    else if (base.includes(needle)) score = 2;
    else if (lower.startsWith(needle)) score = 3;
    else if (lower.includes(needle)) score = 4;
    if (score >= 0) ranked.push({ file, score, index });
  });
  ranked.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    if (left.file.path.length !== right.file.path.length) {
      return left.file.path.length - right.file.path.length;
    }
    if (left.index !== right.index) return left.index - right.index;
    return left.file.path.localeCompare(right.file.path);
  });
  return ranked.slice(0, limit).map((item) => item.file);
}

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const head = Math.max(1, Math.ceil((maxLength - 1) / 2));
  const tail = Math.max(1, Math.floor((maxLength - 1) / 2));
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

/** Keeps the file name and nearest ancestor folders for narrow controls. */
export function compactPath(path: string, maxLength = 48): string {
  const clean = path.trim();
  const limit = Math.max(12, maxLength);
  if (clean.length <= limit) return clean;
  const separator = clean.includes("\\") ? "\\" : "/";
  const parts = clean.replace(/[\\/]+/g, "/").split("/").filter(Boolean);
  if (parts.length <= 1) return truncateMiddle(clean, limit);
  const base = parts[parts.length - 1] ?? "";
  if (base.length >= limit - 1) return `…${base.slice(-(limit - 1))}`;
  let tail = base;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    const candidate = `${parts[index]}/${tail}`;
    if (candidate.length + 2 > limit) break;
    tail = candidate;
  }
  return `…${separator}${tail.replace(/\//g, separator)}`;
}

export function pathBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index >= 0 ? clean.slice(index + 1) : clean;
}

export function pathDirectory(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index > 0 ? clean.slice(0, index) : "";
}

function normalizeFilesystemPath(value: string): string {
  const slash = value.replace(/\\/g, "/");
  const unc = slash.startsWith("//");
  const body = unc ? slash.slice(2) : slash;
  const collapsed = body.replace(/\/+/g, "/").replace(/\/+$/, "");
  if (unc) return `//${collapsed}`;
  if (collapsed) return collapsed;
  return slash.startsWith("/") ? "/" : "";
}

/** Maps a pasted `file:` URL inside the active project to its workspace-relative path. */
export function fileUriToWorkspacePath(uri: string, rootPath: string): string | null {
  const value = uri.trim();
  if (!/^file:/i.test(value) || !rootPath.trim()) return null;
  let raw = value.slice(5);
  const suffix = raw.search(/[?#]/);
  if (suffix >= 0) raw = raw.slice(0, suffix);
  if (raw.startsWith("//")) {
    raw = raw.slice(2);
    const slash = raw.indexOf("/");
    const host = slash >= 0 ? raw.slice(0, slash) : raw;
    raw = host && host.toLowerCase() !== "localhost"
      ? `//${host}${slash >= 0 ? raw.slice(slash) : ""}`
      : slash >= 0
        ? raw.slice(slash)
        : "";
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
  const root = normalizeFilesystemPath(rootPath);
  const target = normalizeFilesystemPath(decoded);
  if (!root || !target || target === root) return null;
  const caseInsensitive = /^([A-Za-z]:|\/\/)/.test(root) || /^([A-Za-z]:|\/\/)/.test(target);
  const rootKey = caseInsensitive ? root.toLowerCase() : root;
  const targetKey = caseInsensitive ? target.toLowerCase() : target;
  const rootWithSlash = root.endsWith("/") ? root : `${root}/`;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  if (!targetKey.startsWith(prefix)) return null;
  const relative = target.slice(rootWithSlash.length);
  if (!relative || relative.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  return relative;
}
