import { signal, Text, View } from "nsh";
import { createTransport } from "./src/bridge";
import type { UiPrefs } from "./src/persistence";
import { loadPrefs } from "./src/persistence";
import { loadLocale } from "./src/i18n";
import { FoveaRoot } from "./src/ui/Root";
import { mount } from "nsh";

function App() {
  const prefs = signal<UiPrefs | null>(null);
  const error = signal<string | null>(null);
  void Promise.all([loadPrefs(), loadLocale()]).then(
    ([value]) => prefs.set(value),
    (reason: unknown) => error.set(reason instanceof Error ? reason.message : String(reason)),
  );

  return (
    <If
      when={prefs()}
      else={
        <View class="flex-1 items-center justify-center gap-2 bg-background px-6">
          <Text class="text-(--size-label) text-subtle">{error() ? "Fovea" : "Loading"}</Text>
          <If when={error()}>
            <Text class="text-center text-(--size-caption) text-danger">{error() ?? ""}</Text>
          </If>
        </View>
      }
    >
      {(value) => <FoveaRoot prefs={value()} connect={createTransport} />}
    </If>
  );
}

mount(App);
