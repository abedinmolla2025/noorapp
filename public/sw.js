/* Minimal service worker for Web Push notifications */

const CACHE_NAME = 'noor-cache-v' + Date.now();

self.addEventListener('install', (event) => {
  // Force the waiting service worker to become the active service worker.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Clear all old caches
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          console.log('[sw] Deleting old cache:', cacheName);
          return caches.delete(cacheName);
        })
      );
    }).then(() => {
      // Take control of all clients immediately
      return self.clients.claim();
    })
  );
});

self.addEventListener('push', (event) => {
  const data = (() => {
    try {
      return event.data ? event.data.json() : {};
    } catch {
      return {};
    }
  })();

  const title = data.title || 'Notification';
  const body = data.body || '';
  const imageUrl = data.image_url || undefined;
  const deepLink = data.deep_link || '/';
  // Push Notification Engine (Phase B): the Edge Function adds the
  // publication id + the event endpoint to the payload at send time.
  // They ride in the notification's data so the click/dismiss
  // handlers can beacon the interaction back (CTR).
  const publicationId = data.publication_id || null;
  const eventUrl = data.event_url || null;

  const legacyIcon = 'https://noorapp.in/notification-icon.png';
  const legacyBadge = 'https://noorapp.in/badge-icon.png';
  const incomingIcon = data.icon || data.icon_url || '';
  const incomingBadge = data.badge || data.badge_url || '';
  const iconUrl = incomingIcon && incomingIcon !== legacyIcon && !incomingIcon.endsWith('/notification-icon.svg')
    ? incomingIcon
    : 'https://www.noorapp.in/notification-icon.png';
  const badgeUrl = incomingBadge && incomingBadge !== legacyBadge && !incomingBadge.endsWith('/badge-icon.svg')
    ? incomingBadge
    : 'https://www.noorapp.in/badge-icon.png';

  const options = {
    body,
    icon: iconUrl,
    badge: badgeUrl,
    data: { deepLink, iconUrl, badgeUrl, publicationId, eventUrl },
    ...(imageUrl ? { image: imageUrl } : {}),
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// ---- Push Notification Engine (Phase B): click / dismiss beacons ----
// The device id lives in localStorage (noor_device_id), which a
// service worker cannot read. The registration hook mirrors it into
// IndexedDB (db "noor-push", store "kv", key "device_id") best
// effort; the worker reads it best effort here (null when absent —
// the event is still recorded, as an anonymous interaction). The
// beacon is fire-and-forget and must never delay navigation.

function readDeviceId() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    // Safety: never hang the click/dismiss on IndexedDB.
    setTimeout(() => finish(null), 1000);
    try {
      const req = indexedDB.open('noor-push', 1);
      req.onerror = () => finish(null);
      req.onsuccess = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) {
            db.close();
            finish(null);
            return;
          }
          const tx = db.transaction('kv', 'readonly');
          const getReq = tx.objectStore('kv').get('device_id');
          getReq.onerror = () => {
            db.close();
            finish(null);
          };
          getReq.onsuccess = () => {
            const value = getReq.result;
            db.close();
            finish(typeof value === 'string' && value.length > 0 ? value : null);
          };
        } catch {
          finish(null);
        }
      };
    } catch {
      finish(null);
    }
  });
}

function sendNotificationEvent(eventUrl, payload) {
  const body = JSON.stringify(payload);
  try {
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      const queued = navigator.sendBeacon(
        eventUrl,
        new Blob([body], { type: 'application/json' }),
      );
      if (queued) return Promise.resolve();
    }
  } catch {
    // Fall through to fetch(keepalive).
  }
  return fetch(eventUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => {});
}

function beaconEvent(data, eventType) {
  const publicationId = data.publicationId || null;
  const eventUrl = data.eventUrl || null;
  if (!publicationId || !eventUrl) return Promise.resolve();
  return readDeviceId()
    .then((deviceId) =>
      sendNotificationEvent(eventUrl, {
        action: 'record_notification_event',
        publication_id: publicationId,
        event_type: eventType,
        deep_link: data.deepLink || '/',
        device_id: deviceId,
      }),
    )
    .catch(() => {});
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  const deepLink = data.deepLink || '/';

  event.waitUntil(
    (async () => {
      // The click beacon and the navigation run in parallel: the
      // beacon must never delay the click.
      const beacon = beaconEvent(data, 'click');
      const navigate = (async () => {
        const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of allClients) {
          if ('focus' in client) {
            client.focus();
            client.navigate(deepLink);
            return;
          }
        }
        if (self.clients.openWindow) {
          await self.clients.openWindow(deepLink);
        }
      })();
      await Promise.all([beacon, navigate]);
    })(),
  );
});

self.addEventListener('notificationclose', (event) => {
  const data = event.notification?.data || {};
  event.waitUntil(beaconEvent(data, 'dismiss'));
});

// No-op fetch handler removed to ensure the browser always hits the network for the latest version.
// This is critical for avoiding the "MIME type error" caused by stale HTML shells.
