import { mount } from "nsh";
import { setLocale } from "nsh/i18n";
import { initialPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";

setLocale("zh-CN");

/** Test entry: local daemon start fails, so no daemon is attached. */
function App() {
  return (
    <FoveaRoot
      prefs={initialPrefs()}
      connect={() => fakeTransport}
      connectLocalDaemon={() => Promise.resolve(null)}
    />
  );
}

mount(App);
