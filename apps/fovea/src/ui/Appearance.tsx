import { Text, View } from "nsh";
import { availableLocales, t } from "nsh/i18n";
import { languageName, localePreference, setLocalePreference } from "../i18n";
import type { FoveaStore } from "../store";
import { SettingChoice } from "./controls";
import type { Choice } from "./controls";
import { chatWidthOptions, modes, stylesFor } from "../theme";
import type { ChatWidth } from "../theme";
import { SectionGroup } from "./system";

function LanguageSetting(props: { store: FoveaStore }) {
  const items = (): Choice[] => [
    { value: "system", title: t("appearance.language.system") },
    ...availableLocales().map((locale) => ({ value: locale, title: languageName(locale) })),
  ];
  const value = () => {
    const current = localePreference();
    return items().some((item) => item.value === current) ? current : "system";
  };
  return (
    <SettingChoice
      testID="appearance-language"
      label={t("appearance.language")}
      value={value()}
      items={items()}
      onChange={(next) =>
        void setLocalePreference(next).catch(() => props.store.showNotice(t("settings.storageError")))
      }
    />
  );
}

/** Appearance section of the full-page Settings surface. */
export function Appearance(props: { store: FoveaStore }) {
  const store = props.store;
  const modeItems = (): Choice[] =>
    modes.map((mode) => ({
      value: mode.value,
      title: t(`appearance.mode.${mode.value}` as "appearance.mode.system"),
    }));
  const widthItems = (): Choice[] =>
    chatWidthOptions.map((option) => ({
      value: option.value,
      title: t(`appearance.chatWidth.${option.value}` as "appearance.chatWidth.comfortable"),
    }));
  const styleItems = (items: Choice[]): Choice[] =>
    items.map((item) => ({
      value: item.value,
      title: t(`appearance.style.${item.value}` as "appearance.style.default"),
    }));
  return (
    <View testID="settings-panel" class="flex-col gap-6">
      <SectionGroup title={t("settings.appearance.interface")}>
        <LanguageSetting store={store} />
        <SettingChoice
          testID="appearance-mode"
          label={t("appearance.mode")}
          value={store.theme()}
          items={modeItems()}
          onChange={(value) => {
            if (value === "system" || value === "light" || value === "dark") {
              store.setTheme(value);
            }
          }}
        />
        <Each of={stylesFor} key={(entry) => entry.scheme}>
          {(entry) => (
            <SettingChoice
              testID={`appearance-${entry().scheme}-style`}
              label={entry().scheme === "light" ? t("appearance.style.light") : t("appearance.style.dark")}
              value={store.styles()[entry().scheme]}
              items={styleItems(entry().items)}
              onChange={(value) => store.setStyle(entry().scheme, value)}
            />
          )}
        </Each>
      </SectionGroup>
      <SectionGroup title={t("settings.appearance.reading")}>
        <SettingChoice
          testID="chat-width"
          label={t("appearance.chatWidth")}
          value={store.chatWidth()}
          items={widthItems()}
          onChange={(value) => store.setChatWidth(value as ChatWidth)}
        />
      </SectionGroup>
    </View>
  );
}
