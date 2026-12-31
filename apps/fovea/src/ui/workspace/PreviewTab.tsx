import { signal, Text, View, WebView } from "nsh";
import type { WebViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Input } from "nsh-ui";
import { Glyph, Press } from "../atoms";

/** Local browser preview for a development server chosen by the user. */
export function PreviewTab() {
  const url = signal("http://localhost:3000");
  const src = signal<string | null>(null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  let view: WebViewRef | null = null;
  const open = () => {
    const clean = url().trim();
    if (!/^https?:\/\/[^\s]+$/i.test(clean)) {
      error.set(t("preview.invalidUrl"));
      return;
    }
    error.set(null);
    loading.set(true);
    if (src() === clean) view?.reload();
    else src.set(clean);
  };
  const reload = () => {
    if (!src()) return open();
    loading.set(true);
    error.set(null);
    view?.reload();
  };
  return (
    <View testID="preview-tab" class="flex-1 min-h-0 flex-col">
      <View class="flex-row items-center gap-[6px] px-(--space-panel) py-[8px] border-b border-rule-soft">
        <Glyph mark="▣" class="text-muted-foreground" />
        <Input
          testID="preview-url"
          accessibilityLabel={t("preview.url")}
          value={url()}
          onChange={(event) => url.set(event.value)}
          onSubmit={() => open()}
          placeholder="http://localhost:3000"
          autoCapitalize="none"
          autoCorrect={false}
          size="sm"
          class="flex-1 min-w-0 font-mono"
        />
        <Press primary
          testID="preview-open"
          label={t("preview.open")}
          onPress={open}
          class="h-[26px] px-[8px] rounded-(--radius-control)"
        >
          <Text class="text-(--size-caption) text-background font-medium">{t("preview.open")}</Text>
        </Press>
        <Press
          testID="preview-reload"
          label={t("preview.reload")}
          disabled={!src() || loading()}
          onPress={reload}
          class="w-[26px] h-[26px]"
        >
          <Glyph mark="↻" />
        </Press>
      </View>
      <If when={error()}>
        <Text testID="preview-error" class="px-(--space-panel) py-[6px] text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
          {error() ?? ""}
        </Text>
      </If>
      <If
        when={src()}
        else={
          <View class="flex-1 items-center justify-center px-[20px]">
            <Text class="text-(--size-caption) text-subtle">{t("preview.empty")}</Text>
          </View>
        }
      >
        <WebView
          ref={(node) => {
            view = node;
          }}
          testID="preview-webview"
          class="flex-1 min-h-0"
          src={src() ?? undefined}
          incognito
          zoomable
          onLoadStart={() => loading.set(true)}
          onLoad={() => {
            loading.set(false);
            error.set(null);
          }}
          onError={(event) => {
            loading.set(false);
            error.set(event.message);
          }}
        />
      </If>
    </View>
  );
}
