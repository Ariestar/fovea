import { signal, Storage } from "nsh";
import { availableLocales, setLocale } from "nsh/i18n";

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

function apply(value: string): void {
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
