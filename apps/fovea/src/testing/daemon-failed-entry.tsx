import { mount } from "nsh";
import { setLocale } from "nsh/i18n";
import { defaultPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";

setLocale("zh-CN");

/** Test entry: local daemon start fails, so no daemon is attached. */
function App() {
  return (
    <FoveaRoot
      prefs={defaultPrefs()}
      connect={() => fakeTransport}
      connectLocalDaemon={() => Promise.resolve(null)}
    />
  );
}

mount(App);
