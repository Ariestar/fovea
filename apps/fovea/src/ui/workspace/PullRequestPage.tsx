import { Clipboard, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press } from "../atoms";
import { MessageBody } from "../MessageBody";
import { PageDialog } from "../PageDialog";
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
    const title = pr()?.title ?? t("pullRequest.title");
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
      title={pr()?.title ?? t("pullRequest.title")}
      leading={<Glyph mark="pull" />}
      backTestID="pull-request-close"
      trailing={
        <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
          {pr()?.repository ?? ""}{pr()?.number ? ` #${pr()!.number}` : ""}
        </Text>
      }
      class="max-w-[820px]"
    >
      <View class="flex-row flex-wrap items-center gap-[8px]">
        <Badge text={(pr()?.mergeState ?? "unknown").toUpperCase()} tone={pr()?.mergeState === "clean" ? "ok" : "warn"} />
        <Text class="text-(--size-caption) text-muted-foreground">
          {pr()?.author ?? ""}{pr()?.author ? " · " : ""}
          {pr()?.branch ?? ""}{pr()?.baseRefName ? ` → ${pr()?.baseRefName}` : ""}
        </Text>
        <View class="flex-1" />
        <Press primary testID="pull-request-copy-link" label={t("pullRequest.copyLink")} onPress={copyUrl} class="h-[28px] px-[10px]">
          <Text class="text-(--size-caption) text-background">{t("pullRequest.copyLink")}</Text>
        </Press>
        <Press testID="pull-request-ask" label={t("pullRequest.askAgent")} disabled={!pr()?.available} onPress={askAgent} class="h-[28px] px-[10px] rounded-(--radius-control) border border-rule-soft">
          <Text class="text-(--size-caption) text-ink">{t("pullRequest.askAgent")}</Text>
        </Press>
      </View>

      <View class="flex-row flex-wrap items-center gap-[16px] rounded-(--radius-control) border border-rule-soft bg-card px-[12px] py-[10px]">
        <Text class="text-(--size-label) font-semibold text-verified">+{pr()?.additions ?? 0}</Text>
        <Text class="text-(--size-label) font-semibold text-danger">−{pr()?.deletions ?? 0}</Text>
        <Text class="text-(--size-caption) text-muted-foreground">{t("pullRequest.files", { count: pr()?.changedFiles ?? 0 })}</Text>
        <Text class="text-(--size-caption) text-muted-foreground">{t("pullRequest.commits", { count: pr()?.commits ?? 0 })}</Text>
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
        <View testID="pull-request-body" class="flex-col gap-[6px]">
          <Text class="text-(--size-caption) font-medium text-subtle">{t("pullRequest.description")}</Text>
          <MessageBody text={() => pr()?.body ?? ""} />
        </View>
      </If>

      <If when={(pr()?.files?.length ?? 0) > 0}>
        <View testID="pull-request-files" class="flex-col gap-[4px]">
          <Text class="text-(--size-caption) font-medium text-subtle">{t("pullRequest.changedFiles")}</Text>
          <Each of={pr()?.files.slice(0, 12) ?? []} key={(file) => file.path}>
            {(file) => (
              <View class="flex-row items-center gap-[8px] rounded-(--radius-control) bg-card px-[9px] py-[6px]">
                <Text class="flex-1 min-w-0 text-(--size-caption) font-mono text-ink" style={{ numberOfLines: 1 }}>{file().path}</Text>
                <Text class="text-(--size-caption) text-verified">+{file().additions}</Text>
                <Text class="text-(--size-caption) text-danger">−{file().deletions}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If when={(pr()?.commitList?.length ?? 0) > 0}>
        <View testID="pull-request-commits" class="flex-col gap-[4px]">
          <Text class="text-(--size-caption) font-medium text-subtle">{t("pullRequest.commitList")}</Text>
          <Each of={pr()?.commitList ?? []} key={(commit) => commit.oid}>
            {(commit) => <View class="flex-row items-center gap-[8px] px-[9px]">
              <Text class="w-[62px] shrink-0 text-(--size-caption) font-mono text-subtle">{commit().oid.slice(0, 7)}</Text>
              <Text class="flex-1 min-w-0 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>{commit().subject}</Text>
            </View>}
          </Each>
        </View>
      </If>

      <View class="flex-col gap-[6px]">
        <Text class="text-(--size-caption) font-medium text-subtle">{t("pullRequest.checks")}</Text>
        <If when={checks().length > 0} else={<Text class="text-(--size-label) text-subtle">{t("pullRequest.noChecks")}</Text>}>
          <Each of={checks().slice(0, 20)} key={(check) => check.name + check.raw}>
            {(check) => (
              <View testID={`pull-request-check-${check().name}`} class="flex-row items-center gap-[8px] rounded-(--radius-control) bg-card px-[9px] py-[7px]">
                <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{check().name}</Text>
                <Badge text={check().state} tone={stateTone(check().state)} />
              </View>
            )}
          </Each>
        </If>
      </View>

      <Each of={reasons()} key={(reason) => reason.code + reason.message}>
        {(reason) => <Text class="text-(--size-caption) text-warn">{reason().message || reason().code}</Text>}
      </Each>
    </PageDialog>
  );
}
