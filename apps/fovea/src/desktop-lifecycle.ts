import type { CloseReason, MenuItem, TrayOptions } from "nsh/desktop";

/** The parts of NSH's WindowRef this lifecycle drives. */
export interface LifecycleWindow {
  set(attributes: { closeOnPress: boolean }): void;
  hide(): void;
  show(): void;
  focus(): void;
  on(event: "closePress", listener: (event: { reason: CloseReason }) => void): () => void;
}

/** The parts of NSH's Application this lifecycle drives. */
export interface LifecycleApplication {
  quit(): void;
  on(event: "quit", listener: () => void | Promise<void>): () => void;
  on(event: "quitRequest", listener: () => void | Promise<void>): () => void;
  on(event: "reopen", listener: () => void | Promise<void>): () => void;
}

/** The parts of NSH's Tray this lifecycle drives. */
export interface LifecycleTray {
  set(options: TrayOptions | null): void;
}

export interface TrayLabels {
  tooltip: string;
  show: string;
  quit: string;
}

export interface DesktopLifecycleOptions {
  window: LifecycleWindow;
  application: LifecycleApplication;
  tray: LifecycleTray;
  icon: TrayOptions["icon"];
  /** Read when the tray is set and again before its menu opens, following the app language. */
  labels: () => TrayLabels;
  /** App-owned local daemon mode: the daemon follows explicit app exit, not window visibility. */
  ownsLocalDaemon: boolean;
  /** True only while a local daemon is attached and should survive a window close. */
  canBackground: () => boolean;
  /** Stops the owned local daemon before exit; idempotent, never rejects. */
  stopLocalDaemon: () => void | Promise<void>;
}

export interface DesktopLifecycleController {
  showWindow(): void;
  requestQuit(): Promise<void>;
  dispose(): void;
}

/**
 * Desktop lifecycle policy for the app-owned local daemon:
 *
 * - Closing the window hides it to the tray while the local daemon is attached,
 *   so active runs continue without persisting credentials or detaching a daemon.
 * - Without an attached local daemon, closing the window exits the app instead
 *   of leaving a hidden process behind.
 * - Explicit exit (tray Quit, Quit request, system close) stops an embedded daemon when present; persistent daemons keep running,
 *   waits briefly for it to exit when owned, then quits the app; persistent daemons stay alive.
 * - Reopen (second launch or Dock/Finder) shows the existing hidden window.
 */
export function installDesktopLifecycle(options: DesktopLifecycleOptions): DesktopLifecycleController {
  const { window, application, tray } = options;
  const cleanups: (() => void)[] = [];
  let disposed = false;
  let quitting = false;
  let quitPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;

  const stopOwnedDaemon = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    try {
      stopPromise = Promise.resolve(options.stopLocalDaemon());
    } catch (error) {
      stopPromise = Promise.reject(error);
    }
    return stopPromise;
  };

  const reportStopFailure = (error: unknown) => {
    console.error("fovea: failed to stop the local daemon", error);
  };

  const showWindow = () => {
    if (disposed || quitting) return;
    window.show();
    window.focus();
  };

  const requestQuit = (): Promise<void> => {
    if (quitPromise) return quitPromise;
    if (disposed) return Promise.resolve();
    quitting = true;
    quitPromise = stopOwnedDaemon().then(
      () => {
        application.quit();
      },
      (error: unknown) => {
        reportStopFailure(error);
        application.quit();
      },
    );
    return quitPromise;
  };

  const setTray = () => {
    if (!options.ownsLocalDaemon || disposed) return;
    const labels = options.labels();
    const menu: MenuItem[] = [
      { label: labels.show, onSelect: () => showWindow() },
      { type: "separator" },
      {
        label: labels.quit,
        onSelect: () => {
          void requestQuit();
        },
      },
    ];
    tray.set({
      icon: options.icon,
      tooltip: labels.tooltip,
      onClick: () => showWindow(),
      onMenuOpen: () => setTray(),
      menu,
    });
  };

  window.set({ closeOnPress: false });

  cleanups.push(
    window.on("closePress", ({ reason }) => {
      if (disposed || quitting) return;
      if (options.ownsLocalDaemon && options.canBackground() && reason !== "system") {
        window.hide();
        return;
      }
      void requestQuit();
    }),
  );

  cleanups.push(
    application.on("reopen", () => {
      showWindow();
    }),
  );

  cleanups.push(
    application.on("quitRequest", () => {
      void requestQuit();
    }),
  );

  cleanups.push(
    application.on("quit", () => {
      quitting = true;
      void stopOwnedDaemon().catch(reportStopFailure);
    }),
  );

  if (options.ownsLocalDaemon) setTray();

  return {
    showWindow,
    requestQuit,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (options.ownsLocalDaemon) tray.set(null);
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}
