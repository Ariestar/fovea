import { mount } from "nsh";
import { defaultPrefs } from "../persistence";
import { FoveaRoot } from "../ui/Root";
import { fakeTransport } from "./fake-transport";

/** Test entry: the real screens, an in-process transport, no socket. */
function App() {
  return <FoveaRoot prefs={defaultPrefs()} connect={() => fakeTransport} />;
}

mount(App);
