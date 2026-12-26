import type { StateChangeEvent } from '../../shared/jmap-types.js';

export type SseStatus = 'connecting' | 'connected' | 'reconnecting';

export interface SseCallbacks {
  onStateChange: (changedStates: Record<string, string>) => void;
  onResyncNeeded: () => void;
  onStatusChange: (status: SseStatus) => void;
}

const STALE_VISIBILITY_MS = 60_000;

export class JmapEventStream {
  private es: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private closed = false;
  private hasConnectedOnce = false;
  private status: SseStatus = 'connecting';
  private lastActivityAt = 0;

  constructor(
    private readonly url: string,
    private readonly accountId: string,
    private readonly callbacks: SseCallbacks,
  ) {}

  start(): void {
    this.closed = false;
    this.connect();
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('online', this.handleOnline);
  }

  stop(): void {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('online', this.handleOnline);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.es?.close();
    this.es = null;
  }

  private setStatus(next: SseStatus): void {
    this.status = next;
    this.callbacks.onStatusChange(next);
  }

  private handleVisibility = (): void => {
    if (document.visibilityState !== 'visible' || this.closed) return;
    const isStale = this.lastActivityAt === 0 || Date.now() - this.lastActivityAt > STALE_VISIBILITY_MS;
    if (this.status !== 'connected' || isStale) {
      this.callbacks.onResyncNeeded();
    }
  };

  private handleOnline = (): void => {
    if (this.closed) return;
    if (this.status === 'connected') return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.backoffMs = 1000;
    this.es?.close();
    this.es = null;
    this.connect();
  };

  private connect(): void {
    if (this.closed) return;
    this.setStatus(this.hasConnectedOnce ? 'reconnecting' : 'connecting');

    const es = new EventSource(this.url);
    this.es = es;

    es.onopen = () => {
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.backoffMs = 1000;
      this.lastActivityAt = Date.now();
      this.setStatus('connected');
      if (wasReconnect) {
        this.callbacks.onResyncNeeded();
      }
    };

    es.addEventListener('state', (evt: MessageEvent) => {
      this.lastActivityAt = Date.now();
      try {
        const data = JSON.parse(String(evt.data)) as StateChangeEvent;
        const accountChanges = data.changed?.[this.accountId];
        if (accountChanges && Object.keys(accountChanges).length > 0) {
          this.callbacks.onStateChange(accountChanges);
        }
      } catch {
        // Ignore malformed keepalive frames
      }
    });

    es.onerror = () => {
      es.close();
      if (this.es === es) this.es = null;
      if (this.closed) return;
      this.setStatus('reconnecting');
      const jittered = Math.round(this.backoffMs * (0.75 + Math.random() * 0.5));
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, jittered);
    };
  }
}
