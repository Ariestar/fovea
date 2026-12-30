import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { cssEasing, motionSpec, motionTokens, motionTravel } from "./src/ui/motion";

const ENTRY = "./src/testing/offline-entry.tsx";

function joined(app: App): string {
  return app.texts().join("\n");
}

test("motion tokens keep a small ordered duration scale and shared curves", () => {
  expect(motionTokens.duration.instant).toBe(100);
  expect(motionTokens.duration.fast).toBe(140);
  expect(motionTokens.duration.normal).toBe(180);
  expect(motionTokens.duration.emphasized).toBe(240);
  expect(motionTokens.duration.instant).toBeLessThan(motionTokens.duration.fast);
  expect(motionTokens.duration.fast).toBeLessThan(motionTokens.duration.normal);
  expect(motionTokens.duration.normal).toBeLessThan(motionTokens.duration.emphasized);

  const rise = motionSpec("rise", "fast", true);
  expect(rise.duration).toBe(motionTokens.duration.fast);
  expect(rise.easing).toEqual(motionTokens.easing.enter);

  const exit = motionSpec("fromRight", "fast", false);
  expect(exit.duration).toBe(motionTokens.duration.fast);
  expect(exit.spring).toEqual(motionTokens.spring.exit);

  // Both axes share one travel, timing and spring; only the channel and sign differ.
  for (const intent of ["rise", "drop", "fromLeft", "fromRight"] as const) {
    const enter = motionSpec(intent, "fast", true);
    const leave = motionSpec(intent, "fast", false);
    expect(enter.duration).toBe(motionTokens.duration.fast);
    expect(enter.easing).toEqual(motionTokens.easing.enter);
    expect(leave.spring).toEqual(motionTokens.spring.exit);
    const channel = intent === "rise" || intent === "drop" ? "translateY" : "translateX";
    const enterFrames = enter.keyframes as Record<string, number[]>;
    const leaveFrames = leave.keyframes as Record<string, number[]>;
    expect(enterFrames[channel]?.[1]).toBe(0);
    expect(Math.abs(Number(enterFrames[channel]?.[0]))).toBe(motionTravel);
    expect(Math.abs(Number(leaveFrames[channel]?.[1]))).toBe(motionTravel);
  }

  const fadeExit = motionSpec("fade", "instant", false);
  expect(fadeExit.duration).toBe(motionTokens.duration.instant);
  expect(fadeExit.easing).toEqual(motionTokens.easing.exit);

  expect(cssEasing("standard")).toBe("cubic-bezier(0.2, 0, 0, 1)");
  expect(motionTokens.spring.exit.stiffness).toBeGreaterThan(0);
  expect(motionTokens.spring.exit.damping).toBeGreaterThan(0);
});

test("exit keeps the panel mounted through its motion, and reduced motion skips the wait", async () => {
  const animated = await open(ENTRY, { width: 1200, height: 840, platform: "windows", clock: {} });
  await animated.waitFor("id:composer");
  const animatedClock = animated.clock;
  if (!animatedClock) throw new Error("expected a manual clock");
  animatedClock.pause();
  await animated.waitFor("id:sidebar-panel");
  await animatedClock.runFor(300);
  expect(animated.shows("id:sidebar-panel")).toBe(true);

  await animated.press("id:toggle-sidebar");
  // The view stays through the native spring exit motion until the clock advances.
  expect(animated.shows("id:sidebar-panel")).toBe(true);
  await animatedClock.runFor(300);
  await animated.waitFor("id:sidebar-panel", { state: "gone" });

  const reduced = await open(ENTRY, {
    width: 1200,
    height: 840,
    platform: "windows",
    clock: {},
    reducedMotion: true,
  });
  await reduced.waitFor("id:composer");
  const reducedClock = reduced.clock;
  if (!reducedClock) throw new Error("expected a manual clock");
  reducedClock.pause();

  await reduced.press("id:toggle-sidebar");
  expect(reduced.shows("id:sidebar-panel")).toBe(false);
  await reduced.press("id:toggle-sidebar");
  expect(reduced.shows("id:sidebar-panel")).toBe(true);
  expect(reduced.viewStyle("id:sidebar-panel")?.opacity).toBe(1);
});

test("crossing the compact breakpoint snaps desktop panels even during an exit", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows", clock: {} });
  await app.waitFor("id:composer");
  const clock = app.clock;
  if (!clock) throw new Error("expected a manual clock");
  clock.pause();
  await clock.runFor(300);
  await app.setViewport(899, 840);
  expect(app.shows("id:sidebar-panel")).toBe(false);
  await app.setViewport(900, 840);
  expect(app.viewStyle("id:sidebar-panel")?.opacity).toBe(1);
  await app.press("id:toggle-sidebar");
  await clock.runFor(32);
  await app.setViewport(899, 840);
  expect(app.shows("id:sidebar-panel")).toBe(false);
  await app.setViewport(1200, 840);
  expect(app.shows("id:sidebar-panel")).toBe(false);
});

test("Parked list expands, returns a thought to the composer and removes it", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:composer");

  await app.type("id:composer", "离线记下的想法");
  await app.press("id:send");
  await app.waitFor("id:parked-list");
  expect(app.texts("id:parked-toggle").join("")).toContain("Parked");
  expect(joined(app)).toContain("离线记下的想法");

  await app.press("id:parked-toggle");
  await app.waitFor("id:parked-list", { state: "gone" });
  await app.press("id:parked-toggle");
  await app.waitFor("id:parked-list");

  await app.press("id:parked-use");
  await app.waitUntil(() => app.value("id:composer") === "离线记下的想法");
  await app.waitFor("id:parked-list", { state: "gone" });

  await app.type("id:composer", "要删除的想法");
  await app.press("id:send");
  await app.waitFor("id:parked-list");
  await app.press("id:parked-remove");
  await app.waitFor("id:parked-list", { state: "gone" });
  await app.waitUntil(() => !joined(app).includes("要删除的想法"));
});

test("Contemplate uses the prototype wording and its notes can be parked", async () => {
  const app = await open(ENTRY, { width: 1200, height: 840, platform: "windows" });
  await app.waitFor("id:open-think");
  expect(app.texts("id:open-think").join("")).toContain("Contemplate");
  expect(app.texts("id:top-stash").join("")).toContain("Park a thought");

  await app.press("id:top-stash");
  await app.waitFor("id:park-input");
  expect(joined(app)).toContain("Park a thought");
  expect(joined(app)).toContain("Nothing parked yet.");
  await app.keyboard.press("escape");
  await app.waitFor("id:park-input", { state: "gone" });

  await app.press("id:open-think");
  await app.waitFor("id:think-input");
  expect(joined(app)).toContain("Contemplate");
  await app.type("id:think-input", "写下来的一句话");
  await app.press("text:记下");
  await app.waitFor("id:think-park");
  await app.press("id:think-park");
  await app.keyboard.press("escape");
  await app.waitFor("id:think-input", { state: "gone" });
  await app.waitUntil(() => {
    const text = joined(app);
    return text.includes("写下来的一句话") && text.includes("Parked");
  });

  await app.press("id:top-stash");
  await app.waitFor("id:park-input");
  expect(joined(app)).toContain("Park a thought");
  expect(joined(app)).toContain("Parked");
});
