import { Text, View } from "nsh";
import { Select } from "nsh/base";
import { availableLocales, t } from "nsh/i18n";
import { Dot, Glyph } from "./atoms";
import { languageName, localePreference, setLocalePreference } from "../i18n";
import type { FoveaStore } from "../store";
import { chatWidthOptions, modes, stylesFor } from "../theme";
import type { ChatWidth } from "../theme";
import { transitionStyle } from "./motion";

interface Choice {
  value: string;
  title: string;
}

/** One preference edited with the shared native Select control. */
function SettingChoice(props: {
  testID?: string;
  label: string;
  value: string;
  items: Choice[];
  onChange: (value: string) => void;
}) {
  const current = () =>
    props.items.find((item) => item.value === props.value)?.title ?? props.value;
  return (
    <View class="min-h-[54px] flex-row items-center justify-between gap-[24px] py-[11px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      <Select
        accessibilityLabel={props.label}
        items={props.items}
        value={props.value}
        onChange={(event) => {
          if (event.value !== null) props.onChange(event.value);
        }}
        popupClass="rounded-(--radius-inner) border border-rule bg-card p-[4px] shadow-[0_12px_32px_rgba(0,0,0,0.12)]"
        listClass="p-[2px]"
        itemClass="min-h-[32px] px-[10px] py-[6px] rounded-(--radius-control) text-(--size-label) text-ink focus:bg-surface selected:bg-surface"
        renderItem={(entry) => (
          <Text
            testID={props.testID ? `${props.testID}-option-${entry.value}` : undefined}
            class="flex-1 min-w-0 text-(--size-label) text-ink"
            style={{ numberOfLines: 1 }}
          >
            {entry.title}
          </Text>
        )}
        trigger={
          <View
            testID={props.testID}
            class="w-[184px] h-[36px] flex-row items-center justify-between gap-[8px] rounded-(--radius-control) border border-rule-soft bg-surface px-[12px] hover:border-ring focus-visible:ring-2 focus-visible:ring-ring"
            style={transitionStyle("background-color, border-color", "fast")}
          >
            <Text
              class="flex-1 min-w-0 text-(--size-label) text-ink"
              style={{ numberOfLines: 1 }}
            >
              {current()}
            </Text>
            <Glyph mark="▾" />
          </View>
        }
      />
    </View>
  );
}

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
  const modeTitle = () => t(`appearance.mode.${store.theme()}` as const);
  const styleTitle = () =>
    stylesFor
      .map((entry) => {
        const selected = store.styles()[entry.scheme];
        return t(`appearance.style.${selected}` as "appearance.style.default");
      })
      .filter(Boolean)
      .join(" · ");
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
    <View testID="settings-panel" class="flex-col">
      <View
        testID="appearance-preview"
        class="mb-[12px] flex-col gap-[9px] rounded-(--radius-panel) border border-rule-soft bg-background p-[12px]"
        style={transitionStyle("background-color, border-color", "normal")}
      >
        <View class="flex-row items-center gap-[6px]">
          <Dot tone="ok" />
          <View class="flex-1" />
          <Text class="text-(--size-micro) font-mono text-subtle">
            {modeTitle()}{styleTitle() ? ` · ${styleTitle()}` : ""}
          </Text>
        </View>
        <View class="flex-row gap-[8px]">
          <View class="w-[68px] shrink-0 flex-col gap-[5px] rounded-(--radius-control) border border-rule-soft bg-sidebar p-[7px]">
            <View class="h-[4px] w-[34px] rounded-full bg-ink/70" />
            <View class="h-[4px] w-[46px] rounded-full bg-subtle" />
            <View class="h-[4px] w-[28px] rounded-full bg-subtle" />
          </View>
          <View class="flex-1 min-w-0 flex-col gap-[7px] rounded-(--radius-control) border border-rule-soft bg-card p-[9px]">
            <View class="flex-row items-start gap-[6px]">
              <View class="w-[18px] h-[18px] shrink-0 rounded-full bg-surface" />
              <View class="flex-1 min-w-0 flex-col gap-[4px] pt-[2px]">
                <View class="h-[4px] w-[42%] rounded-full bg-ink/60" />
                <View class="h-[4px] w-[78%] rounded-full bg-subtle" />
              </View>
            </View>
            <View class="h-[22px] rounded-(--radius-control) bg-bubble" />
          </View>
        </View>
      </View>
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
      <SettingChoice
        testID="chat-width"
        label={t("appearance.chatWidth")}
        value={store.chatWidth()}
        items={widthItems()}
        onChange={(value) => store.setChatWidth(value as ChatWidth)}
      />
    </View>
  );
}
