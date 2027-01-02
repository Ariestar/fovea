import type { StashItem } from "../model";
import type { FoveaStore } from "../store";

/**
 * Returns a parked thought to the composer. Offline or on a blank draft there
 * is no conversation key, so the thought also goes into the local draft slot.
 */
export function restoreParkedThought(store: FoveaStore, item: StashItem): void {
  const key = store.draftKey();
  const current = store.draft();
  store.useStash(item.id);
  if (!store.key() && key) {
    store.setDraft(key, current ? `${current}\n${item.text}` : item.text);
  }
}
