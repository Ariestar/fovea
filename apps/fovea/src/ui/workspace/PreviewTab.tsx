import { signal, Text, View, WebView } from "nsh";
import type { WebViewNavigation, WebViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Input } from "nsh-ui";
import { Glyph, IconButton, Press } from "../atoms";
import type { FoveaStore } from "../../store";

const DEFAULT_PREVIEW_URL = "http://localhost:3000";

interface PreviewState {
  url: string;
  src: string | null;
}

const previewStates = new WeakMap<FoveaStore, PreviewState>();

function normalizePreviewUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw || /\s/.test(raw)) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return null;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

/** Local browser preview for a development server chosen by the user. */
export function PreviewTab(props: { store?: FoveaStore } = {}) {
  const store = props.store;
  const restored = store ? previewStates.get(store) : undefined;
  const url = signal(restored?.url ?? DEFAULT_PREVIEW_URL);
  const src = signal<string | null>(restored?.src ?? null);
  const error = signal<string | null>(null);
  const loading = signal(false);
  const navigation = signal<WebViewNavigation | null>(null);
  let view: WebViewRef | null = null;
  const persist = () => {
    if (store) previewStates.set(store, { url: url(), src: src() });
  };
  const updateUrl = (value: string) => {
    url.set(value);
    persist();
  };
  const syncNavigation = (event: WebViewNavigation) => {
    navigation.set(event);
    loading.set(event.loading);
    if (!event.url) return;
    const clean = normalizePreviewUrl(event.url);
    if (clean && clean !== url()) updateUrl(clean);
  };
  const open = () => {
    const clean = normalizePreviewUrl(url());
    if (!clean) {
      error.set(t("preview.invalidUrl"));
      return;
    }
    if (url() !== clean) url.set(clean);
    error.set(null);
    if (src() === clean) {
      loading.set(true);
      if (view) view.reload();
      else {
        src.set(null);
        queueMicrotask(() => {
          src.set(clean);
          persist();
        });
      }
      persist();
      return;
    }
    src.set(clean);
    loading.set(true);
    persist();
  };
  const reload = () => {
    if (!src()) {
      open();
      return;
    }
    loading.set(true);
    error.set(null);
    view?.reload();
  };
  const stop = () => {
    view?.stopLoading();
    loading.set(false);
  };
  return (
    <View testID="preview-tab" class="flex-1 min-h-0 flex-col">
      <View class="flex-row items-center gap-1.5 px-(--space-panel) py-2 border-b border-rule-soft">
        <Glyph mark="▣" class="text-muted-foreground" />
        <IconButton
          small
          testID="preview-back"
          mark="←"
          label={t("preview.back")}
          disabled={!navigation()?.canGoBack}
          onPress={() => view?.goBack()}
        />
        <IconButton
          small
          testID="preview-forward"
          mark="forward"
          label={t("preview.forward")}
          disabled={!navigation()?.canGoForward}
          onPress={() => view?.goForward()}
        />
        <Input
          testID="preview-url"
          accessibilityLabel={t("preview.url")}
          value={url()}
          onChange={(event) => updateUrl(event.value)}
          onSubmit={() => open()}
          placeholder={DEFAULT_PREVIEW_URL}
          autoCapitalize="none"
          autoCorrect={false}
          size="sm"
          class="flex-1 min-w-0 font-mono"
        />
        <Press variant="primary"
          size="xs"
          testID="preview-open"
          label={t("preview.open")}
          onPress={open}
        >
          <Text class="text-(--size-caption) font-medium">{t("preview.open")}</Text>
        </Press>
        <If
          when={loading()}
          else={
            <IconButton
              small
              testID="preview-reload"
              mark="refresh"
              label={t("preview.reload")}
              disabled={!src()}
              onPress={reload}
            />
          }
        >
          <IconButton
            small
            testID="preview-stop"
            mark="×"
            label={t("preview.stop")}
            onPress={stop}
          />
        </If>
      </View>
      <If when={error()}>
        <Text
          testID="preview-error"
          role="alert"
          accessibilityLiveRegion="assertive"
          class="px-(--space-panel) py-1.5 text-(--size-caption) text-danger"
          style={{ numberOfLines: 3 }}
        >
          {error() ?? ""}
        </Text>
      </If>
      <If
        when={src()}
        else={
          <View class="flex-1 items-center justify-center px-5">
            <Text class="text-center text-(--size-caption) text-subtle">{t("preview.empty")}</Text>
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
          allowNavigation={["localhost", "127.0.0.1"]}
          incognito
          zoomable
          onLoadStart={(event) => {
            loading.set(true);
            syncNavigation(event);
          }}
          onLoad={(event) => {
            error.set(null);
            syncNavigation(event);
          }}
          onNavigationStateChange={syncNavigation}
          onError={(event) => {
            loading.set(false);
            error.set(event.message);
          }}
        />
      </If>
    </View>
  );
}
