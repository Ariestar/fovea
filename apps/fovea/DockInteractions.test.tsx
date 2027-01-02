import { expect, open, test } from "nsh/test";
import type { App, LayoutTreeNode } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";

function findTestIds(node: LayoutTreeNode, prefix: string, out: string[] = []): string[] {
  if (node.testID?.startsWith(prefix)) out.push(node.testID);
  for (const child of node.children) findTestIds(child, prefix, out);
  return out;
}

function joined(app: App): string {
  return app.texts().join("\n");
}

async function connect(app: App): Promise<void> {
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
}

test("middle-click closes a dock tab and Mod+Shift+T restores it", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-git");
  await app.press("id:right-tab-git");
  await app.press("id:right-tab-git", { button: "middle" });
  await app.waitFor("id:right-tab-git", { state: "gone" });
  await app.keyboard.press("mod+shift+t");
  await app.waitFor("id:right-tab-git");
  expect(app.accessibility("id:right-tab-git")?.selected).toBe(true);
});

test("Mod+W closes an emptied split pane and Mod+Shift+T restores it", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-drop-bottom-dock-main");
  await app.drag("id:right-tab-terminal", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  await app.keyboard.press("mod+w");
  await app.waitFor("id:workspace-dock");
  await app.waitFor("id:right-tab-terminal", { state: "gone" });
  await app.keyboard.press("mod+shift+t");
  await app.waitFor("id:workspace-dock-split");
  await app.waitFor("id:right-tab-terminal");
});

test("double-click maximizes a dock tab", async () => {
  const app = await open(ENTRY, { width: 1280, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:right-tab-files");
  await app.press("id:right-tab-files");
  await app.press("id:right-tab-files");
  await app.waitFor("id:dock-maximized-page");
  await app.press("id:dock-maximize-close");
  await app.waitFor("id:dock-maximized-page", { state: "gone" });
});

test("follow and pin stay independent for each dock pane", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", reducedMotion: true });
  await connect(app);
  await app.press("id:toggle-right");
  await app.waitFor("id:dock-drop-bottom-dock-main");
  await app.drag("id:right-tab-git", "id:dock-drop-bottom-dock-main");
  await app.waitFor("id:workspace-dock-split");
  const buttons = app.layoutTree().flatMap((root) => findTestIds(root, "dock-follow-dock-leaf-"));
  expect(buttons.length).toBe(1);
  const buttonId = buttons[0];
  const leafId = buttonId.slice("dock-follow-".length);
  const labelId = `dock-follow-label-${leafId}`;
  await app.press(`id:${buttonId}`);
  await app.waitUntil(() => app.texts(`id:${labelId}`).join("").includes("已固定"));
  expect(app.texts("id:right-follow-label").join("")).toContain("跟随");
});
