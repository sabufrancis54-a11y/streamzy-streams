// resolver.js
'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const CACHE_FILE = path.join(__dirname, '.cache', 'domains.json');
const CACHE_TTL = 10 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); }
  catch (_) { return {}; }
}

function saveCache(c) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 2));
  } catch (_) {}
}

async function probe(url) {
  try {
    const res = await axios.get(url, {
      timeout: 4500,
      maxRedirects: 8,
      validateStatus: () => true,
      headers: { 'User-Agent': UA },
    });
    const finalUrl =
      res.request?.res?.responseUrl ||
      res.request?._redirectable?.currentUrl ||
      url;
    let origin = null;
    try { origin = new URL(finalUrl).origin; } catch (_) {}
    const body = typeof res.data === 'string' ? res.data : '';
    const blocked = /just a moment|cf-browser-verification|ddos-guard/i.test(body.slice(0, 2000));
    return { ok: res.status < 400 && !!origin && !blocked && body.length > 400, origin, status: res.status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function extractDomains(text) {
  const out = new Set();
  const re = /https?:\/\/([a-z0-9][a-z0-9.-]+\.[a-z]{2,})/gi;
  let m;
  while ((m = re.exec(String(text))) !== null) out.add(m[1].toLowerCase());
  return [...out];
}

async function resolve(site) {
  const cache = loadCache();
  const now = Date.now();
  const cached = cache[site.id];
  const primarySeed = (site.seeds && site.seeds[0]) || '';

  // Always prefer the primary seed if it responds cleanly, avoiding stale cached mirrors
  if (primarySeed) {
    if (cached?.primaryCheckedAt && now - cached.primaryCheckedAt < CACHE_TTL && cached?.primaryOk && cached?.base) {
      return cached.base;
    }
    const pPrimary = await probe(primarySeed);
    if (pPrimary.ok && pPrimary.origin) {
      cache[site.id] = {
        base: pPrimary.origin,
        t: now,
        primaryCheckedAt: now,
        primaryOk: true,
      };
      saveCache(cache);
      return pPrimary.origin;
    }
  }

  if (cached?.base && now - cached.t < CACHE_TTL) {
    return cached.base;
  }
  if (cached?.base) {
    const p = await probe(cached.base);
    if (p.ok && p.origin) {
      cache[site.id] = { base: p.origin, t: now, primaryCheckedAt: now, primaryOk: false };
      saveCache(cache);
      return p.origin;
    }
  }
  for (const seed of (site.seeds || []).slice(1)) {
    const p = await probe(seed);
    if (p.ok && p.origin) {
      cache[site.id] = { base: p.origin, t: now, primaryCheckedAt: now, primaryOk: false };
      saveCache(cache);
      return p.origin;
    }
  }
  if (site.mirrorsUrl) {
    try {
      const r = await axios.get(site.mirrorsUrl, { timeout: 10000, headers: { 'User-Agent': UA } });
      for (const host of extractDomains(r.data)) {
        const p = await probe(`https://${host}`);
        if (p.ok && p.origin) {
          cache[site.id] = { base: p.origin, t: now, primaryCheckedAt: now, primaryOk: false };
          saveCache(cache);
          return p.origin;
        }
      }
    } catch (_) {}
  }
  return primarySeed || cached?.base || '';
}

async function refresh(site) {
  const cache = loadCache();
  delete cache[site.id];
  saveCache(cache);
  return resolve(site);
}

module.exports = { resolve, refresh, probe, extractDomains, loadCache };
