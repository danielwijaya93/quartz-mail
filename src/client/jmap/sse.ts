import type { StateChangeEvent } from '../../shared/jmap-types.js';

export type SseStatus = 'connecting' | 'connected' | 'reconnecting';

export interface SseCallbacks {
  onStateChange: (changedTypes: Set<string>) => void;
  onResyncNeeded: () => void;
  onStatusChange: (status: SseStatus) => void;
}

export class JmapEventStream {
  private es: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private closed = false;
  private hasConnectedOnce = false;

  constructor(
    private readonly url: string,
    private readonly accountId: string,
    private readonly callbacks: SseCallbacks,
  ) {}

  start(): void {
    this.closed = false;
    this.connect();
    document.addEventListener('visibilitychange', this.handleVisibility);
  }

  stop(): void {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.es?.close();
    this.es = null;
  }

  private handleVisibility = (): void => {
    if (document.visibilityState === 'visible' && !this.closed) {
      this.callbacks.onResyncNeeded();
    }
  };

  private connect(): void {
    if (this.closed) return;
    this.callbacks.onStatusChange(this.hasConnectedOnce ? 'reconnecting' : 'connecting');

    const es = new EventSource(this.url);
    this.es = es;

    es.onopen = () => {
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.backoffMs = 1000;
      this.callbacks.onStatusChange('connected');
      if (wasReconnect) {
        this.callbacks.onResyncNeeded();
      }
    };

    es.addEventListener('state', (evt: MessageEvent) => {
      try {
        const data = JSON.parse(String(evt.data)) as StateChangeEvent;
        const accountChanges = data.changed?.[this.accountId];
        if (accountChanges) {
          this.callbacks.onStateChange(new Set(Object.keys(accountChanges)));
        }
      } catch {
        // Ignore malformed keepalive frames
      }
    });

    es.onerror = () => {
      es.close();
      if (this.closed) return;
      this.callbacks.onStatusChange('reconnecting');
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
  }
}
