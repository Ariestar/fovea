import type { Theme } from "nsh";
import manifest from "../nsh.json";

export const sidebarWidth = 236;
export const rightWidth = 340;

/** One dim vocabulary for peripheral surfaces under attention spotlight. */
export const dimLevels = {
  panel: 0.38,
  secondary: 0.45,
  quiet: 0.32,
  ghost: 0.2,
} as const;

export const chatWidths = { comfortable: 800, wide: 1040, full: 1400 } as const;
export type ChatWidth = keyof typeof chatWidths;
export const chatWidthOptions = [
  { value: "comfortable", title: "舒适" },
  { value: "wide", title: "宽幅" },
  { value: "full", title: "铺满" },
];
export function chatWidthMax(width: ChatWidth): number {
  return chatWidths[width];
}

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
const palettes: Record<Scheme, Style[]> = {
  light: [
    standard,
    {
      value: "paper",
      title: "纸白",
      colors: {
        background: "#FCFAF5",
        card: "#FFFDF8",
        popover: "#FFFDF8",
        canvas: "#F7F4EC",
        sidebar: "#F2EEE4",
        muted: "#EFEAE0",
        "surface-2": "#E9E3D7",
        hover: "#E7E0D2",
        "sidebar-accent": "#E7E0D2",
        border: "#DCD5C7",
        "rule-soft": "#E7E1D5",
        foreground: "#221E16",
        "muted-foreground": "#4D4638",
        subtle: "#5F5747",
        bubble: "#F0E9DA",
        selection: "#EDE5D7",
        "selection-border": "#D8CDBB",
        ring: "#8A5A1F",
      },
    },
  ],
  dark: [
    standard,
    {
      value: "slate",
      title: "石青",
      colors: {
        background: "#101318",
        card: "#191E26",
        popover: "#1D222B",
        canvas: "#0E1116",
        sidebar: "#151920",
        muted: "#202630",
        "surface-2": "#28303C",
        hover: "#28303C",
        "sidebar-accent": "#28303C",
        border: "#343D4A",
        "rule-soft": "#252D38",
        foreground: "#EDF1F6",
        "muted-foreground": "#B8C2CE",
        subtle: "#9AA6B4",
        bubble: "#1D2632",
        selection: "#2A3340",
        "selection-border": "#3C4A5C",
        ring: "#8FB4F2",
      },
    },
  ],
};
export const stylesFor = (["light", "dark"] as const)
  .map(scheme => ({scheme, items: palettes[scheme].map(({value, title}) => ({value, title}))}))
  .filter(({items}) => items.length > 1);

function style(scheme: Scheme, id: string): Style {
  const found = palettes[scheme].find(item => item.value === id);
  if (!found) throw new Error(`Unknown ${scheme} appearance style: ${id}`);
  return found;
}

export function selectedStyles(input?: Partial<StyleSelection>): StyleSelection {
  return {
    light: style("light", input?.light ?? standard.value).value,
    dark: style("dark", input?.dark ?? standard.value).value,
  };
}

export function nativeTheme(ids: StyleSelection): Theme | null {
  const light = style("light", ids.light);
  const dark = style("dark", ids.dark);
  if (light === standard && dark === standard) return null;
  return {cssVars: {theme: base.theme, light: {...base.light, ...light.colors}, dark: {...base.dark, ...dark.colors}}};
}
