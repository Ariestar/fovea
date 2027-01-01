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
          text: "Unversioned note",
          revision: null,
        },
      ],
      "fnv1a32-current",
    ),
  ).toBe(
    "[Code review notes]\nsrc/app.ts (file) [stale]: Outdated note\nsrc/app.ts (lines 4-5): Current note\nsrc/app.ts (line 6): Unversioned note",
  );
});

test("stored review notes require a complete revisioned record", () => {
  const current = {
    id: "review-5",
    scope: "home:conversation",
    path: "src/app.ts",
    side: "new",
    fileLevel: false,
    start: 2,
    end: 2,
    text: "Current note",
    revision: "fnv1a32-12345678",
  };
  const missingRevision = {
    ...current,
    id: "review-4",
    text: "Missing revision",
    revision: undefined,
  };
  const malformedRevision = {
    ...current,
    id: "review-6",
    text: "Malformed revision",
    revision: 42,
  };
  expect(
    parseStoredReviewNotes(
      JSON.stringify([missingRevision, current, malformedRevision, { id: "broken" }]),
    ),
  ).toEqual([current]);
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
