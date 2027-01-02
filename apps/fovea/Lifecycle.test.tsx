import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const ENTRY = "./src/testing/app-entry.tsx";
const FAILED = "./src/testing/daemon-failed-entry.tsx";
const LIFECYCLE = "./src/testing/lifecycle-entry.tsx";
const OFFLINE = "./src/testing/offline-entry.tsx";

function supportsLifecycleAssertions(app: App): boolean {
  try {
    app.quit();
    return true;
  } catch (error) {
    if (String(error).includes("unsupported here")) return false;
    throw error;
  }
}

function joined(app: App): string {
  return app.texts().join("\n");
}

test("closing the window with the local daemon attached hides to background and reopening restores it", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  expect(app.window("main").state()?.visible).toBe(true);

  await app.window("main").pressClose();
  expect(app.window("main").state()?.visible).toBe(false);
  expect(app.windowIds()).toContain("main");
  const canReadQuit = supportsLifecycleAssertions(app);
  if (!canReadQuit) return;
  expect(app.quit()).toBe(false);

  await app.reopen();
  expect(app.window("main").state()?.visible).toBe(true);
  expect(app.quit()).toBe(false);
  await app.waitUntil(() => joined(app).includes("Attention shell"));

  await app.quitRequest();
  expect(app.quit()).toBe(true);
});

test("explicit quit request exits the app with the local daemon running", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  if (!supportsLifecycleAssertions(app)) return;
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  await app.quitRequest();
  expect(app.quit()).toBe(true);
});

test("explicit quit stops the owned daemon before exiting", async () => {
  const app = await open(LIFECYCLE, { width: 1200, height: 840, platform: "windows" });
  if (!supportsLifecycleAssertions(app)) return;
  await app.waitFor("id:project-chip");
  await app.waitUntil(() => joined(app).includes("Attention shell"));
  expect(app.storage()["test.daemonStops"]).toBeUndefined();
  await app.window("main").pressClose();
  expect(app.quit()).toBe(false);
  expect(app.storage()["test.daemonStops"]).toBeUndefined();
  await app.quitRequest();
  expect(app.quit()).toBe(true);
  expect(app.storage()["test.daemonStops"]).toBe("1");
});

test("closing the window without an attached local daemon exits instead of hiding", async () => {
  const app = await open(OFFLINE, { width: 1200, height: 840, platform: "windows" });
  if (!supportsLifecycleAssertions(app)) return;
  await app.waitFor("id:composer");
  await app.window("main").pressClose();
  expect(app.quit()).toBe(true);
});

test("closing the window while the local daemon failed exits instead of hiding", async () => {
  const app = await open(FAILED, { width: 1200, height: 840, platform: "windows" });
  if (!supportsLifecycleAssertions(app)) return;
  await app.waitFor("id:connection");
  await app.window("main").pressClose();
  expect(app.quit()).toBe(true);
});
