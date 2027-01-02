import { batch, signal } from "nsh";
import { t } from "nsh/i18n";
import type { FoveaClient } from "../client";
import {
  toGitBranches,
  toGitCommitDiff,
  toGitDiff,
  toGitLog,
  toGitStatus,
  toGitWorktrees,
  toWorkspaceFile,
  toWorkspaceIndex,
  toWorkspaceListing,
  toPrStatus,
  toWorkspaceSearch,
  type GitBranch,
  type GitCommit,
  type GitCommitDiff,
  type GitDiff,
  type GitStatus,
  type GitWorktree,
  type PrStatus,
  type WorkspaceEntry,
  type WorkspaceFile,
  type WorkspaceIndex,
  type WorkspaceListing,
  type WorkspaceSearch,
} from "../model";
import { WorkspaceDocumentState } from "../store/workspace-document";
import { messageOf } from "../store/parse";

interface WorkspaceContext {
  client(): FoveaClient | null;
  agent(): { id: string } | null;
  target(agentId: string): Record<string, unknown>;
  key(): string | null;
  tab(): "overview" | "files" | "git" | "terminal" | "preview";
  /** Applies a server-returned conversation scope generation after a branch rename. */
  onScope?(generation: number, worktreeBranch: string): void;
}

/** Owns a workspace's document, file tree, search and Git state, independent of conversation history. */
export class WorkspaceRuntime {
  constructor(private readonly context: WorkspaceContext) {}

  readonly workspace = signal<WorkspaceListing | null>(null);
  readonly workspaceTreeVersion = signal(0);
  readonly workspaceIndex = signal<WorkspaceIndex | null>(null);
  private workspaceDirs = new Map<string, WorkspaceEntry[]>();
  private workspaceOwner = "";
  private workspaceStamp = "";
  private workspacePolling = false;
  readonly workspaceSearch = signal<WorkspaceSearch | null>(null);
  readonly workspaceSearching = signal(false);
  readonly workspaceFile = signal<WorkspaceFile | null>(null);
  readonly workspaceDocument = new WorkspaceDocumentState();
  get workspaceEditing() { return this.workspaceDocument.editing; }
  get workspaceDraft() { return this.workspaceDocument.draft; }
  get workspaceTabs() { return this.workspaceDocument.tabs; }
  get workspaceConflict() { return this.workspaceDocument.conflict; }
  readonly workspaceRevealLine = signal<number | null>(null);
  readonly gitStatus = signal<GitStatus | null>(null);
  readonly gitDiff = signal<GitDiff | null>(null);
  readonly gitLog = signal<GitCommit[]>([]);
  readonly gitBranches = signal<GitBranch[]>([]);
  readonly gitWorktrees = signal<GitWorktree[]>([]);
  readonly gitPrStatus = signal<PrStatus | null>(null);
  readonly gitPrLoading = signal(false);
  readonly workspaceDiagnostics = signal<{ path: string; line: number; column: number; severity: string; message: string }[]>([]);
  readonly diagnosticsLoading = signal(false);
  readonly gitCommitDiff = signal<GitCommitDiff | null>(null);
  readonly workspaceError = signal<string | null>(null);
  private ownerVersion = 0;
  private workspaceVersion = 0;
  private indexVersion = 0;
  private indexLoading = false;
  private documentVersion = 0;
  private diffVersion = 0;
  private diagnosticsVersion = 0;
  private prVersion = 0;
  private contextVersion = 0;
  private workspaceSearchVersion = 0;

  /** Invalidate the old screen synchronously, before issuing any request for a new binding. */
  private readonly sessions = new Map<string, {
    tabs: string[]; pinned: ReadonlySet<string>; history: string[]; position: number; path?: string;
  }>();

  syncWorkspaceOwner(): void {
    const owner = this.context.key() ?? "";
    if (owner === this.workspaceOwner) return;
    const doc = this.workspaceDocument;
    if (this.workspaceOwner && doc.tabs().length) {
      this.sessions.set(this.workspaceOwner, {
        tabs: doc.tabs().slice(), pinned: new Set(doc.pinned()), history: doc.history().slice(),
        position: doc.position(), path: this.workspaceFile()?.path,
      });
    }
    this.clearWorkspace();
    this.workspaceOwner = owner;
    const saved = this.sessions.get(owner);
    if (!saved) return;
    this.sessions.delete(owner);
    batch(() => {
      doc.tabs.set(saved.tabs);
      doc.pinned.set(saved.pinned);
      doc.history.set(saved.history);
      doc.position.set(saved.position);
    });
    if (saved.path) void this.openWorkspaceFile(saved.path, saved.position);
  }

