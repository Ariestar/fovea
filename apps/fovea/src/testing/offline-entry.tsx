import { mount } from "nsh";
import { setLocale } from "nsh/i18n";
import { initialPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";

// Tests pin a deterministic language instead of depending on the host locale.
setLocale("zh-CN");

/** Test entry for offline and local-only states; no socket and no auto-connect. */
function App() {
  return (
    <FoveaRoot
      prefs={initialPrefs()}
      connect={() => fakeTransport}
      autoStartLocalDaemon={false}
    />
  );
}

mount(App);
