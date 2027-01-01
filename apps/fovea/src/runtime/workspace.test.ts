import { expect, test } from "nsh/test";
import type { OutboundRequest } from "../protocol";
import { initialPrefs } from "../persistence";
import { FoveaStore } from "../store";
import { FakeTransport } from "../testing/fake-transport";

class WorkspaceProbe extends FakeTransport {
  readonly methods: string[] = [];
  holdReads = false;
  private pending: OutboundRequest[] = [];
  private heldOnce = new Set<string>();

  holdOnce(method: string): void {
    this.heldOnce.add(method);
  }

  override send(request: OutboundRequest): void {
    if (request.type === "rpc") {
      this.methods.push(request.method);
      if ((this.holdReads && request.method === "workspace.read") || this.heldOnce.delete(request.method)) {
        this.pending.push(request);
        return;
      }
    }
    super.send(request);
  }

  release(): void {
    this.holdReads = false;
    for (const request of this.pending.splice(0)) super.send(request);
  }
}

async function connected() {
  const transport = new WorkspaceProbe();
  const store = new FoveaStore({ connect: () => transport, prefs: initialPrefs(), persist: () => {} });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  return { store, transport, workspace: store.workbench };
}

test("Hidden inspector does no file or Git work and indexing waits for search", async () => {
  const { store, transport, workspace } = await connected();
  expect(transport.methods.filter((m) => /^(workspace|git)\./.test(m))).toEqual([]);
  await workspace.refreshWorkspace();
  expect(transport.methods).toContain("workspace.files");
  expect(transport.methods).not.toContain("workspace.index");
  expect(transport.methods).not.toContain("git.log");
  await workspace.loadWorkspaceIndex();
  await workspace.loadWorkspaceIndex();
  expect(transport.methods.filter((m) => m === "workspace.index").length).toBe(1);
  store.rightTab.set("git");
  transport.methods.length = 0;
  await workspace.refreshWorkspace();
  expect(transport.methods).toContain("git.log");
  expect(transport.methods).not.toContain("workspace.files");
  store.disconnect();
});

test("Rebinding preserves a dirty file and rejects an old read after isolation changes", async () => {
  const { store, transport, workspace } = await connected();
  const initial = store.terminalScopeKey();
  const project = store.effectiveProject()!.id;
  await workspace.openWorkspaceFile("README.md");
  workspace.beginWorkspaceEdit();
  workspace.setWorkspaceDraft("local changes");
  expect(await store.setProject(project, true)).toBe(false);
  expect(workspace.workspaceDraft()).toBe("local changes");
  expect(store.terminalScopeKey()).toBe(initial);
  workspace.cancelWorkspaceEdit();
  transport.holdReads = true;
  const delayed = workspace.openWorkspaceFile("README.md");
  expect(await store.setProject(project, true)).toBe(true);
  const isolated = store.terminalScopeKey();
  expect(isolated).not.toBe(initial);
  transport.release();
  expect(await delayed).toBe(false);
  expect(workspace.workspaceFile()).toBeNull();
  expect(workspace.workspaceConflict()).toBeNull();
  expect(await store.setProject(project, false)).toBe(true);
  expect(store.terminalScopeKey()).not.toBe(initial);
  expect(store.terminalScopeKey()).not.toBe(isolated);
  store.disconnect();
});

test("Restoring a draft from an older disk revision requires an explicit choice", async () => {
  const { store, workspace } = await connected();
  await workspace.openWorkspaceFile("README.md");
  const original = workspace.workspaceFile()!;
  const owner = store.terminalScopeKey()!;
  workspace.beginWorkspaceEdit();
  workspace.setWorkspaceDraft("mine");
  workspace.workspaceDocument.reset();
  const disk = { ...original, text: "theirs", revision: "new-on-disk" };
  workspace.workspaceFile.set(disk);
  workspace.workspaceDocument.open(owner, disk);
  expect(workspace.workspaceConflict()?.localText).toBe("mine");
  expect(await workspace.saveWorkspaceFile()).toBe(false);
  workspace.resolveWorkspaceConflictUseDisk();
  expect(workspace.workspaceDraft()).toBe("theirs");
  expect(workspace.workspaceDirty()).toBe(false);
  store.disconnect();
});


test("Stale PR and diagnostics loads cannot leave new workspace loaders blocked", async () => {
  const { store, transport, workspace } = await connected();
  workspace.syncWorkspaceOwner();
  const agent = store.agent()!;
  transport.holdOnce("git.pr.status");
  transport.holdOnce("workspace.diagnostics");
  const stalePr = workspace.loadGitPrStatus();
  const staleDiagnostics = workspace.loadWorkspaceDiagnostics();
  expect(workspace.gitPrLoading()).toBe(true);
  expect(workspace.diagnosticsLoading()).toBe(true);
  expect(await store.setProject(agent.projectId!, true)).toBe(true);
  workspace.syncWorkspaceOwner();
  expect(workspace.gitPrLoading()).toBe(false);
  expect(workspace.diagnosticsLoading()).toBe(false);
  await workspace.loadGitPrStatus();
  await workspace.loadWorkspaceDiagnostics();
  expect(workspace.gitPrLoading()).toBe(false);
  expect(workspace.diagnosticsLoading()).toBe(false);
  transport.release();
  await stalePr;
  await staleDiagnostics;
  expect(workspace.gitPrStatus()).not.toBeNull();
  expect(workspace.gitPrLoading()).toBe(false);
  expect(workspace.diagnosticsLoading()).toBe(false);
  store.disconnect();
});
