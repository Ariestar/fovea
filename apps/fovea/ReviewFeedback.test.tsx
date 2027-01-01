import { expect, open, test } from "nsh/test";

test("editor and Git feedback append together without replacing the draft", async () => {
  const app = await open("./src/testing/app-entry.tsx", { width: 1400, height: 900, platform: "windows" });
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => app.texts().join(" ").includes("Attention shell"));
  await app.type("id:composer", "Existing draft");
  await app.press("id:toggle-right");
  await app.press("id:right-tab-files");
  await app.waitFor("id:workspace-entry-README.md");
  await app.press("id:workspace-entry-README.md");
  await app.waitFor("id:editor-review-toggle");
  await app.press("id:editor-review-toggle");
  await app.type("id:editor-review-note", "Document the change");
  await app.press("id:editor-review-add");
  await app.press("id:right-tab-git");
  await app.waitFor("id:git-change-src/main.ts");
  await app.type("id:git-change-search", "main.ts");
  await app.press("id:git-change-src/main.ts");
  await app.waitFor("id:git-diff-view");
  await app.type("id:git-review-note", "Check edge cases");
  await app.press("id:git-review-add");
  await app.press("id:git-review-attach");
  await app.waitUntil(() => (app.value("id:composer") ?? "").includes("Check edge cases"));
  const draft = app.value("id:composer") ?? "";
  expect(draft).toContain("Existing draft\n\n[Code review notes]");
  expect(draft).toContain("README.md (file): Document the change");
  expect(draft).toContain("src/main.ts (file): Check edge cases");
});
