import { nativeTheme } from "../theme";
import { effect, setColorScheme, setTheme } from "nsh";
import { FoveaStore } from "../store";
import type { UiPrefs } from "../persistence";
import type { TransportConfig, TransportLike } from "../protocol";
import { Shell } from "./Shell";

export function FoveaRoot(props: {
  prefs: UiPrefs;
  local?: TransportConfig;
  connect: (config: TransportConfig) => TransportLike;
}) {
  const store = new FoveaStore({ connect: props.connect, prefs: props.prefs });
  effect(() => { setTheme(nativeTheme(store.styles())); });
  effect(() => {
    setColorScheme(store.theme());
  });
  if (props.local) void store.connect(props.local.url, props.local.token);
  return <Shell store={store} />;
}
