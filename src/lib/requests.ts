/** Invalidate synchronously; cancellation of native work is best effort and can settle much later. */
export class Requests {
  private active = new Map<string, string>();
  private count = 0;
  constructor(private readonly cancelHost: (requestId: string) => Promise<void>) {}
  begin(channel: string) {
    this.cancel(channel);
    const id = `ui-${Date.now().toString(36)}-${++this.count}-${Math.random().toString(36).slice(2, 8)}`;
    this.active.set(channel, id);
    const current = () => this.active.get(channel) === id;
    return { id, current, finish: () => {
      if (!current()) return false;
      this.active.delete(channel); return true;
    } };
  }
  cancel(channel: string, onError?: (issue: unknown) => void): void {
    const id = this.active.get(channel); if (!id) return;
    this.active.delete(channel);
    try { void this.cancelHost(id).catch(issue => onError?.(issue)); }
    catch (issue) { onError?.(issue); }
  }
  cancelAll(except: string[] = []): void {
    for (const channel of this.active.keys()) if (!except.includes(channel)) this.cancel(channel);
  }
}
