import { signal } from "nsh";
import type { WorkspaceFile } from "../model";

export interface WorkspaceConflict {
  path: string;
  disk: WorkspaceFile;
  localText: string;
}

interface Draft {
  text: string;
  baseRevision: string | null;
}

/** Document state for the workspace explorer: open tabs, edits, drafts and conflicts. */
export class WorkspaceDocumentState {
  readonly editing = signal(false);
  readonly draft = signal("");
  readonly tabs = signal<string[]>([]);
  readonly conflict = signal<WorkspaceConflict | null>(null);
  private drafts = new Map<string, Draft>();

  private key(owner: string, path: string): string {
    return `${owner}::${path}`;
  }

  stash(owner: string, file: WorkspaceFile | null): void {
    if (!file || !this.editing()) return;
    const key = this.key(owner, file.path);
    if (this.draft() === file.text && !this.conflict()) {
      this.drafts.delete(key);
      return;
    }
    const baseRevision = this.drafts.get(key)?.baseRevision ?? file.revision;
    this.drafts.set(key, { text: this.draft(), baseRevision });
  }

  dirty(file: WorkspaceFile | null): boolean {
    return this.editing() && !!file && this.draft() !== file.text;
  }

  open(owner: string, file: WorkspaceFile): void {
    const stashed = this.drafts.get(this.key(owner, file.path));
    this.editing.set(stashed !== undefined);
    this.draft.set(stashed?.text ?? file.text);
    this.tabs.update((tabs) => (tabs.includes(file.path) ? tabs : [...tabs, file.path]));
    this.conflict.set(stashed && stashed.baseRevision !== file.revision
      ? { path: file.path, disk: file, localText: stashed.text }
      : null);
  }

  beginEdit(owner: string, file: WorkspaceFile | null): void {
    if (!file || file.truncated || !file.revision) return;
    this.draft.set(this.drafts.get(this.key(owner, file.path))?.text ?? file.text);
    this.editing.set(true);
  }

  cancelEdit(owner: string, file: WorkspaceFile | null): void {
    if (file) this.drafts.delete(this.key(owner, file.path));
    this.conflict.set(null);
    this.draft.set(file?.text ?? "");
    this.editing.set(false);
  }

  setDraft(owner: string, text: string, file: WorkspaceFile | null): void {
    if (!this.editing()) return;
    this.draft.set(text);
    const conflict = this.conflict();
    if (conflict) this.conflict.set({ ...conflict, localText: text });
    this.stash(owner, file);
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
      this.drafts.set(this.key(owner, to), draft);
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

  keepLocal(owner: string, conflict: WorkspaceConflict): void {
    this.drafts.set(this.key(owner, conflict.path), { text: conflict.localText, baseRevision: conflict.disk.revision });
    this.draft.set(conflict.localText);
    this.editing.set(true);
    this.conflict.set(null);
  }
}
