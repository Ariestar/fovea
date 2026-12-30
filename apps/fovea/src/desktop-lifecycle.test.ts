import { expect, test } from "nsh/test";
import { installDesktopLifecycle } from "./desktop-lifecycle";
import type {
  DesktopLifecycleOptions,
  LifecycleApplication,
  LifecycleTray,
  LifecycleWindow,
} from "./desktop-lifecycle";
import type { CloseReason, TrayOptions } from "nsh/desktop";

function fakeWindow() {
  const listeners: ((event: { reason: CloseReason }) => void)[] = [];
  const calls = { hide: 0, show: 0, focus: 0 };
  const attributes: { closeOnPress?: boolean }[] = [];
  const window: LifecycleWindow = {
    set: (next) => {
      attributes.push(next);
    },
    hide: () => {
      calls.hide += 1;
    },
    show: () => {
      calls.show += 1;
    },
    focus: () => {
      calls.focus += 1;
    },
    on: (_event, listener) => {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  return {
    window,
    calls,
    attributes,
    listeners: () => listeners.length,
    closePress: (reason: CloseReason = "closeButton") => {
      for (const listener of [...listeners]) listener({ reason });
    },
  };
}

function fakeApplication() {
  const listeners: Record<string, (() => void | Promise<void>)[]> = {};
  const calls = { quit: 0 };
  const application: LifecycleApplication = {
    quit: () => {
      calls.quit += 1;
    },
    on: ((event: "quit" | "quitRequest" | "reopen", listener: () => void | Promise<void>) => {
      const list = listeners[event] ?? (listeners[event] = []);
      list.push(listener);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    }) as unknown as LifecycleApplication["on"],
  };
  return {
    application,
    calls,
    listenerCount: (event: "quit" | "quitRequest" | "reopen") => (listeners[event] ?? []).length,
    emit: (event: "quit" | "quitRequest" | "reopen") => {
      for (const listener of [...(listeners[event] ?? [])]) void listener();
    },
  };
}

function fakeTray() {
  const sets: (TrayOptions | null)[] = [];
  const tray: LifecycleTray = {
    set: (options) => {
      sets.push(options);
    },
  };
  return { tray, sets };
}

function trayMenu(options: TrayOptions | null | undefined) {
  return (options?.menu ?? []).filter(Boolean) as unknown as {
    label?: string;
    type?: string;
    onSelect?: () => void;
  }[];
}

function baseOptions(overrides: Partial<DesktopLifecycleOptions>): DesktopLifecycleOptions {
  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  return {
    window: win.window,
    application: app.application,
    tray: tr.tray,
    icon: "fovea.svg",
    labels: () => ({ tooltip: "Fovea", show: "Show Fovea", quit: "Quit Fovea" }),
    ownsLocalDaemon: true,
    canBackground: () => true,
    stopLocalDaemon: () => {},
    ...overrides,
  };
}

test("window close hides while the daemon is attached; reopen shows the window", () => {
  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  const controller = installDesktopLifecycle({
    ...baseOptions({}),
    window: win.window,
    application: app.application,
    tray: tr.tray,
  });

  expect(tr.sets).toHaveLength(1);
  expect(win.attributes).toEqual([{ closeOnPress: false }]);
  expect(tr.sets[0]?.tooltip).toBe("Fovea");
  expect(trayMenu(tr.sets[0]).map((item) => item.label ?? item.type)).toEqual([
    "Show Fovea",
    "separator",
    "Quit Fovea",
  ]);

  win.closePress();
  expect(win.calls.hide).toBe(1);
  expect(win.calls.show).toBe(0);
  expect(app.calls.quit).toBe(0);

  app.emit("reopen");
  expect(win.calls.show).toBe(1);
  expect(win.calls.focus).toBe(1);

  trayMenu(tr.sets[tr.sets.length - 1])[0].onSelect?.();
  expect(win.calls.show).toBe(2);
  expect(win.calls.focus).toBe(2);
  tr.sets[tr.sets.length - 1]?.onClick?.({ bounds: null });
  expect(win.calls.show).toBe(3);

  controller.dispose();
  expect(tr.sets[tr.sets.length - 1]).toBeNull();
  expect(win.listeners()).toBe(0);
  expect(app.listenerCount("quit")).toBe(0);
  expect(app.listenerCount("quitRequest")).toBe(0);
  expect(app.listenerCount("reopen")).toBe(0);
});

test("explicit quit stops the owned daemon before quitting", async () => {
  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stops = 0;
  const controller = installDesktopLifecycle({
    ...baseOptions({}),
    window: win.window,
    application: app.application,
    tray: tr.tray,
    stopLocalDaemon: () => {
      stops += 1;
      return held;
    },
  });

  const quit = controller.requestQuit();
  expect(stops).toBe(1);
  expect(app.calls.quit).toBe(0);
  expect(controller.requestQuit()).toBe(quit);

  release();
  await quit;
  expect(app.calls.quit).toBe(1);
  expect(stops).toBe(1);
});

test("tray Quit and quit requests both stop the daemon and quit", async () => {
  for (const via of ["tray", "request"] as const) {
    const win = fakeWindow();
    const app = fakeApplication();
    const tr = fakeTray();
    let stops = 0;
    installDesktopLifecycle({
      ...baseOptions({}),
      window: win.window,
      application: app.application,
      tray: tr.tray,
      stopLocalDaemon: () => {
        stops += 1;
      },
    });
    if (via === "tray") {
      trayMenu(tr.sets[0])[2].onSelect?.();
    } else {
      app.emit("quitRequest");
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(stops).toBe(1);
    expect(app.calls.quit).toBe(1);
  }
});

test("window close exits when the daemon is not attached or the system closes it", async () => {
  const unattached = fakeWindow();
  const unattachedApp = fakeApplication();
  let unattachedStops = 0;
  installDesktopLifecycle({
    ...baseOptions({}),
    window: unattached.window,
    application: unattachedApp.application,
    tray: fakeTray().tray,
    canBackground: () => false,
    stopLocalDaemon: () => {
      unattachedStops += 1;
    },
  });
  unattached.closePress();
  await Promise.resolve();
  await Promise.resolve();
  expect(unattached.calls.hide).toBe(0);
  expect(unattachedStops).toBe(1);
  expect(unattachedApp.calls.quit).toBe(1);

  const system = fakeWindow();
  const systemApp = fakeApplication();
  let systemStops = 0;
  installDesktopLifecycle({
    ...baseOptions({}),
    window: system.window,
    application: systemApp.application,
    tray: fakeTray().tray,
    stopLocalDaemon: () => {
      systemStops += 1;
    },
  });
  system.closePress("system");
  await Promise.resolve();
  await Promise.resolve();
  expect(system.calls.hide).toBe(0);
  expect(systemStops).toBe(1);
  expect(systemApp.calls.quit).toBe(1);
});

test("without an owned local daemon there is no tray and window close quits", async () => {
  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  let stops = 0;
  installDesktopLifecycle({
    ...baseOptions({}),
    window: win.window,
    application: app.application,
    tray: tr.tray,
    ownsLocalDaemon: false,
    stopLocalDaemon: () => {
      stops += 1;
    },
  });
  expect(tr.sets).toHaveLength(0);
  win.closePress();
  await Promise.resolve();
  await Promise.resolve();
  expect(win.calls.hide).toBe(0);
  expect(stops).toBe(1);
  expect(app.calls.quit).toBe(1);
});

test("app quit cleanup stops the owned daemon without requesting quit again", () => {
  const win = fakeWindow();
  const app = fakeApplication();
  let stops = 0;
  installDesktopLifecycle({
    ...baseOptions({}),
    window: win.window,
    application: app.application,
    tray: fakeTray().tray,
    stopLocalDaemon: () => {
      stops += 1;
    },
  });
  app.emit("quit");
  expect(stops).toBe(1);
  expect(app.calls.quit).toBe(0);
});

test("explicit quit still quits when stopping the daemon fails", async () => {
  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  let stops = 0;
  let reported = 0;
  const originalError = console.error;
  console.error = () => {
    reported += 1;
  };
  try {
    const controller = installDesktopLifecycle({
      ...baseOptions({}),
      window: win.window,
      application: app.application,
      tray: tr.tray,
      stopLocalDaemon: () => {
        stops += 1;
        throw new Error("stop failed");
      },
    });
    await controller.requestQuit();
  } finally {
    console.error = originalError;
  }
  expect(stops).toBe(1);
  expect(reported).toBe(1);
  expect(app.calls.quit).toBe(1);
});

test("tray menu reads current labels when it opens", () => {  const win = fakeWindow();
  const app = fakeApplication();
  const tr = fakeTray();
  let show = "Show Fovea";
  installDesktopLifecycle({
    ...baseOptions({}),
    window: win.window,
    application: app.application,
    tray: tr.tray,
    labels: () => ({ tooltip: "Tooltip", show, quit: "Quit Fovea" }),
  });
  show = "显示 Fovea";
  tr.sets[tr.sets.length - 1]?.onMenuOpen?.();
  expect(trayMenu(tr.sets[tr.sets.length - 1])[0].label).toBe("显示 Fovea");
});
