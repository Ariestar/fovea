import { signal, Storage } from "nsh";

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
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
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
        id: record.id,
        scope: record.scope,
        path: record.path as string | null,
        side: record.side,
        fileLevel: record.fileLevel === true,
        start: record.start,
        end: record.end,
        text: record.text,
      });
      const suffix = Number(record.id.split("-").pop());
      if (Number.isFinite(suffix)) sequence = Math.max(sequence, suffix);
    }
    if (!touched) reviewNotes.set(loaded);
  })
  .catch(() => {
    // Review notes are local scratch state; a malformed or blocked store starts empty.
  });

export function addReviewNote(input: Omit<ReviewNote, "id">): ReviewNote {
  const note: ReviewNote = { ...input, id: `review-${++sequence}` };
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

export function formatReviewNotes(notes: ReviewNote[]): string {
  const lines = ["[Code review notes]"];
  for (const note of notes) {
    const target = note.path ?? "workspace";
    const span = note.fileLevel
      ? "file"
      : note.start === note.end
        ? `line ${note.start + 1}`
        : `lines ${note.start + 1}-${note.end + 1}`;
    lines.push(`${target} (${span}): ${note.text.trim()}`);
  }
  return lines.join("\n");
}
