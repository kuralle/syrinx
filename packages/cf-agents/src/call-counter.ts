import { DurableObject } from "cloudflare:workers";

export class CallCounter extends DurableObject {
  take(callId: string, maxCalls: number, leaseMs: number): boolean {
    if (this.activeCalls() >= maxCalls) return false;
    this.renew(callId, leaseMs);
    return true;
  }

  renew(callId: string, leaseMs: number): void {
    this.ctx.storage.kv.put(callId, Date.now() + leaseMs);
  }

  release(callId: string): void {
    this.ctx.storage.kv.delete(callId);
  }

  activeCalls(): number {
    const { kv } = this.ctx.storage;
    const leases = [...kv.list<number>()];
    const expired = leases.filter(([, expiresAtMs]) => expiresAtMs <= Date.now());
    for (const [callId] of expired) kv.delete(callId);
    return leases.length - expired.length;
  }
}
