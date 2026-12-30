import type { StateChangeEvent } from '../../shared/jmap-types.js';

export type SseStatus = 'connecting' | 'connected' | 'reconnecting';

export interface SseCallbacks {
  onStateChange: (changedStates: Record<string, string>) => void;
  onResyncNeeded: () => void;
  onStatusChange: (status: SseStatus) => void;
}

const RESUME_RECONNECT_MS = 10_000;
const WATCHDOG_INTERVAL_MS = 45_000;
const WATCHDOG_STALE_MS = 75_000;

export class JmapEventStream {
  private es: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 1000;
  private closed = false;
  private hasConnectedOnce = false;
  private status: SseStatus = 'connecting';
  private lastActivityAt = 0;
  private hiddenAt = 0;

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
    window.addEventListener('pageshow', this.handlePageShow);
    this.watchdogTimer = setInterval(this.handleWatchdog, WATCHDOG_INTERVAL_MS);
  }

  stop(): void {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('pageshow', this.handlePageShow);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.es?.close();
    this.es = null;
  }

  private setStatus(next: SseStatus): void {
    this.status = next;
    this.callbacks.onStatusChange(next);
  }

  private forceReconnect(resync: boolean): void {
    if (this.closed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.backoffMs = 1000;
    this.es?.close();
    this.es = null;
    this.connect();
    if (resync) {
      this.callbacks.onResyncNeeded();
    }
  }

  private handleVisibility = (): void => {
    if (this.closed) return;
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = Date.now();
      return;
    }
    if (document.visibilityState !== 'visible') return;

    const awayMs = this.hiddenAt > 0 ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;

    // On mobile PWAs (especially Android), backgrounding freezes TCP sockets
    // without firing EventSource.onerror. Force-reopen any potentially zombie socket.
    const socketNotOpen = !this.es || this.es.readyState !== EventSource.OPEN;
    if (this.status !== 'connected' || socketNotOpen || awayMs >= RESUME_RECONNECT_MS) {
      this.forceReconnect(true);
    } else if (Date.now() - this.lastActivityAt > 30_000) {
      this.callbacks.onResyncNeeded();
    }
  };

  private handlePageShow = (evt: PageTransitionEvent): void => {
    if (this.closed) return;
    if (evt.persisted || !this.es || this.es.readyState !== EventSource.OPEN) {
      this.forceReconnect(true);
    }
  };

  private handleOnline = (): void => {
    if (this.closed) return;
    this.forceReconnect(true);
  };

  private handleWatchdog = (): void => {
    if (this.closed || document.visibilityState !== 'visible') return;
    if (this.status === 'connected' && this.lastActivityAt > 0 && Date.now() - this.lastActivityAt > WATCHDOG_STALE_MS) {
      this.forceReconnect(true);
    }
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

    es.onmessage = () => {
      this.lastActivityAt = Date.now();
    };

    es.addEventListener('ping', () => {
      this.lastActivityAt = Date.now();
    });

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
