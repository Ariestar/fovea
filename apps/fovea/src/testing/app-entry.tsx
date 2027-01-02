import { mount } from "nsh";
import { setLocale } from "nsh/i18n";
import { initialPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";

// Tests pin a deterministic language instead of depending on the host locale.
setLocale("zh-CN");

const LOCAL_URL = "ws://127.0.0.1:47831/ws";
const LOCAL_TOKEN = "t".repeat(64);

/** Test entry: the real auto-connect path through an in-process fake daemon. */
function App() {
  return (
    <FoveaRoot
      prefs={initialPrefs()}
      connect={() => fakeTransport}
      connectLocalDaemon={() =>
        Promise.resolve({ url: LOCAL_URL, token: LOCAL_TOKEN, child: {} })
      }
    />
  );
}

mount(App);
