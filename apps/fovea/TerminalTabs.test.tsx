import { open, test } from "nsh/test";

test("renaming and dragging preserve the active shell and its close target", async () => {
  const app = await open("./src/testing/app-entry.tsx", { width: 1440, height: 900, platform: "windows" });
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => app.texts().join("\n").includes("Attention shell"));
  await app.waitUntil(() => app.texts().join("\n").includes("Attention shell"));
  await app.press("id:toggle-right");
  await app.press("id:right-tab-terminal");
  await app.press("id:terminal-open");
  await app.waitFor("id:terminal-view");
  await app.press("id:terminal-new");
  await app.waitFor("id:terminal-session-1");
  await app.press("id:terminal-rename");
  await app.type("id:terminal-rename-input", "QA7");
  await app.submit("id:terminal-rename-input");
  await app.waitFor("id:terminal-rename-input", { state: "gone" });
  await app.waitUntil(() => app.texts().some((text) => text.includes("QA7")));
  await app.drag("id:terminal-session-1", "id:terminal-session-0");
  await app.waitUntil(() => {
    const labels = app.texts().join("\n");
    return labels.includes("QA7") && labels.indexOf("QA7") < labels.indexOf("Shell 1");
  });
  await app.press("id:terminal-close");
  await app.press("id:terminal-close-confirm");
  await app.waitFor("id:terminal-session-1", { state: "gone" });
  await app.waitFor("Shell 1");
});
