import { expect, test } from "nsh/test";
import {
  diffFingerprint,
  formatReviewNotes,
  isReviewNoteStale,
  parseStoredReviewNotes,
} from "./review";

test("formatted review notes distinguish file-level and line notes", () => {
  expect(
    formatReviewNotes([
      {
        id: "review-1",
        scope: "home:conversation",
        path: "src/app.ts",
        side: "new",
        fileLevel: true,
        start: 0,
        end: 0,
        text: "Check the whole module",
        revision: null,
      },
      {
        id: "review-2",
        scope: "home:conversation",
        path: "src/app.ts",
        side: "new",
        fileLevel: false,
        start: 3,
        end: 4,
        text: "Tighten this branch",
        revision: null,
      },
    ]),
  ).toBe(
    "[Code review notes]\nsrc/app.ts (file): Check the whole module\nsrc/app.ts (lines 4-5): Tighten this branch",
  );
});

test("formatted review notes mark stale revisions explicitly", () => {
  expect(
    formatReviewNotes(
      [
        {
          id: "review-1",
          scope: "home:conversation",
          path: "src/app.ts",
          side: "new",
          fileLevel: true,
          start: 0,
          end: 0,
          text: "Outdated note",
          revision: "fnv1a32-old",
        },
        {
          id: "review-2",
          scope: "home:conversation",
          path: "src/app.ts",
          side: "new",
          fileLevel: false,
          start: 3,
          end: 4,
          text: "Current note",
          revision: "fnv1a32-current",
        },
        {
          id: "review-3",
          scope: "home:conversation",
          path: "src/app.ts",
          side: "new",
          fileLevel: false,
          start: 5,
          end: 5,
          text: "Legacy note",
          revision: null,
        },
      ],
      "fnv1a32-current",
    ),
  ).toBe(
    "[Code review notes]\nsrc/app.ts (file) [stale]: Outdated note\nsrc/app.ts (lines 4-5): Current note\nsrc/app.ts (line 6): Legacy note",
  );
});

test("stored review notes without a revision load with an unknown revision", () => {
  const legacy = {
    id: "review-4",
    scope: "home:conversation",
    path: "src/app.ts",
    side: "new",
    fileLevel: false,
    start: 2,
    end: 2,
    text: "Legacy note",
  };
  const current = {
    ...legacy,
    id: "review-5",
    text: "Current note",
    revision: "fnv1a32-12345678",
  };
  const malformedRevision = {
    ...legacy,
    id: "review-6",
    text: "Malformed revision",
    revision: 42,
  };
  expect(
    parseStoredReviewNotes(
      JSON.stringify([legacy, current, malformedRevision, { id: "broken" }]),
    ),
  ).toEqual([
    { ...legacy, revision: null },
    current,
    { ...malformedRevision, revision: null },
  ]);
});

test("stale detection only flags known mismatched revisions", () => {
  expect(isReviewNoteStale({ revision: "rev-a" }, "rev-a")).toBe(false);
  expect(isReviewNoteStale({ revision: "rev-a" }, "rev-b")).toBe(true);
  expect(isReviewNoteStale({ revision: null }, "rev-b")).toBe(false);
  expect(isReviewNoteStale({ revision: "rev-a" }, null)).toBe(false);
  expect(isReviewNoteStale({ revision: "rev-a" }, undefined)).toBe(false);
});

test("diff fingerprint is stable and changes with path or patch", () => {
  const diff = { path: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" };
  expect(diffFingerprint(diff)).toBe(diffFingerprint({ ...diff }));
  expect(diffFingerprint(diff)).toBe(
    diffFingerprint({ path: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" }),
  );
  expect(diffFingerprint(diff)).not.toBe(
    diffFingerprint({ ...diff, patch: "@@ -1 +1 @@\n-a\n+c" }),
  );
  expect(diffFingerprint(diff)).not.toBe(
    diffFingerprint({ ...diff, path: "src/other.ts" }),
  );
  expect(diffFingerprint({ path: null, patch: "" })).not.toBe(
    diffFingerprint({ path: "", patch: "" }),
  );
});