  /** Cached direct children of one workspace directory, filled lazily by the file tree. */
  workspaceChildren(path: string): WorkspaceEntry[] {
    return this.workspaceDirs.get(path) ?? [];
  }

  private bumpWorkspaceDirs(): void {
    this.workspaceTreeVersion.update((version) => version + 1);
  }

  private stashWorkspaceDraft(): void {
    this.workspaceDocument.stash(this.workspaceOwner, this.workspaceFile());
  }

  clearWorkspace(): void {
    this.ownerVersion += 1;
    this.workspaceVersion += 1;
    this.documentVersion += 1;
    this.indexVersion += 1;
    this.indexLoading = false;
    this.diffVersion += 1;
    this.diagnosticsVersion += 1;
    this.prVersion += 1;
    this.contextVersion += 1;
    this.diagnosticsLoading.set(false);
    this.gitPrLoading.set(false);
    this.stashWorkspaceDraft();
    this.workspaceOwner = "";
    this.workspaceStamp = "";
    this.workspaceDirs.clear();
    this.bumpWorkspaceDirs();
    batch(() => {
      this.workspace.set(null);
      this.workspaceIndex.set(null);
      this.gitPrStatus.set(null);
      this.workspaceSearchVersion += 1;
      this.workspaceSearch.set(null);
      this.workspaceSearching.set(false);
      this.workspaceFile.set(null);
      this.workspaceDocument.reset();
      this.workspaceRevealLine.set(null);
      this.gitStatus.set(null);
      this.gitDiff.set(null);
      this.gitLog.set([]);
      this.gitBranches.set([]);
      this.gitWorktrees.set([]);
      this.gitCommitDiff.set(null);
      this.workspaceDiagnostics.set([]);
      this.workspaceError.set(null);
    });
  }

