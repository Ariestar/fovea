import { nativeTheme } from "../theme";
import { effect, setColorScheme, setTheme, untracked } from "nsh";
import { FoveaStore } from "../store";
import type { UiPrefs } from "../persistence";
import type { TransportConfig, TransportLike } from "../protocol";
import { Shell } from "./Shell";
import {
  killLocalDaemonChild,
  lastLocalDaemonError,
  startLocalDaemon,
  stopLocalDaemon,
} from "../local-daemon";
import type { LocalDaemonChild, LocalDaemonHandle } from "../local-daemon";
import { installDesktopLifecycle } from "../desktop-lifecycle";
import { t } from "nsh/i18n";
import { Application, currentWindow, isAvailable as desktopAvailable, Tray } from "nsh/desktop";
import { flushPrefs } from "../persistence";
import foveaIcon from "./icons/fovea.svg";

export function FoveaRoot(props: {
  prefs: UiPrefs;
  connect: (config: TransportConfig) => TransportLike;
  /** Test entries disable local daemon auto-start. */
  autoStartLocalDaemon?: boolean;
  /** Test seam: replaces the spawned local daemon with an in-process one. */
  connectLocalDaemon?: (onSpawn?: (child: LocalDaemonChild) => void) => Promise<LocalDaemonHandle | null>;
}) {
  const store = new FoveaStore({ connect: props.connect, prefs: props.prefs });
  const autoStart = props.autoStartLocalDaemon !== false;
  if (autoStart && store.localDaemon().state === "idle") {
    store.localDaemon.set({ state: "starting", detail: null });
  }
  let localHandle: LocalDaemonHandle | null = null;
  let pendingChild: LocalDaemonChild | null = null;
  let shuttingDown = false;
  const stopOwnedLocalDaemon = (): Promise<void> => {
    shuttingDown = true;
    const pending = pendingChild;
    pendingChild = null;
    if (pending) killLocalDaemonChild(pending);
    const handle = localHandle;
    localHandle = null;
    return stopLocalDaemon(handle);
  };
  let autoStarted = false;
  effect(() => {
    if (autoStarted || !autoStart) return;
    autoStarted = true;
    let disposed = false;
    let failures = 0;
    let inFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const retryDelay = () => Math.min(8000, 1000 * 2 ** Math.min(failures, 3));
    const scheduleRetry = (delay: number) => {
      if (disposed || shuttingDown || retryTimer !== undefined) return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connectLocal();
      }, delay) as unknown as ReturnType<typeof setTimeout>;
    };
    const connectLocal = async () => {
      if (disposed || shuttingDown || inFlight) return;
      if (store.connection() === "online" || store.connection() === "connecting") return;
      inFlight = true;
      store.localDaemon.set({ state: "starting", detail: failures > 0 ? lastLocalDaemonError() : null });
      const local = await (props.connectLocalDaemon ?? startLocalDaemon)((child) => {
        if (disposed || shuttingDown) {
          killLocalDaemonChild(child);
          return;
        }
        pendingChild = child;
      });
      if (disposed || shuttingDown) {
        inFlight = false;
        pendingChild = null;
        if (local) void stopLocalDaemon(local);
        return;
      }
      pendingChild = null;
      if (store.connection() === "online" || store.connection() === "connecting") {
        inFlight = false;
        if (local) void stopLocalDaemon(local);
        return;
      }
      if (!local) {
        inFlight = false;
        failures += 1;
        store.localDaemon.set({
          state: "failed",
          detail: lastLocalDaemonError() ?? t("daemon.error.notFound"),
        });
        scheduleRetry(retryDelay());
        return;
      }
      const connected = await store.connect(local.url, local.token);
      if (disposed || shuttingDown) {
        inFlight = false;
        void stopLocalDaemon(local);
        return;
      }
      inFlight = false;
      if (!connected) {
        void stopLocalDaemon(local);
        failures += 1;
        store.localDaemon.set({
          state: "failed",
          detail: store.connectionError() ?? t("daemon.error.connect"),
        });
        scheduleRetry(retryDelay());
        return;
      }
      localHandle = local;
      failures = 0;
      store.localDaemon.set({ state: "online", detail: null });
      local.child.on?.("exit", () => {
        if (disposed || shuttingDown || store.localDaemon().state !== "online") return;
        if (localHandle === local) localHandle = null;
        // Stop the socket reconnect loop against the dead local port before launching a replacement.
        store.disconnect();
        store.localDaemon.set({ state: "starting", detail: t("daemon.error.restarting") });
        scheduleRetry(400);
      });
    };
    // Defer so the effect does not track connection state reads and clean up
    // the daemon child when the connection starts.
    void (async () => {
      await Promise.resolve();
      await connectLocal();
    })();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      const pending = pendingChild;
      pendingChild = null;
      if (pending) killLocalDaemonChild(pending);
      const handle = localHandle;
      localHandle = null;
      void stopLocalDaemon(handle);
    };
  });
  effect(() => {
    const win = currentWindow();
    if (!win) return;
    const persistNow = () => {
      void flushPrefs(store.snapshotPrefs());
    };
    const stopPress = win.on("closePress", persistNow);
    const stopClose = win.on("close", persistNow);
    return () => {
      stopPress();
      stopClose();
    };
  });
  effect(() => {
    if (!desktopAvailable) return;
    const win = currentWindow();
    if (!win) return;
    const lifecycle = installDesktopLifecycle({
      window: win,
      application: Application,
      tray: Tray,
      icon: foveaIcon,
      labels: () =>
        untracked(() => ({
          tooltip: t("tray.tooltip"),
          show: t("tray.show"),
          quit: t("tray.quit"),
        })),
      ownsLocalDaemon: autoStart,
      canBackground: () => store.localDaemon().state === "online",
      stopLocalDaemon: stopOwnedLocalDaemon,
    });
    return () => lifecycle.dispose();
  });
  effect(() => { setTheme(nativeTheme(store.styles())); });
  effect(() => {
    setColorScheme(store.theme());
  });
  return <Shell store={store} />;
}
