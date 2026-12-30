const STORAGE_KEY = 'quartz-mail:notifications';

export type NotificationState = 'unsupported' | 'denied' | 'enabled' | 'disabled';

export function buildFaviconSvg(hasUnread: boolean): string {
  const dot = hasUnread
    ? '<circle cx="51" cy="13" r="10" fill="#ef4444" stroke="#ffffff" stroke-width="3"/>'
    : '';
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs>',
    '<rect x="2" y="2" width="60" height="60" rx="16" fill="url(#g)"/>',
    '<path d="M32 16c-9.4 0-16 6.7-16 16s6.6 16 16 16c3.2 0 6.1-.8 8.5-2.3l4.6 4.6 4.4-4.4-4.5-4.5c1.9-2.7 3-6 3-9.4 0-9.3-6.6-16-16-16zm0 25.4c-5.4 0-9.2-3.9-9.2-9.4s3.8-9.4 9.2-9.4 9.2 3.9 9.2 9.4c0 1.9-.5 3.6-1.4 5l-3.6-3.6-4.2 4.2 3.7 3.7c-1.1.1-2.4.1-3.7.1z" fill="#ffffff"/>',
    dot,
    '</svg>',
  ].join('');
}

export function buildFaviconDataUrl(hasUnread: boolean): string {
  return `data:image/svg+xml,${encodeURIComponent(buildFaviconSvg(hasUnread))}`;
}

export function updateTabBadge(unreadCount: number): void {
  if (typeof document === 'undefined') return;
  document.title = unreadCount > 0 ? `(${unreadCount}) Quartz Mail` : 'Quartz Mail';
  let link = document.querySelector<HTMLLinkElement>('link#favicon, link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.id = 'favicon';
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    document.head.appendChild(link);
  }
  link.href = buildFaviconDataUrl(unreadCount > 0);
}

export function getNotificationState(): NotificationState {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  if (Notification.permission === 'denied') {
    return 'denied';
  }
  let pref: string | null = null;
  try {
    pref = localStorage.getItem(STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
  if (Notification.permission === 'granted' && pref !== 'off') {
    return 'enabled';
  }
  return 'disabled';
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    out[i] = rawData.charCodeAt(i);
  }
  return out;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

let lastPushSyncAt = 0;

export function registerServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        if (getNotificationState() === 'enabled') {
          void ensurePushSubscription(reg, false);
        }
      })
      .catch(() => {});
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && getNotificationState() === 'enabled') {
      if (Date.now() - lastPushSyncAt > 5 * 60_000) {
        void ensurePushSubscription(undefined, false);
      }
    }
  });
}

async function ensurePushSubscription(
  reg?: ServiceWorkerRegistration,
  sendTest = false,
): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return false;
  }
  try {
    const registration = reg ?? (await navigator.serviceWorker.ready);
    const keyRes = await fetch('./api/push/vapid-key', { headers: { Accept: 'application/json' } });
    if (!keyRes.ok) return false;
    const { publicKey } = (await keyRes.json()) as { publicKey?: string };
    if (!publicKey) return false;

    const expectedKey = urlBase64ToUint8Array(publicKey);
    let sub = await registration.pushManager.getSubscription();
    if (sub?.options?.applicationServerKey) {
      const existingKey = new Uint8Array(sub.options.applicationServerKey);
      if (!uint8ArraysEqual(existingKey, expectedKey)) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
    if (!sub) {
      sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedKey,
      });
    }
    const saveRes = await fetch('./api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    });
    if (!saveRes.ok) return false;
    lastPushSyncAt = Date.now();
    if (sendTest) {
      await fetch('./api/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function removePushSubscription(): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const sub = await registration.pushManager.getSubscription();
    if (!sub) return;
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    await fetch('./api/push/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    }).catch(() => {});
  } catch {
    // ignore
  }
}

export async function toggleNotifications(): Promise<NotificationState> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  const current = getNotificationState();
  if (current === 'denied') {
    return 'denied';
  }
  if (current === 'enabled') {
    try {
      localStorage.setItem(STORAGE_KEY, 'off');
    } catch {
      // ignore
    }
    await removePushSubscription();
    return 'disabled';
  }
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (perm === 'granted') {
    try {
      localStorage.setItem(STORAGE_KEY, 'on');
    } catch {
      // ignore
    }
    await ensurePushSubscription(undefined, true);
    return 'enabled';
  }
  return perm === 'denied' ? 'denied' : 'disabled';
}

export function showEmailNotification(opts: {
  title: string;
  body: string;
  tag: string;
  onClick?: () => void;
}): boolean {
  if (getNotificationState() !== 'enabled') return false;
  try {
    const n = new Notification(opts.title, {
      body: opts.body,
      tag: opts.tag,
      icon: './icons/icon-192.png',
    });
    n.onclick = () => {
      window.focus();
      opts.onClick?.();
      n.close();
    };
    return true;
  } catch {
    // Android Chrome requires ServiceWorkerRegistration.showNotification
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) =>
          reg.showNotification(opts.title, {
            body: opts.body,
            tag: opts.tag,
            icon: './icons/icon-192.png',
          }),
        )
        .catch(() => {});
      return true;
    }
    return false;
  }
}
