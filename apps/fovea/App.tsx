import { signal, Text, View } from "nsh";
import { createTransport } from "./src/bridge";
import type { UiPrefs } from "./src/persistence";
import { defaultPrefs, loadPrefs } from "./src/persistence";
import { loadLocale } from "./src/i18n";
import { FoveaRoot } from "./src/ui/Root";
import { mount } from "nsh";

function App() {
  const prefs = signal<UiPrefs | null>(null);
  void Promise.all([loadPrefs(), loadLocale()]).then(([value]) => prefs.set(value));

  return (
    <If
      when={prefs()}
      else={
        <View class="flex-1 items-center justify-center bg-background">
          <Text class="text-(--size-label) text-subtle">Fovea</Text>
        </View>
      }
    >
      {(value) => <FoveaRoot prefs={value() ?? defaultPrefs()} connect={createTransport} />}
    </If>
  );
}

mount(App);
