import { signal, Text, View } from "nsh";
import { createTransport } from "./src/bridge";
import type { UiPrefs } from "./src/persistence";
import { defaultPrefs, loadPrefs } from "./src/persistence";
import { FoveaRoot } from "./src/ui/Root";
import { mount } from "nsh";

function App() {
  const prefs = signal<UiPrefs | null>(null);
  void loadPrefs().then((value) => prefs.set(value));

  // Never pair a launcher credential with a previously selected remote address.
  const { FOVEA_LOCAL_PORT: port, FOVEA_LOCAL_TOKEN: token } = process.env;
  const local = token && port && /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535
    ? { url: `ws://127.0.0.1:${port}/ws`, token }
    : undefined;

  return (
    <If
      when={prefs()}
      else={
        <View class="flex-1 items-center justify-center bg-background">
          <Text class="text-(--size-label) text-subtle">Fovea</Text>
        </View>
      }
    >
      {(value) => <FoveaRoot prefs={value() ?? defaultPrefs()} connect={createTransport} local={local} />}
    </If>
  );
}

mount(App);
