import { expect, test } from "nsh/test";
import { formatReviewNotes } from "./review";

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
      },
    ]),
  ).toBe(
    "[Code review notes]\nsrc/app.ts (file): Check the whole module\nsrc/app.ts (lines 4-5): Tighten this branch",
  );
});