  /** Poll only while the corresponding pane is visible. Never discard edits on refresh. */
  async pollWorkspaceChanges(): Promise<void> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.context.key();
    if (!client || !owner || !agent || this.workspacePolling || owner !== this.workspaceOwner) return;
    this.workspacePolling = true;
    try {
      const raw = await client.rpc<{ stamp: string }>("workspace.stamp", this.context.target(agent.id));
      if (client !== this.context.client() || owner !== this.context.key()) return;
      if (!raw || typeof raw.stamp !== "string" || !raw.stamp) throw new Error("invalid workspace stamp");
      const previous = this.workspaceStamp;
      this.workspaceStamp = raw.stamp;
      if (previous && previous !== raw.stamp) {
        const file = this.workspaceFile();
        await this.refreshWorkspace();
        if (file && file === this.workspaceFile() && !this.workspaceDirty() && owner === this.context.key()) {
          await this.openWorkspaceFile(file.path);
        }
      }
    } catch (error) {
      if (client === this.context.client() && owner === this.context.key()) this.workspaceError.set(messageOf(error));
    } finally {
      this.workspacePolling = false;
    }
  }

  /** Load only the active pane. Filename search requests the index separately. */
  async refreshWorkspace(): Promise<void> {
    this.syncWorkspaceOwner();
    const client = this.context.client();
    const agent = this.context.agent();
    const tab = this.context.tab();
    if (!client || !this.workspaceOwner || !agent || tab === "terminal") return;
    const target = this.context.target(agent.id);
    const version = ++this.workspaceVersion;
    const current = () => client === this.context.client() && version === this.workspaceVersion && this.workspaceOwner === this.context.key();
    this.workspaceError.set(null);
    if (tab === "files" || tab === "overview") {
      const paths = new Set(["", ...this.workspaceDirs.keys()]);
      const reloadIndex = this.workspaceIndex() !== null;
      this.workspaceIndex.set(null);
      this.indexVersion++;
      this.indexLoading = false;
      if (reloadIndex) queueMicrotask(() => void this.loadWorkspaceIndex(false));
      await Promise.all([this.refreshGit(), ...Array.from(paths, async (path) => {
        try {
          const listing = toWorkspaceListing(await client.rpc<unknown>("workspace.files", { ...target, path }));
          if (!current()) return;
          if (!listing) throw new Error("workspace response invalid");
          this.workspaceDirs.set(path, listing.entries);
          if (!path) this.workspace.set(listing);
          this.bumpWorkspaceDirs();
        } catch (error) {
          if (current()) {
            this.workspaceDirs.delete(path);
            this.bumpWorkspaceDirs();
            this.workspaceError.set(messageOf(error));
          }
        }
      })]);
      return;
    }
    try {
      const [rawStatus, rawLog, rawBranches] = await Promise.all([
        client.rpc<unknown>("git.status", target),
        client.rpc<unknown>("git.log", target),
        client.rpc<unknown>("git.branches", target),
      ]);
      if (!current()) return;
      const status = toGitStatus(rawStatus);
      const log = toGitLog(rawLog);
      const branches = toGitBranches(rawBranches);
      if (!status || !log || !branches) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitLog.set(log);
        this.gitBranches.set(branches);
      });
    } catch (error) {
      if (current()) this.workspaceError.set(messageOf(error));
    }
  }

  async loadWorkspaceIndex(more = false): Promise<void> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner) || this.indexLoading) return;
    if (!more && this.workspaceIndex()?.nextOffset === null) return;
    const offset = more ? this.workspaceIndex()?.nextOffset ?? null : 0;
    if (offset === null) return;
    const version = ++this.indexVersion;
    this.indexLoading = true;
    try {
      const index = toWorkspaceIndex(await client.rpc<unknown>("workspace.index", { ...this.context.target(agent.id), offset, limit: 500 }));
      if (!index) throw new Error("workspace index invalid");
      if (version === this.indexVersion && this.current(client, owner)) {
        const files = more ? [...(this.workspaceIndex()?.files ?? []), ...index.files] : index.files;
        this.workspaceIndex.set({ ...index, files });
      }
    } catch (error) {
      if (version === this.indexVersion && this.current(client, owner)) this.workspaceError.set(messageOf(error));
    } finally {
      if (version === this.indexVersion) this.indexLoading = false;
    }
  }

  async loadWorkspaceChildren(path: string): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent || this.workspaceDirs.has(path)) return;
    const version = this.workspaceVersion;
    try {
      const raw = await client.rpc<unknown>("workspace.files", {
        ...this.context.target(agent.id),
        path,
      });
      if (version !== this.workspaceVersion || !this.current(client, owner)) return;
      const listing = toWorkspaceListing(raw);
      if (!listing) throw new Error("workspace response invalid");
      this.workspaceDirs.set(path, listing.entries);
      this.bumpWorkspaceDirs();
    } catch (error) {
      if (version === this.workspaceVersion && this.current(client, owner)) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  async openWorkspaceFile(path: string, historyPosition?: number): Promise<boolean> {
    this.syncWorkspaceOwner();
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    const version = ++this.documentVersion;
    try {
      const raw = await client.rpc<unknown>("workspace.read", {
        ...this.context.target(agent.id),
        path,
      });
      if (version !== this.documentVersion || !this.current(client, owner)) return false;
      const file = toWorkspaceFile(raw);
      if (!file) throw new Error("file response invalid");
      this.stashWorkspaceDraft();
      this.workspaceFile.set(file);
      this.workspaceDocument.open(this.workspaceOwner, file, historyPosition);
      this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (version === this.documentVersion && this.current(client, owner)) {
        this.workspaceError.set(messageOf(error));
      }
      return false;
    }
  }

  /** Closes one open file tab; closing the active tab reveals the nearest remaining tab. */
  async closeWorkspaceTab(path: string): Promise<void> {
    const tabs = this.workspaceTabs();
    const index = tabs.indexOf(path);
    if (index < 0) return;
    const remaining = tabs.filter((tab) => tab !== path);
    this.workspaceDocument.closeTab(path);
    if (this.workspaceFile()?.path !== path) return;
    this.documentVersion++;
    const next = remaining[Math.min(index, remaining.length - 1)] ?? null;
    if (next) await this.openWorkspaceFile(next);
    else {
      this.workspaceFile.set(null);
      this.workspaceDocument.clearOpen();
    }
  }

  /** Searches indexed text files for a literal string (case-insensitive). */
  async searchWorkspaceContent(query: string): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    const clean = query.trim();
    if (!clean) {
      this.clearWorkspaceSearch();
      return;
    }
    const version = ++this.workspaceSearchVersion;
    this.workspaceSearching.set(true);
    try {
      const raw = await client.rpc<unknown>("workspace.search", {
        ...this.context.target(agent.id),
        query: clean,
      });
      if (version !== this.workspaceSearchVersion || !this.current(client, owner)) return;
      const found = toWorkspaceSearch(raw);
      if (!found) throw new Error("workspace search response invalid");
      this.workspaceSearch.set(found);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.workspaceSearchVersion && this.current(client, owner)) {
        this.workspaceSearch.set(null);
        this.workspaceError.set(messageOf(error));
      }
    } finally {
      if (version === this.workspaceSearchVersion && this.current(client, owner)) {
        this.workspaceSearching.set(false);
      }
    }
  }

  clearWorkspaceSearch(): void {
    this.workspaceSearchVersion += 1;
    this.workspaceSearch.set(null);
    this.workspaceSearching.set(false);
  }

  /** Loads the file's ancestor folders into the tree cache and opens the file. */
  async revealWorkspaceFile(path: string): Promise<void> {
    const owner = this.ownerVersion;
    const parts = path.split("/");
    let current = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      current = current ? `${current}/${parts[index]}` : parts[index];
      await this.loadWorkspaceChildren(current);
      if (owner !== this.ownerVersion) return;
    }
    await this.openWorkspaceFile(path);
  }

  workspaceDirty(): boolean {
    return this.workspaceDocument.dirty(this.workspaceFile());
  }

  beginWorkspaceEdit(): void {
    this.workspaceDocument.beginEdit(this.workspaceOwner, this.workspaceFile());
  }

  cancelWorkspaceEdit(): void {
    this.workspaceDocument.cancelEdit(this.workspaceOwner, this.workspaceFile());
  }

  setWorkspaceDraft(text: string): void {
    this.workspaceDocument.setDraft(this.workspaceOwner, text, this.workspaceFile());
  }

  /** Saves the open text file atomically; rejects if it changed on disk. */
  async saveWorkspaceFile(text?: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    const file = this.workspaceFile();
    if (!client || !this.workspaceOwner || !agent || !file) return false;
    if (this.workspaceConflict() || this.workspaceOwner !== this.context.key()) return false;
    const nextText = text ?? this.workspaceDraft();
    if (!file.revision) {
      this.workspaceError.set(t("store.fileNotEditable"));
      return false;
    }
    const version = this.documentVersion;
    const draft = this.workspaceDraft();
    try {
      const raw = await client.rpc<unknown>("workspace.write", {
        ...this.context.target(agent.id),
        path: file.path,
        text: nextText,
        baseRevision: file.revision,
      });
      if (!this.current(client, owner) || version !== this.documentVersion || this.workspaceFile() !== file) return false;
      const saved = toWorkspaceFile(raw);
      if (!saved) throw new Error("file response invalid");
      this.workspaceFile.set(saved);
      if (this.workspaceDraft() === draft) this.workspaceDocument.saved(this.workspaceOwner, saved);
      else {
        this.workspaceDocument.forget(this.workspaceOwner, saved.path);
        this.stashWorkspaceDraft();
      }
      this.workspaceError.set(null);
      void this.refreshGit();
      return true;
    } catch (error) {
      if (!this.current(client, owner) || version !== this.documentVersion || this.workspaceFile() !== file) return false;
      try {
        const rawDisk = await client.rpc<unknown>("workspace.read", {
          ...this.context.target(agent.id),
          path: file.path,
        });
        if (!this.current(client, owner) || version !== this.documentVersion || this.workspaceFile() !== file) return false;
        const disk = toWorkspaceFile(rawDisk);
        if (disk && disk.revision !== file.revision) {
          this.workspaceConflict.set({ path: file.path, disk, localText: this.workspaceDraft() === draft ? nextText : this.workspaceDraft() });
          this.workspaceError.set(null);
          return false;
        }
      } catch {
        // Fall through to the original save error when the disk copy cannot be read.
      }
      this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Keeps the on-disk version and discards the local draft. */
  resolveWorkspaceConflictUseDisk(): void {
    const conflict = this.workspaceConflict();
    if (!conflict) return;
    this.workspaceFile.set(conflict.disk);
    this.workspaceDocument.useDisk(this.workspaceOwner, conflict);
  }

  /** Overwrites the changed disk copy with the user's local draft. */
  async resolveWorkspaceConflictKeepLocal(): Promise<boolean> {
    const conflict = this.workspaceConflict();
    if (!conflict) return false;
    this.workspaceFile.set(conflict.disk);
    this.workspaceDocument.keepLocal(this.workspaceOwner, conflict);
    return this.saveWorkspaceFile(conflict.localText);
  }

  private current(client: FoveaClient, owner: number): boolean {
    return client === this.context.client() && owner === this.ownerVersion && this.workspaceOwner === this.context.key();
  }

  private async refreshGit(): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.status", this.context.target(agent.id));
      if (!this.current(client, owner) || this.context.agent()?.id !== agent.id) return;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
      });
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  /** Stages one changed path; the daemon replies with the new Git status. */
  async stageGitFile(path: string): Promise<boolean> {
    return this.gitMutation("git.stage", { path });
  }

  async unstageGitFile(path: string): Promise<boolean> {
    return this.gitMutation("git.unstage", { path });
  }

  async stageAllGit(): Promise<boolean> {
    return this.gitMutation("git.stageAll", {});
  }

  async unstageAllGit(): Promise<boolean> {
    return this.gitMutation("git.unstageAll", {});
  }

  async commitGit(message: string): Promise<boolean> {
    return this.gitMutation("git.commit", { message: message.trim() });
  }

  async syncGit(action: "fetch" | "pull" | "stash.save" | "stash.apply"): Promise<boolean> {
    if (action !== "fetch" && this.workspaceDirty()) return false;
    const owner = this.ownerVersion;
    const ok = await this.gitMutation(`git.${action}`, {});
    if (owner !== this.ownerVersion) return false;
    const failure = this.workspaceError();
    await this.refreshWorkspace();
    if (owner !== this.ownerVersion) return false;
    if (!ok && failure) this.workspaceError.set(failure);
    if (ok && action === "pull") await this.loadGitLog();
    return ok;
  }

  private async gitMutation(
    method: "git.stage" | "git.unstage" | "git.stageAll" | "git.unstageAll" | "git.commit" | "git.fetch" | "git.pull" | "git.stash.save" | "git.stash.apply",
    fields: { path?: string; message?: string },
  ): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !agent || !this.current(client, owner)) return false;
    if (fields.path !== undefined && !fields.path.trim()) {
      this.workspaceError.set(t("store.pathRequired"));
      return false;
    }
    if (fields.message === "") {
      this.workspaceError.set(t("store.commitMessageRequired"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>(method, { ...this.context.target(agent.id), ...fields });
      if (!this.current(client, owner)) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      this.diffVersion++;
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(null);
      });
      if (method === "git.commit") void this.loadGitLog();
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Reloads recent commit history for the selected workspace. */
  async loadGitLog(): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.log", this.context.target(agent.id));
      if (!this.current(client, owner)) return;
      const log = toGitLog(raw);
      if (!log) throw new Error("git log response invalid");
      this.gitLog.set(log);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  /** Switches the clean workspace to another local branch. */
  async switchGitBranch(branch: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    if (!branch.trim()) return false;
    if (this.workspaceDirty()) {
      this.workspaceError.set(t("workspace.unsavedBlock"));
      return false;
    }
    try {
      const target = this.context.target(agent.id);
      const raw = await client.rpc<{workspaceGeneration?: number}>("git.switch", { ...target, branch });
      if (!this.current(client, owner)) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(null);
      });
      if (typeof raw.workspaceGeneration === "number") this.context.onScope?.(raw.workspaceGeneration, branch);
      this.clearWorkspace();
      this.syncWorkspaceOwner();
      await this.refreshWorkspace();
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Loads the unified patch for one commit. */
  async loadGitCommit(hash: string): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.show", {
        ...this.context.target(agent.id),
        hash,
      });
      if (!this.current(client, owner)) return;
      const shown = toGitCommitDiff(raw);
      if (!shown) throw new Error("git show response invalid");
      batch(() => {
        this.gitCommitDiff.set(shown);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  /** Compares a commit against the current working tree. */
  async loadGitCommitCompare(hash: string): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.diff_ref", {
        ...this.context.target(agent.id),
        hash,
      });
      if (!this.current(client, owner)) return;
      const shown = toGitCommitDiff(raw);
      if (!shown) throw new Error("git diff response invalid");
      batch(() => {
        this.gitCommitDiff.set(shown);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  /** Pushes the current branch to its configured upstream (never forced). */
  async pushGit(): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    try {
      const raw = await client.rpc<unknown>("git.push", this.context.target(agent.id));
      if (!this.current(client, owner)) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.workspaceError.set(null);
      });
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates an empty workspace file, opens it, and refreshes its directory listing. */
  async createWorkspaceFile(path: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    const trimmed = path.trim();
    if (!trimmed) {
      this.workspaceError.set(t("store.fileNameRequired"));
      return false;
    }
    try {
      const target = this.context.target(agent.id);
      const raw = await client.rpc<unknown>("workspace.create", { ...target, path: trimmed });
      if (!this.current(client, owner)) return false;
      const created = toWorkspaceFile(raw);
      if (!created) throw new Error("file response invalid");
      this.workspaceFile.set(created);
      this.workspaceDocument.open(this.workspaceOwner, created);
      this.workspaceError.set(null);
      const parent = trimmed.includes("/") ? trimmed.slice(0, trimmed.lastIndexOf("/")) : "";
      await this.reloadWorkspaceAfterMutation(client, target, owner, parent);
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  private async reloadWorkspaceAfterMutation(
    client: FoveaClient,
    target: Record<string, unknown>,
    owner: number,
    directory: string,
  ): Promise<void> {
    try {
      const rawListing = await client.rpc<unknown>("workspace.files", { ...target, path: directory });
      if (!this.current(client, owner)) return;
      const listing = toWorkspaceListing(rawListing);
      if (listing) {
        this.workspaceDirs.set(listing.path, listing.entries);
        if (listing.path === "") this.workspace.set(listing);
        this.bumpWorkspaceDirs();
      }
      if (this.workspaceIndex() || this.indexLoading) {
        this.workspaceIndex.set(null);
        this.indexLoading = false;
        void this.loadWorkspaceIndex(false);
      }
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  async renameWorkspaceFile(path: string, next: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    const from = path.trim();
    const to = next.trim();
    if (!from || !to) {
      this.workspaceError.set(t("store.pathRequired"));
      return false;
    }
    try {
      const target = this.context.target(agent.id);
      const directory = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
      const destination = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
      const wasOpen = this.workspaceFile()?.path === from;
      await client.rpc<unknown>("workspace.rename", { ...target, from, to });
      if (!this.current(client, owner)) return false;
      await this.reloadWorkspaceAfterMutation(client, target, owner, directory);
      if (!this.current(client, owner)) return true;
      if (destination !== directory) {
        await this.reloadWorkspaceAfterMutation(client, target, owner, destination);
      }
      if (!this.current(client, owner)) return true;
      this.workspaceDocument.rename(this.workspaceOwner, from, to);
      if (wasOpen) {
        const raw = await client.rpc<unknown>("workspace.read", { ...target, path: to });
        if (!this.current(client, owner)) return true;
        const file = toWorkspaceFile(raw);
        if (file) {
          this.workspaceFile.set(file);
          this.workspaceDocument.saved(this.workspaceOwner, file);
        } else {
          this.workspaceFile.set(null);
          this.workspaceDocument.clearOpen();
        }
      } else if (this.workspaceFile()?.path === from) {
        this.workspaceFile.set(null);
      }
      this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  async deleteWorkspaceFile(path: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return false;
    try {
      const target = this.context.target(agent.id);
      const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const wasOpen = this.workspaceFile()?.path === path;
      await client.rpc<unknown>("workspace.delete", { ...target, path });
      if (!this.current(client, owner)) return false;
      this.workspaceDocument.removeTab(path);
      this.workspaceDocument.forget(this.workspaceOwner, path);
      if (wasOpen) {
        this.workspaceFile.set(null);
        this.workspaceDocument.clearOpen();
      }
      await this.reloadWorkspaceAfterMutation(client, target, owner, directory);
      return this.current(client, owner);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates and switches to a new Git branch in the workspace repository. */
  async createGitBranch(name: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    const clean = name.trim();
    if (!client || !this.workspaceOwner || !agent || !clean) return false;
    try {
      await client.rpc<unknown>("git.branch.create", {
        ...this.context.target(agent.id),
        name: clean,
      });
      if (!this.current(client, owner)) return false;
      await this.refreshWorkspace();
      return this.current(client, owner);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Loads branches, current status and worktrees for the composer context picker. */
  async loadContextOptions(): Promise<void> {
    this.syncWorkspaceOwner();
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner)) return;
    const version = ++this.contextVersion;
    const current = () => version === this.contextVersion && this.current(client, owner);
    const target = this.context.target(agent.id);
    try {
      const status = toGitStatus(await client.rpc<unknown>("git.status", target));
      if (!current()) return;
      if (!status) throw new Error("git response invalid");
      if (!status.isGit) {
        batch(() => {
          this.gitStatus.set(status);
          this.gitBranches.set([]);
          this.gitWorktrees.set([]);
          this.workspaceError.set(null);
        });
        return;
      }
      const [rawBranches, rawWorktrees] = await Promise.all([
        client.rpc<unknown>("git.branches", target),
        client.rpc<unknown>("git.worktrees", target),
      ]);
      if (!current()) return;
      const branches = toGitBranches(rawBranches);
      const worktrees = toGitWorktrees(rawWorktrees);
      if (!branches || !worktrees) throw new Error("Git context response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitBranches.set(branches);
        this.gitWorktrees.set(worktrees);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (current()) this.workspaceError.set(messageOf(error));
    }
  }

  /** Loads rust-analyzer diagnostics for the current workspace. */
  async loadWorkspaceDiagnostics(): Promise<void> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner)) return;
    const version = ++this.diagnosticsVersion;
    const current = () => version === this.diagnosticsVersion && this.current(client, owner);
    this.diagnosticsLoading.set(true);
    try {
      const raw = await client.rpc<{ diagnostics?: unknown[] }>("workspace.diagnostics", {
        ...this.context.target(agent.id),
      });
      if (!current()) return;
      const list = Array.isArray(raw.diagnostics) ? raw.diagnostics : [];
      const parsed = list.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        if (typeof row.path !== "string" || typeof row.message !== "string") return [];
        return [{
          path: row.path,
          line: typeof row.line === "number" ? row.line : 0,
          column: typeof row.column === "number" ? row.column : 0,
          severity: typeof row.severity === "string" ? row.severity : "warning",
          message: row.message,
        }];
      });
      this.workspaceDiagnostics.set(parsed);
    } catch (error) {
      if (current()) this.workspaceError.set(messageOf(error));
    } finally {
      if (version === this.diagnosticsVersion) this.diagnosticsLoading.set(false);
    }
  }

  /** Loads merge readiness and CI checks for the current branch's pull request. */
  async loadGitPrStatus(): Promise<void> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner)) return;
    const version = ++this.prVersion;
    const current = () => version === this.prVersion && this.current(client, owner);
    this.gitPrLoading.set(true);
    try {
      const status = toPrStatus(
        await client.rpc<unknown>("git.pr.status", {
          ...this.context.target(agent.id),
        }),
      );
      if (!status) throw new Error("pull request status invalid");
      if (current()) this.gitPrStatus.set(status);
    } catch (error) {
      if (current()) {
        this.workspaceError.set(messageOf(error));
        this.gitPrStatus.set(null);
      }
    } finally {
      if (version === this.prVersion) this.gitPrLoading.set(false);
    }
  }

  /** Loads Git worktree registrations for the current workspace. */
  async loadGitWorktrees(): Promise<void> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner)) return;
    try {
      const worktrees = toGitWorktrees(
        await client.rpc<unknown>("git.worktrees", {
          ...this.context.target(agent.id),
        }),
      );
      if (!worktrees) throw new Error("workspace worktrees invalid");
      if (this.current(client, owner)) this.gitWorktrees.set(worktrees);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
    }
  }

  /** Prunes missing worktree metadata and refreshes the list. */
  async pruneGitWorktrees(): Promise<boolean> {
    const client = this.context.client();
    const agent = this.context.agent();
    const owner = this.ownerVersion;
    if (!client || !agent || !this.current(client, owner)) return false;
    try {
      const worktrees = toGitWorktrees(
        await client.rpc<unknown>("git.worktree.prune", {
          ...this.context.target(agent.id),
        }),
      );
      if (!worktrees) throw new Error("workspace worktrees invalid");
      if (!this.current(client, owner)) return false;
      this.gitWorktrees.set(worktrees);
      return true;
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Renames a local Git branch and refreshes workspace state. */
  async renameGitBranch(from: string, name: string): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    const clean = name.trim();
    if (!client || !this.workspaceOwner || !agent || !from || !clean) return false;
    try {
      const raw = await client.rpc<unknown>("git.branch.rename", {
        ...this.context.target(agent.id),
        from,
        name: clean,
      });
      if (!this.current(client, owner)) return false;
      const generation =
        raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).workspaceGeneration === "number"
          ? (raw as Record<string, unknown>).workspaceGeneration as number
          : null;
      if (generation !== null) this.context.onScope?.(generation, clean);
      await this.refreshWorkspace();
      if (this.gitWorktrees().length > 0) await this.loadGitWorktrees();
      return this.current(client, owner);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Deletes a non-current local Git branch (safe delete unless `force` is requested). */
  async deleteGitBranch(name: string, force = false): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    const clean = name.trim();
    if (!client || !this.workspaceOwner || !agent || !clean) return false;
    try {
      await client.rpc<unknown>("git.branch.delete", {
        ...this.context.target(agent.id),
        name: clean,
        force,
      });
      if (!this.current(client, owner)) return false;
      await this.refreshWorkspace();
      if (this.gitWorktrees().length > 0) await this.loadGitWorktrees();
      return this.current(client, owner);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Stages or reverts the hunks overlapping a selected file line range. */
  async applyGitHunk(
    path: string,
    side: "old" | "new",
    start: number,
    end: number,
    action: "stage" | "revert",
  ): Promise<boolean> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent || !path) return false;
    try {
      await client.rpc<unknown>("git.hunk", {
        ...this.context.target(agent.id),
        path,
        side,
        start,
        end,
        action,
      });
      if (!this.current(client, owner)) return false;
      await this.refreshWorkspace();
      await this.loadGitDiff(path);
      return this.current(client, owner);
    } catch (error) {
      if (this.current(client, owner)) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates a GitCafe pull request through the installed cafe CLI. */
  async createGitPr(input: {
    title: string;
    body: string;
    base: string | null;
    draft: boolean;
    submissionKey?: string | null;
  }): Promise<{ url: string | null; error: string | null }> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) {
      return { url: null, error: t("store.notConnected") };
    }
    try {
      const raw = await client.rpc<unknown>("git.pr.create", {
        ...this.context.target(agent.id),
        title: input.title,
        body: input.body,
        base: input.base,
        draft: input.draft,
        submissionKey: input.submissionKey ?? null,
      });
      if (!this.current(client, owner)) return { url: null, error: null };
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const url = typeof record.url === "string" ? record.url : null;
      this.workspaceError.set(null);
      return { url, error: null };
    } catch (error) {
      const message = messageOf(error);
      if (this.current(client, owner)) this.workspaceError.set(message);
      return { url: null, error: message };
    }
  }

  async loadGitDiff(path?: string | null): Promise<void> {
    const client = this.context.client();
    const owner = this.ownerVersion;
    const agent = this.context.agent();
    if (!client || !this.workspaceOwner || !agent) return;
    const version = ++this.diffVersion;
    try {
      const params: Record<string, unknown> = { ...this.context.target(agent.id) };
      if (path) params.path = path;
      const raw = await client.rpc<unknown>("git.diff", params);
      if (version !== this.diffVersion || !this.current(client, owner)) return;
      const diff = toGitDiff(raw);
      if (!diff) throw new Error("diff response invalid");
      this.gitDiff.set(diff);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.diffVersion && this.current(client, owner)) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  // ------------------------------------------------------------------ terminal
}
