const COOLDOWN_MS = 10 * 60 * 1000;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 3;

/** Per-session notification de-duplication and rate budget. */
export class NotificationPolicy {
  private sent = new Map<string, number>();
  private window: number[] = [];

  allow(id: string, now: number): boolean {
    const previous = this.sent.get(id);
    if (previous !== undefined && now - previous < COOLDOWN_MS) return false;
    this.window = this.window.filter((time) => now - time < WINDOW_MS);
    if (this.window.length >= MAX_PER_WINDOW) return false;
    this.sent.set(id, now);
    this.window.push(now);
    return true;
  }
}
