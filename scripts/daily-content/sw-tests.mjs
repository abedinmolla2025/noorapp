// Service-worker push tests (Phase 8 — Homepage, Push & Sharing).
//
// The REAL public/sw.js is loaded in a node:vm sandbox with a stubbed
// `self` — no browser, no network, no real notification. Covered:
//   - push with image_url sets `image` on the notification (the
//     finalized poster reaches the device path);
//   - push without image_url shows a text-only notification (no `image`
//     key, never a crash);
//   - push with empty/malformed data falls back to defaults;
//   - notificationclick focuses an open client or opens the deep link.
// Run: node scripts/daily-content/sw-tests.mjs (from the worktree root).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "../..");

let n = 0;
const t = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok ${n} - ${name}`);
};

const POSTER_URL =
  "https://llicfiepatzgllmjhzbw.supabase.co/storage/v1/object/public/daily-content-posters/2026-11-17/portrait.png";

// ---- sandbox: stubbed `self` capturing every service-worker effect ----
const notifications = [];
const openedWindows = [];
const focusedClients = [];
const navigatedClients = [];
const beacons = [];
const fetches = [];
const listeners = {};
const sandboxSelf = {
  skipWaitingCalled: false,
  clientsList: [],
  addEventListener: (type, fn) => {
    listeners[type] = fn;
  },
  skipWaiting: () => {
    sandboxSelf.skipWaitingCalled = true;
  },
  registration: {
    showNotification: async (title, options) => {
      notifications.push({ title, options });
    },
  },
  clients: {
    matchAll: async () => sandboxSelf.clientsList,
    openWindow: async (url) => {
      openedWindows.push(url);
    },
    claim: async () => {},
  },
};
const sandbox = {
  self: sandboxSelf,
  caches: { keys: async () => [], delete: async () => true },
  console,
  // Push Notification Engine (Phase B): the beacon path uses
  // navigator.sendBeacon (else fetch keepalive) and Blob. The
  // sandbox has no indexedDB, so readDeviceId() resolves null
  // (the event is still recorded, as an anonymous interaction).
  Blob,
  navigator: {
    sendBeacon: (url, blob) => {
      beacons.push({ url, blob });
      return true;
    },
  },
  fetch: async (url, init) => {
    fetches.push({ url, init });
    return { ok: true };
  },
};
vm.createContext(sandbox);
vm.runInContext(readFileSync(path.join(root, "public/sw.js"), "utf8"), sandbox);

const firePush = async (payload) => {
  const waited = [];
  const event = {
    data: payload === undefined ? undefined : { json: () => payload },
    waitUntil: (p) => {
      waited.push(p);
    },
  };
  listeners.push(event);
  await Promise.all(waited);
};

const fireClick = async (deepLink, clients, data = {}) => {
  sandboxSelf.clientsList = clients;
  const waited = [];
  const event = {
    notification: { close: () => {}, data: { deepLink, ...data } },
    waitUntil: (p) => {
      waited.push(p);
    },
  };
  listeners.notificationclick(event);
  await Promise.all(waited);
};

const fireClose = async (data = {}) => {
  const waited = [];
  const event = {
    notification: { close: () => {}, data },
    waitUntil: (p) => {
      waited.push(p);
    },
  };
  listeners.notificationclose(event);
  await Promise.all(waited);
};

// The beacon body is a Blob; read it back as JSON for assertions.
const beaconPayload = async (beacon) => JSON.parse(await beacon.blob.text());

await t("sw: install calls skipWaiting", async () => {
  listeners.install({});
  assert.equal(sandboxSelf.skipWaitingCalled, true);
});

await t("sw: push with image_url sets image + deep link on the notification", async () => {
  notifications.length = 0;
  await firePush({
    title: "TITLE-TEST",
    body: "BODY-TEST",
    image_url: POSTER_URL,
    deep_link: "/hadith/sahih-bukhari/bangla",
  });
  assert.equal(notifications.length, 1);
  const shown = notifications[0];
  assert.equal(shown.title, "TITLE-TEST");
  assert.equal(shown.options.body, "BODY-TEST");
  assert.equal(shown.options.image, POSTER_URL);
  assert.equal(shown.options.data.deepLink, "/hadith/sahih-bukhari/bangla");
  assert.equal(typeof shown.options.icon, "string");
  assert.equal(typeof shown.options.badge, "string");
});

await t("sw: push without image_url shows a text-only notification (no image key)", async () => {
  notifications.length = 0;
  await firePush({ title: "TITLE-TEST", body: "BODY-TEST", deep_link: "/" });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].options.body, "BODY-TEST");
  assert.equal("image" in notifications[0].options, false);
});

await t("sw: push with empty data falls back to defaults, never crashes", async () => {
  notifications.length = 0;
  await firePush(undefined);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "Notification");
  assert.equal(notifications[0].options.body, "");
  assert.equal("image" in notifications[0].options, false);
  assert.equal(notifications[0].options.data.deepLink, "/");
});

await t("sw: notificationclick focuses an open client and navigates it", async () => {
  openedWindows.length = 0;
  navigatedClients.length = 0;
  focusedClients.length = 0;
  await fireClick("/hadith/sahih-bukhari/bangla", [
    {
      focus: () => {
        focusedClients.push(1);
      },
      navigate: async (url) => {
        navigatedClients.push(url);
      },
    },
  ]);
  assert.equal(focusedClients.length, 1);
  assert.deepEqual(navigatedClients, ["/hadith/sahih-bukhari/bangla"]);
  assert.equal(openedWindows.length, 0);
});

await t("sw: notificationclick with no open client opens the deep link", async () => {
  openedWindows.length = 0;
  await fireClick("/hadith/sahih-bukhari/bangla", []);
  assert.deepEqual(openedWindows, ["/hadith/sahih-bukhari/bangla"]);
});

// ---- Push Notification Engine (Phase B): CTR beacons ----

const PUB_ID = "11111111-2222-3333-4444-555555555555";
const EVENT_URL = "https://llicfiepatzgllmjhzbw.supabase.co/functions/v1/daily-content";

await t("sw: push with publication_id/event_url passes them through in notification data", async () => {
  notifications.length = 0;
  await firePush({
    title: "TITLE-TEST",
    body: "BODY-TEST",
    deep_link: "/hadith/h/bukhari-74-5624",
    publication_id: PUB_ID,
    event_url: EVENT_URL,
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].options.data.publicationId, PUB_ID);
  assert.equal(notifications[0].options.data.eventUrl, EVENT_URL);
  assert.equal(notifications[0].options.data.deepLink, "/hadith/h/bukhari-74-5624");
});

await t("sw: notificationclick sends a click beacon and still navigates", async () => {
  beacons.length = 0;
  fetches.length = 0;
  openedWindows.length = 0;
  await fireClick("/hadith/h/bukhari-74-5624", [], { publicationId: PUB_ID, eventUrl: EVENT_URL });
  assert.deepEqual(openedWindows, ["/hadith/h/bukhari-74-5624"], "navigation still happens");
  assert.equal(beacons.length, 1, "one click beacon is sent");
  assert.equal(beacons[0].url, EVENT_URL);
  const payload = await beaconPayload(beacons[0]);
  assert.equal(payload.action, "record_notification_event");
  assert.equal(payload.publication_id, PUB_ID);
  assert.equal(payload.event_type, "click");
  assert.equal(payload.deep_link, "/hadith/h/bukhari-74-5624");
  assert.equal(payload.device_id, null, "no IndexedDB in the sandbox, so the event is anonymous");
  assert.equal(fetches.length, 0, "sendBeacon succeeded, so no fetch fallback");
});

await t("sw: notificationclose sends a dismiss beacon", async () => {
  beacons.length = 0;
  fetches.length = 0;
  await fireClose({ deepLink: "/hadith/h/bukhari-74-5624", publicationId: PUB_ID, eventUrl: EVENT_URL });
  assert.equal(beacons.length, 1, "one dismiss beacon is sent");
  const payload = await beaconPayload(beacons[0]);
  assert.equal(payload.action, "record_notification_event");
  assert.equal(payload.publication_id, PUB_ID);
  assert.equal(payload.event_type, "dismiss");
  assert.equal(payload.deep_link, "/hadith/h/bukhari-74-5624");
});

await t("sw: click/close without publication_id sends no beacon but still navigates", async () => {
  beacons.length = 0;
  fetches.length = 0;
  openedWindows.length = 0;
  await fireClick("/hadith/h/bukhari-74-5624", []);
  assert.deepEqual(openedWindows, ["/hadith/h/bukhari-74-5624"]);
  assert.equal(beacons.length, 0, "no publication id, so no beacon");
  await fireClose({ deepLink: "/hadith/h/bukhari-74-5624" });
  assert.equal(beacons.length, 0, "no publication id, so no dismiss beacon");
  assert.equal(fetches.length, 0);
});

await t("sw: sendBeacon unavailable falls back to fetch with keepalive", async () => {
  beacons.length = 0;
  fetches.length = 0;
  const realSendBeacon = sandbox.navigator.sendBeacon;
  sandbox.navigator.sendBeacon = undefined;
  try {
    await fireClose({ deepLink: "/hadith/h/bukhari-74-5624", publicationId: PUB_ID, eventUrl: EVENT_URL });
  } finally {
    sandbox.navigator.sendBeacon = realSendBeacon;
  }
  assert.equal(beacons.length, 0, "sendBeacon was unavailable");
  assert.equal(fetches.length, 1, "one fetch fallback");
  assert.equal(fetches[0].url, EVENT_URL);
  assert.equal(fetches[0].init.method, "POST");
  assert.equal(fetches[0].init.keepalive, true, "the fetch must not delay the navigation");
  const payload = JSON.parse(fetches[0].init.body);
  assert.equal(payload.event_type, "dismiss");
  assert.equal(payload.publication_id, PUB_ID);
});

console.log(`sw tests: ${n} passed`);
