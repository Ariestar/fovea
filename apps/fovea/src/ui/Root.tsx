import { nativeTheme } from "../theme";
import { effect, setColorScheme, setTheme } from "nsh";
import { FoveaStore } from "../store";
import type { UiPrefs } from "../persistence";
import type { TransportConfig, TransportLike } from "../protocol";
import { Shell } from "./Shell";
import { lastLocalDaemonError, startLocalDaemon } from "../local-daemon";
import type { LocalDaemonHandle } from "../local-daemon";
import { t } from "nsh/i18n";
import { currentWindow } from "nsh/desktop";
import { flushPrefs } from "../persistence";

export function FoveaRoot(props: {
  prefs: UiPrefs;
  connect: (config: TransportConfig) => TransportLike;
  /** Test entries disable local daemon auto-start. */
  autoStartLocalDaemon?: boolean;
  /** Test seam: replaces the spawned local daemon with an in-process one. */
  connectLocalDaemon?: () => Promise<LocalDaemonHandle | null>;
}) {
  const store = new FoveaStore({ connect: props.connect, prefs: props.prefs });
  const autoStart = props.autoStartLocalDaemon !== false;
  if (autoStart && store.localDaemon().state === "idle") {
    store.localDaemon.set({ state: "starting", detail: null });
  }
  let autoStarted = false;
  effect(() => {
    if (autoStarted || !autoStart) return;
    autoStarted = true;
    let disposed = false;
    let failures = 0;
    let inFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let childRef: { on?: (event: string, handler: () => void) => void; kill?: () => void } | null = null;
    const retryDelay = () => Math.min(8000, 1000 * 2 ** Math.min(failures, 3));
    const scheduleRetry = (delay: number) => {
      if (disposed || retryTimer !== undefined) return;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connectLocal();
      }, delay) as unknown as ReturnType<typeof setTimeout>;
    };
    const connectLocal = async () => {
      if (disposed || inFlight) return;
      if (store.connection() === "online" || store.connection() === "connecting") return;
      inFlight = true;
      store.localDaemon.set({ state: "starting", detail: failures > 0 ? lastLocalDaemonError() : null });
      const local = await (props.connectLocalDaemon ?? startLocalDaemon)();
      if (disposed) {
        inFlight = false;
        try {
          (local?.child as { kill?: () => void } | undefined)?.kill?.();
        } catch {
          // Already gone.
        }
        return;
      }
      if (store.connection() === "online" || store.connection() === "connecting") {
        inFlight = false;
        if (local) {
          try {
            (local.child as { kill?: () => void }).kill?.();
          } catch {
            // Already gone.
          }
        }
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
      inFlight = false;
      if (!connected) {
        try {
          (local.child as { kill?: () => void }).kill?.();
        } catch {
          // Already gone.
        }
        failures += 1;
        store.localDaemon.set({
          state: "failed",
          detail: store.connectionError() ?? t("daemon.error.connect"),
        });
        scheduleRetry(retryDelay());
        return;
      }
      failures = 0;
      store.localDaemon.set({ state: "online", detail: null });
      const child = local.child as { on?: (event: string, handler: () => void) => void; kill?: () => void };
      childRef = child;
      child.on?.("exit", () => {
        if (disposed || store.localDaemon().state !== "online") return;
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
      try {
        childRef?.kill?.();
      } catch {
        // Already exited.
      }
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
  effect(() => { setTheme(nativeTheme(store.styles())); });
  effect(() => {
    setColorScheme(store.theme());
  });
  return <Shell store={store} />;
}
