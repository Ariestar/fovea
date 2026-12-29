import { Clipboard, effect, signal, Text, View } from "nsh";
import { Hairline, Press } from "./atoms";
import { enterMotion, transitionStyle } from "./motion";
import { extractEvidence, refLabel } from "./evidence";
import type { EvidenceItem } from "./evidence";
import type { ChatMessage } from "../model";
import type { FoveaStore } from "../store";

export interface EvidenceBrowserProps {
  store: FoveaStore;
  messages: () => ChatMessage[];
}

function roleLabel(role: ChatMessage["role"]): string {
  return role === "user" ? "你" : "Agent";
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((item) => item.trim().length > 0);
  return line ? line.trim() : text.trim();
}

/**
 * Right-panel evidence inspection: the branch's own messages and the code /
 * document excerpts already present in them, one selected object at a time.
 */
export function EvidenceBrowser(props: EvidenceBrowserProps) {
  const selected = signal<string | null>(null);
  const copied = signal<string | null>(null);
  const failed = signal<string | null>(null);

  const rows = () =>
    props.messages().map((message, index) => ({ message, position: index + 1 }));
  const fragments = () => extractEvidence(props.messages());

  effect(() => {
    props.store.key();
    selected.set(null);
    copied.set(null);
    failed.set(null);
  });

  const toggle = (id: string) => {
    selected.set(selected() === id ? null : id);
    copied.set(null);
    failed.set(null);
  };

  const copy = async (id: string, text: string) => {
    failed.set(null);
    copied.set(null);
    try {
      const result = await Clipboard.writeText(text);
      if (result === "failed") {
        failed.set(id);
        return;
      }
      copied.set(id);
    } catch {
      failed.set(id);
    }
  };

  return (
    <View class="flex-col gap-[14px]">
      <View class="flex-col gap-[6px]">
        <Text class="text-(--size-caption) font-mono text-subtle">消息</Text>
        <Each of={rows()} key={(row) => row.message.id}>
          {(row) => (
            <MessageItem
              row={row}
              selectedId={selected}
              copied={copied}
              failed={failed}
              onSelect={() => toggle(`message-${row().message.id}`)}
              onCopy={() => {
                void copy(`message-${row().message.id}`, row().message.text);
              }}
            />
          )}
        </Each>
      </View>

      <If when={fragments().length > 0}>
        <Hairline />
        <View class="flex-col gap-[6px]">
          <Text class="text-(--size-caption) font-mono text-subtle">提取片段</Text>
          <Each of={fragments()} key={(item) => item.id}>
            {(item) => (
              <FragmentItem
                item={item}
                selectedId={selected}
                copied={copied}
                failed={failed}
                onSelect={() => toggle(item().id)}
                onCopy={() => {
                  void copy(item().id, item().text);
                }}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function MessageItem(props: {
  row: () => { message: ChatMessage; position: number };
  selectedId: () => string | null;
  copied: () => string | null;
  failed: () => string | null;
  onSelect: () => void;
  onCopy: () => void;
}) {
  const message = () => props.row().message;
  const position = () => props.row().position;
  const id = () => `message-${message().id}`;
  const selected = () => props.selectedId() === id();
  return (
    <View class="flex-col gap-[6px]">
      <Press
        onPress={props.onSelect}
        testID={`evidence-${id()}`}
        label={`查看第 ${position()} 条原文`}
        class={`min-h-[40px] px-[8px] py-[6px] justify-start ${selected() ? "bg-surface border border-ink" : "bg-card border border-rule-soft hover:bg-hover"}`}
      >
        <View class="flex-1 min-w-0 flex-col gap-[2px]">
          <View class="flex-row items-center gap-[6px]">
            <Text class="text-(--size-caption) font-mono text-subtle flex-1">
              原文 · {roleLabel(message().role)}
            </Text>
            <Text class="text-(--size-caption) font-mono text-subtle">第 {position()} 条</Text>
          </View>
          <If when={!selected()}>
            <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 2 }}>
              {message().text}
            </Text>
          </If>
        </View>
      </Press>
      <If when={selected()}>
        <Detail
          title={() => `原文 · 第 ${position()} 条 · ${roleLabel(message().role)}`}
          source={() => ""}
          text={() => message().text}
          mono={() => false}
          copyLabel="复制原文"
          copyTestID={`copy-original-${message().id}`}
          copied={() => props.copied() === id()}
          failed={() => props.failed() === id()}
          onCopy={props.onCopy}
        />
      </If>
    </View>
  );
}

function FragmentItem(props: {
  item: () => EvidenceItem;
  selectedId: () => string | null;
  copied: () => string | null;
  failed: () => string | null;
  onSelect: () => void;
  onCopy: () => void;
}) {
  const item = () => props.item();
  const id = () => item().id;
  const selected = () => props.selectedId() === id();
  const heading = () => {
    const value = item();
    if (value.kind === "code") return `代码${value.language ? ` · ${value.language}` : ""}`;
    return `文档 · ${refLabel(value.path, value.line) ?? "引用"}`;
  };
  const source = () => {
    const value = item();
    const origin = `来自第 ${value.messageIndex} 条 · ${roleLabel(value.role)}`;
    if (value.kind === "code" && value.path) {
      return `${origin} · ${refLabel(value.path, value.line) ?? value.path}`;
    }
    return origin;
  };
  return (
    <View class="flex-col gap-[6px]">
      <Press
        onPress={props.onSelect}
        testID={`evidence-${id()}`}
        label={`查看${heading()}`}
        class={`min-h-[40px] px-[8px] py-[6px] justify-start ${selected() ? "bg-surface border border-ink" : "bg-card border border-rule-soft hover:bg-hover"}`}
      >
        <View class="flex-1 min-w-0 flex-col gap-[2px]">
          <View class="flex-row items-center gap-[6px]">
            <Text
              class="text-(--size-caption) font-mono text-subtle flex-1"
              style={{ numberOfLines: 1 }}
            >
              {heading()}
            </Text>
            <Text class="text-(--size-caption) font-mono text-subtle">
              第 {item().messageIndex} 条
            </Text>
          </View>
          <If when={!selected()}>
            <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 2 }}>
              {firstLine(item().text)}
            </Text>
          </If>
        </View>
      </Press>
      <If when={selected()}>
        <Detail
          title={() => heading()}
          source={() => source()}
          text={() => item().text}
          mono={() => item().kind === "code"}
          copyLabel={item().kind === "code" ? "复制代码" : "复制片段"}
          copyTestID={`copy-${item().id}`}
          copied={() => props.copied() === id()}
          failed={() => props.failed() === id()}
          onCopy={props.onCopy}
        />
      </If>
    </View>
  );
}

