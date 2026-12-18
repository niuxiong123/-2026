/* 沐霖投资工作台 Service Worker
 * 壳与数据分开处理：页面资源缓存优先，data.json 网络优先（3.5 秒超时）失败回落缓存。
 * 改了页面文件记得把 CACHE 版本号 +1，否则手机仍用旧壳。
 */
const CACHE = "workbench-v7";
const SHELL = [
  "./", "./index.html", "./styles.css", "./app.js", "./live.js",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(req, timeout) {
  const cache = await caches.open(CACHE);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || 3500);
  try {
    const res = await fetch(req, { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    clearTimeout(timer);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith(
      networkFirst(req).catch(() => caches.match("./index.html", { ignoreSearch: true }))
    );
    return;
  }
  if (/data\.json$|signals\.json$/.test(url.pathname)) {
    event.respondWith(networkFirst(req));
    return;
  }
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req))
  );
});
