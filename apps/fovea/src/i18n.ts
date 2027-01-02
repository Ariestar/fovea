import { signal, Storage } from "nsh";
import { availableLocales, setLocale } from "nsh/i18n";
import { setTranslator } from "nsh-ui";

const STORAGE_KEY = "fovea.locale";
const preference = signal("system");

export const localePreference = preference;

const names: Record<string, string> = {
  en: "English",
  "zh-CN": "简体中文",
};

export function languageName(locale: string): string {
  return names[locale] ?? locale;
}

const zhLabels: Record<string, string> = {
  loading: "加载中",
  close: "关闭",
  back: "返回",
  search: "搜索",
  "no-items": "无结果",
  clear: "清除",
  remove: "移除",
  cancel: "取消",
  apply: "应用",
  done: "完成",
  create: "创建",
  previous: "上一项",
  next: "下一项",
  "select-all": "全选",
  "select-row": "选择行",
  "show-password": "显示密码",
  "count-selected": "已选 %{count} 项",
  "clear-selection": "清除选择",
  "close-tab-hint": "按 Delete 关闭",
  "command-palette": "命令面板",
  "more-tabs": "更多标签",
  "go-to-previous-page": "上一页",
  "go-to-next-page": "下一页",
  pagination: "分页",
  "pick-a-date": "选择日期",
  time: "时间",
  "value-range": "数值范围",
  "start-date": "开始日期",
  "end-date": "结束日期",
  date: "日期",
};

function isChinese(): boolean {
  const value = preference();
  if (value === "zh-CN") return true;
  if (value !== "system") return false;
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

function syncLibraryLocale(): void {
  setTranslator((key) => (isChinese() ? zhLabels[key] ?? null : null));
}

function apply(value: string): void {
  syncLibraryLocale();
  if (value === "system" || !availableLocales().includes(value)) {
    setLocale(null);
    return;
  }
  setLocale(value);
}

/** Restore the saved language choice before the first screen mounts. */
export async function loadLocale(): Promise<void> {
  let saved: string | null = null;
  try {
    saved = await Storage.getItem(STORAGE_KEY);
  } catch {
    // Language preference is non-critical; follow the device if storage is unavailable.
    saved = null;
  }
  const value = saved ?? "system";
  preference.set(value);
  apply(value);
}

/** Persist and apply a language choice. `"system"` follows the device. */
export async function setLocalePreference(value: string): Promise<void> {
  preference.set(value);
  apply(value);
  await Storage.setItem(STORAGE_KEY, value);
}
