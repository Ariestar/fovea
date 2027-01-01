import { Clipboard, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press } from "../atoms";
import { MessageBody } from "../MessageBody";
import { PageDialog } from "../PageDialog";
import { SectionGroup } from "../system";
import type { FoveaStore } from "../../store";
import type { PrStatus } from "../../model";

function stateTone(state: string): "ok" | "danger" | "warn" | "plain" {
  return state === "successful" ? "ok" : state === "failing" ? "danger" : state === "pending" ? "warn" : "plain";
}

/** Read-only pull request summary assembled from the forge's own JSON. */
export function PullRequestPage(props: {
  store: FoveaStore;
  open: boolean;
  onClose: () => void;
}) {
  const store = props.store;
  const pr = () => store.workbench.gitPrStatus();
  const checks = (): PrStatus["checks"]["contexts"] => pr()?.checks.contexts ?? [];
  const reasons = (): PrStatus["reasons"] => pr()?.reasons ?? [];
  const askAgent = () => {
    const key = store.draftKey();
    if (!key) { store.showNotice(t("pullRequest.noComposer")); return; }
    const current = store.drafts()[key] ?? "";
    const title = pr()?.title ?? "";
    const url = pr()?.url ?? "";
    const request = `Review PR ${pr()?.repository ?? ""}${pr()?.number ? ` #${pr()?.number}` : ""}: ${title}\n${url}\n\nCheck the description, the diff, and the failing checks. Do not merge without my approval.`;
    store.setDraft(key, current ? `${current}\n\n${request}` : request);
    props.onClose();
    store.showNotice(t("pullRequest.readyForAgent"));
  };
  const copyUrl = () => {
    const url = pr()?.url;
    if (!url) return;
    void Clipboard.writeText(url).then(
      () => store.showNotice(t("pullRequest.linkCopied")),
      () => store.showNotice(t("workspace.copyFailed")),
    );
  };
  return (
    <PageDialog
      testID="pull-request-page"
      open={props.open}
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}
      title={pr()?.title ?? ""}
      leading={<Glyph mark="pull" class="text-primary" />}
      backTestID="pull-request-close"
      trailing={
        <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
          {pr()?.repository ?? ""}{pr()?.number ? ` #${pr()!.number}` : ""}
        </Text>
      }
      class="max-w-[820px]"
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={pr()?.mergeState}><Badge text={pr()!.mergeState.toUpperCase()} tone={pr()?.mergeState === "clean" ? "ok" : "warn"} /></If>
        <Text class="text-(--size-caption) text-muted-foreground">
          {pr()?.author ?? ""}{pr()?.author ? " · " : ""}
          {pr()?.branch ?? ""}{pr()?.baseRefName ? ` → ${pr()?.baseRefName}` : ""}
        </Text>
        <View class="flex-1" />
        <If when={pr()?.url}>
          <Press variant="outline" testID="pull-request-copy-link" label={t("pullRequest.copyLink")} onPress={copyUrl}>
            <Glyph mark="⧉" /><Text class="text-(--size-label) text-ink">{t("pullRequest.copyLink")}</Text>
          </Press>
        </If>
        <Press variant="primary" testID="pull-request-ask" label={t("pullRequest.askAgent")} disabled={!pr()?.available} onPress={askAgent}>
          <Text class="text-(--size-label) font-medium">{t("pullRequest.askAgent")}</Text>
        </Press>
      </View>

      <View class="flex-row flex-wrap items-center gap-4 rounded-(--radius-panel) border border-rule-soft bg-card px-4 py-3">
        <If when={pr()?.additions != null || pr()?.deletions != null}>
          <View class="flex-row items-center gap-1.5">
            <If when={pr()?.additions != null}>
              <Text class="text-(--size-label) font-semibold text-verified">+{pr()!.additions}</Text>
            </If>
            <If when={pr()?.deletions != null}>
              <Text class="text-(--size-label) font-semibold text-danger">−{pr()!.deletions}</Text>
            </If>
          </View>
        </If>
        <If when={pr()?.changedFiles != null}>
          <Text class="text-(--size-caption) text-muted-foreground">{t("pullRequest.files", { count: pr()!.changedFiles! })}</Text>
        </If>
        <If when={pr()?.commits != null}>
          <Text class="text-(--size-caption) text-muted-foreground">{t("pullRequest.commits", { count: pr()!.commits! })}</Text>
        </If>
        <View class="flex-1" />
        <Text testID="pull-request-checks" class="text-(--size-caption) text-muted-foreground">
          {t("workspace.prChecks", {
            successful: pr()?.checks.successful ?? 0,
            total: pr()?.checks.total ?? 0,
            pending: pr()?.checks.pending ?? 0,
            failing: pr()?.checks.failing ?? 0,
          })}
        </Text>
      </View>

      <If when={pr()?.body} else={<Text class="text-(--size-label) text-subtle">{t("pullRequest.noDescription")}</Text>}>
        <View testID="pull-request-body" class="flex-col gap-2">
          <Text class="text-(--size-caption) font-semibold text-subtle">{t("pullRequest.description")}</Text>
          <MessageBody text={() => pr()?.body ?? ""} />
        </View>
      </If>

      <If when={(pr()?.files?.length ?? 0) > 0}>
        <SectionGroup testID="pull-request-files" title={t("pullRequest.changedFiles")} count={String(pr()?.files?.length ?? 0)}>
          <Each of={pr()?.files.slice(0, 12) ?? []} key={(file) => file.path}>
            {(file) => (
              <View class="min-h-9 flex-row items-center gap-3 border-b border-rule-soft px-4 py-2 last:border-b-0">
                <Text class="flex-1 min-w-0 font-mono text-(--size-caption) text-ink" style={{ numberOfLines: 1 }}>{file().path}</Text>
                <Text class="font-mono text-(--size-caption) text-verified">+{file().additions}</Text>
                <Text class="font-mono text-(--size-caption) text-danger">−{file().deletions}</Text>
              </View>
            )}
          </Each>
        </SectionGroup>
      </If>

      <If when={(pr()?.commitList?.length ?? 0) > 0}>
        <SectionGroup testID="pull-request-commits" title={t("pullRequest.commitList")} count={String(pr()?.commitList?.length ?? 0)}>
          <Each of={pr()?.commitList ?? []} key={(commit) => commit.oid}>
            {(commit) => (
              <View class="min-h-9 flex-row items-center gap-3 border-b border-rule-soft px-4 py-2 last:border-b-0">
                <Text class="w-16 shrink-0 font-mono text-(--size-caption) text-subtle">{commit().oid.slice(0, 7)}</Text>
                <Text class="flex-1 min-w-0 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>{commit().subject}</Text>
              </View>
            )}
          </Each>
        </SectionGroup>
      </If>

      <SectionGroup title={t("pullRequest.checks")} count={String(checks().length)}>
        <If when={checks().length > 0} else={<View class="px-4 py-3"><Text class="text-(--size-caption) text-subtle">{t("pullRequest.noChecks")}</Text></View>}>
          <Each of={checks().slice(0, 20)} key={(check) => check.name + check.raw}>
            {(check) => (
              <View testID={`pull-request-check-${check().name}`} class="min-h-10 flex-row items-center gap-3 border-b border-rule-soft px-4 py-2 last:border-b-0">
                <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{check().name}</Text>
                <Badge text={check().state} tone={stateTone(check().state)} />
              </View>
            )}
          </Each>
        </If>
      </SectionGroup>

      <Each of={reasons()} key={(reason) => reason.code + reason.message}>
        {(reason) => <Text class="text-(--size-caption) text-warn">{reason().message || reason().code}</Text>}
      </Each>
    </PageDialog>
  );
}
