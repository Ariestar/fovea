import { effect, setColorScheme } from "nsh";
import { FoveaStore } from "../store";
import type { UiPrefs } from "../persistence";
import type { TransportConfig, TransportLike } from "../protocol";
import { Shell } from "./Shell";

export function FoveaRoot(props: {
  prefs: UiPrefs;
  connect: (config: TransportConfig) => TransportLike;
}) {
  const store = new FoveaStore({ connect: props.connect, prefs: props.prefs });
  effect(() => {
    setColorScheme(store.theme());
  });
  return <Shell store={store} />;
}
