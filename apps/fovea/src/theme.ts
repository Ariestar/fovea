import type { Theme } from "nsh";
import manifest from "../nsh.json";

export const sidebarWidth = 236;
export const rightWidth = 296;
export const contentMax = 800;
export const gutterWidth = 44;

export const modes = [
  { value: "system", title: "跟随系统" },
  { value: "light", title: "浅色" },
  { value: "dark", title: "深色" },
];

export type Scheme = "light" | "dark";
export type StyleSelection = Record<Scheme, string>;
const base = manifest.theme.cssVars;
type Palette = Partial<Record<keyof typeof base.light, string>>;
type Style = { value: string; title: string; colors: Palette };

// Each appearance has its own list. Add only the colors that differ from the built-in theme.
const standard: Style = { value: "default", title: "默认", colors: {} };
const palettes: Record<Scheme, Style[]> = { light: [standard], dark: [standard] };
export const stylesFor = (["light", "dark"] as const)
  .map(scheme => ({scheme, items: palettes[scheme].map(({value, title}) => ({value, title}))}))
  .filter(({items}) => items.length > 1);

function style(scheme: Scheme, id?: string) {
  return palettes[scheme].find(item => item.value === id) ?? standard;
}

export function selectedStyles(input?: Partial<StyleSelection>): StyleSelection {
  return { light: style("light", input?.light).value, dark: style("dark", input?.dark).value };
}

export function nativeTheme(ids: StyleSelection): Theme | null {
  const light = style("light", ids.light);
  const dark = style("dark", ids.dark);
  if (light === standard && dark === standard) return null;
  return {cssVars: {theme: base.theme, light: {...base.light, ...light.colors}, dark: {...base.dark, ...dark.colors}}};
}
