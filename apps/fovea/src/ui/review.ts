import { signal, Storage } from "nsh";
import type { EditorSelection } from "nsh/base";
import type { GitDiff } from "../model";

export type ReviewSide = "old" | "new";

export interface ReviewNote {
  id: string;
  scope: string;
  path: string | null;
  side: ReviewSide;
  /** True when the note applies to the whole file rather than a line range. */
  fileLevel: boolean;
  /** 0-based diff line range on `side`. */
  start: number;
  end: number;
  text: string;
  source?: "editor";
  /** Content fingerprint the note was written against; null for notes stored before revisions existed. */
  revision: string | null;
}

/** Convert the editor's half-open selection to inclusive review lines. */
export function editorReviewRange(selection?: EditorSelection) {
  if (!selection) return null;
  const { anchor, head } = selection;
  if (anchor.line === head.line && anchor.column === head.column) return null;
  const [first, last] = anchor.line <= head.line ? [anchor, head] : [head, anchor];
  return { start: first.line, end: Math.max(first.line, last.line - Number(last.column === 0)) };
}

export interface ReviewTarget {
  path: string | null;
  source: "editor" | "diff";
  revision: string | null;
}

export function matchesReviewTarget(note: ReviewNote, target: ReviewTarget): boolean {
  return note.path === target.path && (note.source ?? "diff") === target.source;
}

/** Deterministic fingerprint for the loaded diff content. */
export function diffFingerprint(diff: Pick<GitDiff, "path" | "patch">): string {
  const input = JSON.stringify([diff.path, diff.patch]);
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** True when the note has a known revision that no longer matches the loaded diff. */
export function isReviewNoteStale(
  note: Pick<ReviewNote, "revision">,
  currentRevision: string | null | undefined,
): boolean {
  return note.revision != null && currentRevision != null && note.revision !== currentRevision;
}

/** Parse persisted review notes, treating legacy notes without a revision as unknown. */
export function parseStoredReviewNotes(raw: string): ReviewNote[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const loaded: ReviewNote[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      typeof record.scope !== "string" ||
      (record.path !== null && typeof record.path !== "string") ||
      (record.side !== "old" && record.side !== "new") ||
      typeof record.start !== "number" ||
      typeof record.end !== "number" ||
      typeof record.text !== "string"
    ) {
      continue;
    }
    loaded.push({
      ...(record.source === "editor" ? { source: "editor" as const } : {}),
      id: record.id,
      scope: record.scope,
      path: record.path as string | null,
      side: record.side,
      fileLevel: record.fileLevel === true,
      start: record.start,
      end: record.end,
      text: record.text,
      revision: typeof record.revision === "string" ? record.revision : null,
    });
  }
  return loaded;
}

/** Review notes for the current workspace, persisted locally across restarts. */
export const reviewNotes = signal<ReviewNote[]>([]);
export const reviewStorageError = signal(false);

const REVIEW_KEY = "fovea.review.v1";
let sequence = 0;
let touched = false;
let saveTimer: number | undefined;

function persistReviewNotes(): void {
  touched = true;
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const notes = reviewNotes();
    const write = notes.length === 0
      ? Storage.removeItem(REVIEW_KEY)
      : Storage.setItem(REVIEW_KEY, JSON.stringify(notes));
    void write.then(
      () => reviewStorageError.set(false),
      () => reviewStorageError.set(true),
    );
  }, 200) as unknown as number;
}

void Storage.getItem(REVIEW_KEY)
  .then((raw) => {
    if (touched || !raw) return;
    const loaded = parseStoredReviewNotes(raw);
    for (const note of loaded) {
      const suffix = Number(note.id.split("-").pop());
      if (Number.isFinite(suffix)) sequence = Math.max(sequence, suffix);
    }
    if (!touched) reviewNotes.set(loaded);
  })
  .catch(() => {
    // Review notes are local scratch state; a malformed or blocked store starts empty.
  });

export function addReviewNote(
  input: Omit<ReviewNote, "id" | "revision"> & { revision?: string | null },
): ReviewNote {
  const note: ReviewNote = {
    ...input,
    revision: input.revision ?? null,
    id: `review-${++sequence}`,
  };
  reviewNotes.update((all) => [...all, note]);
  persistReviewNotes();
  return note;
}

export function removeReviewNote(id: string): void {
  reviewNotes.update((all) => all.filter((note) => note.id !== id));
  persistReviewNotes();
}

export function notesForScope(scope: string, path?: string | null): ReviewNote[] {
  return reviewNotes().filter(
    (note) => note.scope === scope && (path === undefined || note.path === path),
  );
}

export function clearReviewNotes(scope: string): void {
  reviewNotes.update((all) => all.filter((note) => note.scope !== scope));
  persistReviewNotes();
}

export function formatReviewNotes(notes: ReviewNote[], currentRevision: string | ReviewTarget | null = null): string {
  const lines = ["[Code review notes]"];
  for (const note of notes) {
    const target = note.path ?? "workspace";
    const span = note.fileLevel
      ? "file"
      : note.start === note.end
        ? `line ${note.start + 1}`
        : `lines ${note.start + 1}-${note.end + 1}`;
    const revision = typeof currentRevision === "object" && currentRevision !== null
      ? matchesReviewTarget(note, currentRevision) ? currentRevision.revision : null
      : currentRevision;
    const stale = isReviewNoteStale(note, revision) ? " [stale]" : "";
    lines.push(`${target} (${note.side === "old" && !note.fileLevel ? "old " : ""}${span})${stale}: ${note.text.trim()}`);
  }
  return lines.join("\n");
}
