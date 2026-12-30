import { mount, Storage } from "nsh";
import { setLocale } from "nsh/i18n";
import { defaultPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";
import type { LocalDaemonChild } from "../local-daemon";

setLocale("zh-CN");

const LOCAL_URL = "ws://127.0.0.1:47831/ws";
const LOCAL_TOKEN = "t".repeat(64);

/** Test entry: records local daemon stops so explicit exit can be verified. */
function App() {
  let stops = 0;
  return (
    <FoveaRoot
      prefs={defaultPrefs()}
      connect={() => fakeTransport}
      connectLocalDaemon={() => {
        let exit: ((info?: { code?: number | null }) => void) | null = null;
        const child: LocalDaemonChild = {
          on(event, handler) {
            if (event === "exit") exit = handler as (info?: { code?: number | null }) => void;
            return child;
          },
          kill() {
            stops += 1;
            void Storage.setItem("test.daemonStops", String(stops)).then(() => {
              exit?.({ code: 0 });
            });
          },
        };
        return Promise.resolve({ url: LOCAL_URL, token: LOCAL_TOKEN, child });
      }}
    />
  );
}

mount(App);