function Detail(props: {
  title: () => string;
  source: () => string;
  text: () => string;
  mono: () => boolean;
  copyLabel: string;
  copyTestID: string;
  copied: () => boolean;
  failed: () => boolean;
  onCopy: () => void;
}) {
  const motion = enterMotion("rise", "fast");
  return (
    <View
      class="flex-col gap-[6px] rounded-(--radius-control) border border-rule bg-card p-[8px]"
      style={{ ...motion.style, ...transitionStyle("background-color, border-color", "normal") }}
    >
      <View class="flex-row items-center gap-[6px]">
        <Text
          class="text-(--size-caption) font-mono text-subtle flex-1"
          style={{ numberOfLines: 1 }}
        >
          {props.title()}
        </Text>
        <Press
          onPress={props.onCopy}
          label={props.copyLabel}
          testID={props.copyTestID}
          class={`h-[24px] px-[8px] ${props.copied() ? "bg-ink" : "border border-rule-soft"}`}
        >
          <Text
            class={`text-(--size-caption) ${props.copied() ? "text-background" : "text-ink"}`}
          >
            {props.copied() ? "已复制" : props.copyLabel}
          </Text>
        </Press>
      </View>
      <If when={props.source().length > 0}>
        <Text class="text-(--size-caption) font-mono text-subtle">{props.source()}</Text>
      </If>
      <View selectable class="rounded-(--radius-control) bg-background px-[8px] py-[6px]">
        <Text
          class={`leading-[1.6] text-ink ${props.mono() ? "font-mono text-(--size-caption)" : "text-(--size-label)"}`}
        >
          {props.text()}
        </Text>
      </View>
      <If when={props.failed()}>
        <Text class="text-(--size-caption) text-danger">复制失败，可手动选择文本复制。</Text>
      </If>
    </View>
  );
}
