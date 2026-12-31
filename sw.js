/* Revamp Dias Shop service worker — TopUp v13
   App-shell cache only. NEVER caches Supabase API/auth/function calls. */
const CACHE = "revamp-dias-v13.2";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // Only handle same-origin GET requests (the app shell / static files).
  // Supabase API, Edge Functions, auth and all POSTs always go to network.
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(e.request, { ignoreSearch: true });
      const network = fetch(e.request)
        .then((res) => {
          if (res && res.ok) cache.put(e.request, res.clone());
          return res;
        })
        .catch(() => cached);
      // Page loads: network first so updates/login fixes apply immediately.
      if (e.request.mode === "navigate") return network.then(r=>r||cached).catch(()=>cached);
      return cached || network;
    })
  );
});

self.addEventListener("push", (e) => {
  let title = "Revamp Dias Shop", body = "New update from Revamp Dias Shop 🎮";
  try { const d = e.data && e.data.json(); if (d) { title = d.title || title; body = d.body || body; } } catch (err) {}
  e.waitUntil(self.registration.showNotification(title, {
    body, icon: "./icon-192.png", badge: "./icon-192.png" }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: "window" }).then((list) => {
    for (const c of list) if ("focus" in c) return c.focus();
    return clients.openWindow("./");
  }));
});
