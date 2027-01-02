import { expect, test } from "nsh/test";
import { editorReviewRange, formatReviewNotes, parseStoredReviewNotes } from "./review";
import type { ReviewNote } from "./review";

test("editor comments use inclusive lines in either selection direction", () => {
  const anchor = { line: 2, column: 4 };
  const head = { line: 5, column: 0 };
  expect(editorReviewRange({ anchor, head })).toEqual({ start: 2, end: 4 });
  expect(editorReviewRange({ anchor: head, head: anchor })).toEqual({ start: 2, end: 4 });
  expect(editorReviewRange({ anchor, head: { line: 5, column: 1 } })).toEqual({ start: 2, end: 5 });
  expect(editorReviewRange({ anchor, head: { line: 2, column: 0 } })).toEqual({ start: 2, end: 2 });
  expect(editorReviewRange({ anchor, head: anchor })).toBe(null);
  expect(editorReviewRange()).toBe(null);
});

test("multi-file feedback compares only matching file and source revisions", () => {
  const note: ReviewNote = {
    id: "review-1", scope: "home:conversation", path: "a.ts", source: "editor",
    side: "new", start: 0, end: 2, fileLevel: false, text: "Check", revision: "before",
  };
  const notes: ReviewNote[] = [
    note,
    { ...note, id: "review-2", path: "b.ts" },
    { ...note, id: "review-3", source: undefined, side: "old" },
  ];
  const restored = parseStoredReviewNotes(JSON.stringify(notes));
  expect(formatReviewNotes(restored, { path: "a.ts", source: "editor", revision: "after" })).toBe(
    "[Code review notes]\na.ts (lines 1-3) [stale]: Check\nb.ts (lines 1-3): Check\na.ts (old lines 1-3): Check",
  );
});
