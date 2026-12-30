import { signal } from "nsh";
import type { WorkspaceFile } from "../model";

export interface WorkspaceConflict {
  path: string;
  disk: WorkspaceFile;
  localText: string;
}

const MAX_WORKSPACE_DRAFTS = 100;

/** Document state for the workspace explorer: open tabs, edits, drafts and conflicts. */
export class WorkspaceDocumentState {
  readonly editing = signal(false);
  readonly draft = signal("");
  readonly tabs = signal<string[]>([]);
  readonly conflict = signal<WorkspaceConflict | null>(null);
  private drafts = new Map<string, string>();

  private key(owner: string, path: string): string {
    return `${owner}::${path}`;
  }

  private remember(key: string, text: string): void {
    this.drafts.delete(key);
    this.drafts.set(key, text);
    while (this.drafts.size > MAX_WORKSPACE_DRAFTS) {
      const oldest = this.drafts.keys().next().value;
      if (oldest === undefined) break;
      this.drafts.delete(oldest);
    }
  }

  stash(owner: string, file: WorkspaceFile | null): void {
    if (!file || !this.editing() || this.draft() === file.text) return;
    this.remember(this.key(owner, file.path), this.draft());
  }

  dirty(file: WorkspaceFile | null): boolean {
    return this.editing() && !!file && this.draft() !== file.text;
  }

  open(owner: string, file: WorkspaceFile): void {
    const stashed = this.drafts.get(this.key(owner, file.path));
    this.editing.set(stashed !== undefined);
    this.draft.set(stashed ?? file.text);
    this.tabs.update((tabs) => (tabs.includes(file.path) ? tabs : [...tabs, file.path]));
    this.conflict.set(null);
  }

  beginEdit(owner: string, file: WorkspaceFile | null): void {
    if (!file || file.truncated || !file.revision) return;
    this.draft.set(this.drafts.get(this.key(owner, file.path)) ?? file.text);
    this.editing.set(true);
  }

  cancelEdit(owner: string, file: WorkspaceFile | null): void {
    if (file) this.drafts.delete(this.key(owner, file.path));
    this.draft.set(file?.text ?? "");
    this.editing.set(false);
  }

  setDraft(owner: string, text: string, file: WorkspaceFile | null): void {
    if (!this.editing()) return;
    this.draft.set(text);
    if (file) this.remember(this.key(owner, file.path), text);
  }

  saved(owner: string, file: WorkspaceFile): void {
    this.drafts.delete(this.key(owner, file.path));
    this.editing.set(false);
    this.draft.set(file.text);
  }

  forget(owner: string, path: string): void {
    this.drafts.delete(this.key(owner, path));
  }

  removeTab(path: string): void {
    this.tabs.update((tabs) => tabs.filter((tab) => tab !== path));
  }

  rename(owner: string, from: string, to: string): void {
    this.tabs.update((tabs) => tabs.map((tab) => (tab === from ? to : tab)));
    const oldKey = this.key(owner, from);
    const draft = this.drafts.get(oldKey);
    if (draft !== undefined) {
      this.drafts.delete(oldKey);
      this.remember(this.key(owner, to), draft);
    }
  }

  clearOpen(): void {
    this.editing.set(false);
    this.draft.set("");
    this.conflict.set(null);
  }

  reset(): void {
    this.clearOpen();
    this.tabs.set([]);
  }

  useDisk(owner: string, conflict: WorkspaceConflict): void {
    this.drafts.delete(this.key(owner, conflict.path));
    this.draft.set(conflict.disk.text);
    this.editing.set(false);
    this.conflict.set(null);
  }

  keepLocal(conflict: WorkspaceConflict): void {
    this.draft.set(conflict.localText);
    this.editing.set(true);
    this.conflict.set(null);
  }
}
