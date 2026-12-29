'use strict';
const ASSET_VER = '__ASSET_VER__';
const STATIC_CACHE = `coffee-static-${ASSET_VER}`;
const SHELL_CACHE = `coffee-shell-${ASSET_VER}`;
const MEDIA_CACHE = 'coffee-media-v1';
const MEDIA_MAX_ENTRIES = 60;

function scopeBase() {
  return (self.registration && self.registration.scope) || new URL('./', self.location.href).href;
}

function scopeUrl(rel) {
  return new URL(rel, scopeBase()).href;
}

const SHELL_KEY = scopeUrl('./?shell=1');

function isCleanAuthorizedShell(html) {
  return (
    typeof html === 'string' &&
    html.includes('<div id="app">') &&
    !html.includes('<div id="app" hidden>') &&
    !html.includes('"status":')
  );
}

async function purgeAuthSwCaches() {
  await Promise.all([caches.delete(SHELL_CACHE), caches.delete(MEDIA_CACHE)]);
}

function cacheControlOf(res) {
  return (res && res.headers && res.headers.get('Cache-Control') || '').toLowerCase();
}

async function refreshShell() {
  try {
    const res = await fetch(SHELL_KEY, {credentials: 'same-origin', cache: 'no-cache'});
    if (res.status === 401 || res.status === 403) {
      await purgeAuthSwCaches();
      return null;
    }
    if (!res.ok) return null;
    const cc = cacheControlOf(res);
    if (cc.includes('no-store')) {
      await caches.delete(SHELL_CACHE);
      return null;
    }
    const text = await res.clone().text();
    if (!isCleanAuthorizedShell(text)) {
      await caches.delete(SHELL_CACHE);
      return null;
    }
    const cache = await caches.open(SHELL_CACHE);
    await cache.put(SHELL_KEY, res);
    if (ASSET_VER && !ASSET_VER.includes('ASSET_VER') && text.includes('bundle.js?v=') && !text.includes(`bundle.js?v=${ASSET_VER}`)) {
      self.registration.update().catch(() => {});
    }
    return text;
  } catch {
    return null;
  }
}

async function trimMediaCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= MEDIA_MAX_ENTRIES) return;
    const excess = keys.length - MEDIA_MAX_ENTRIES;
    for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
  } catch {}
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const staticCache = await caches.open(STATIC_CACHE);
    const hasVer = ASSET_VER && !ASSET_VER.includes('ASSET_VER');
    const preUrls = hasVer
      ? [scopeUrl(`./bundle.js?v=${ASSET_VER}`)]
      : [];
    for (const u of preUrls) {
      try {
        const r = await fetch(u, {credentials: 'same-origin'});
        if (r.ok) await staticCache.put(u, r);
      } catch {}
    }
    await refreshShell();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.map(name => {
      if (name === STATIC_CACHE || name === SHELL_CACHE || name === MEDIA_CACHE) return null;
      if (name.startsWith('coffee-static-') || name.startsWith('coffee-shell-')) return caches.delete(name);
      return null;
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  const data = event.data;
  if (data && data.type === 'PURGE_SHELL') {
    event.waitUntil(purgeAuthSwCaches());
  }
});

function isVersionedStatic(url) {
  if (!url.searchParams.has('v')) return false;
  return /\/(bundle|app|barista_ux|sensory_ui|beans|latte_guide|latte|ble_scale|brew_timer|space_ui|coach_viz|perf_cache|share_poster|pinyin_slug)\.js$|\/style\.css$|\/favicon\.svg$/.test(url.pathname);
}

function isVersionedMedia(url) {
  if (!url.searchParams.has('v')) return false;
  return /\/(?:s\/[a-z0-9-]+\/)?api\/(beans\/[0-9]+\/(art|image)|comments\/[0-9]+\/(image|guide)|latte\/[0-9]+\/image)$/.test(url.pathname);
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const base = scopeBase();
  if (!url.href.startsWith(base)) return;
  const relPath = url.href.slice(base.length);
  if (relPath.startsWith('v1/') || relPath.startsWith('sw.js')) return;

  if (req.mode === 'navigate') {
    if (relPath.startsWith('s/') || url.searchParams.has('shell') || url.searchParams.has('nocache')) return;
    event.respondWith((async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      try {
        const net = await fetch(req);
        if (net.status === 401 || net.status === 403) {
          event.waitUntil(purgeAuthSwCaches());
          return net;
        }
        if (net.ok && !cacheControlOf(net).includes('no-store')) {
          event.waitUntil((async () => {
            try {
              const html = await net.clone().text();
              if (html.includes('<div id="app">') && !html.includes('<div id="app" hidden>')) await refreshShell();
            } catch {}
          })());
        }
        return net;
      } catch (err) {
        const cached = await shellCache.match(SHELL_KEY);
        if (cached) return cached;
        throw err;
      }
    })());
    return;
  }

  if (isVersionedStatic(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') await cache.put(req, res.clone());
      return res;
    })());
    return;
  }

  if (isVersionedMedia(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(MEDIA_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.status === 401 || res.status === 403) {
        event.waitUntil(purgeAuthSwCaches());
        return res;
      }
      const cc = cacheControlOf(res);
      if (res.ok && res.type === 'basic' && !cc.includes('private') && !cc.includes('no-store')) {
        await cache.put(req, res.clone());
        event.waitUntil(trimMediaCache(cache));
      }
      return res;
    })());
  }
});
