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
  readonly pinned = signal<ReadonlySet<string>>(new Set());
  readonly history = signal<string[]>([]);
  readonly position = signal(-1);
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

  open(owner: string, file: WorkspaceFile, position?: number): void {
    if (position !== undefined && this.history()[position] === file.path) {
      this.position.set(position);
    } else if (this.history()[this.position()] !== file.path) {
      const history = [...this.history().slice(0, this.position() + 1), file.path].slice(-100);
      this.history.set(history);
      this.position.set(history.length - 1);
    }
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

  moveTab(from: string, to: string): void {
    const tabs = [...this.tabs()];
    const start = tabs.indexOf(from);
    const end = tabs.indexOf(to);
    if (start < 0 || end < 0 || start === end || this.pinned().has(from) !== this.pinned().has(to)) return;
    tabs.splice(start, 1);
    tabs.splice(end, 0, from);
    this.tabs.set(tabs);
  }

  togglePin(path: string): void {
    if (!this.tabs().includes(path)) return;
    const pins = new Set(this.pinned());
    if (!pins.delete(path)) pins.add(path);
    this.pinned.set(pins);
    this.tabs.update((tabs) => [...tabs].sort((a, b) => Number(pins.has(b)) - Number(pins.has(a))));
  }

  closeTab(path: string): void {
    this.pinned.update((pins) => new Set([...pins].filter((p) => p !== path)));
    this.tabs.update((tabs) => tabs.filter((tab) => tab !== path));
  }

  removeTab(path: string): void {
    this.closeTab(path);
    const index = this.history().slice(0, this.position() + 1).filter((p) => p !== path).length - 1;
    this.history.update((history) => history.filter((p) => p !== path));
    this.position.set(index);
  }

  rename(owner: string, from: string, to: string): void {
    this.tabs.update((tabs) => tabs.map((tab) => (tab === from ? to : tab)));
    this.history.update((history) => history.map((path) => path === from ? to : path));
    this.pinned.update((pins) => new Set([...pins].map((path) => path === from ? to : path)));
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
    this.pinned.set(new Set());
    this.history.set([]);
    this.position.set(-1);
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
