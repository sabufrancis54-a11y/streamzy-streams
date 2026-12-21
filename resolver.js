'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const CACHE_FILE = path.join(__dirname, '.cache', 'domains.json');
const CACHE_TTL = 60 * 60 * 1000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
      timeout: 12000,
      maxRedirects: 8,
      validateStatus: () => true,
      headers: { 'User-Agent': UA },
    });
    const finalUrl =
      (res.request && res.request.res && res.request.res.responseUrl) ||
      (res.request && res.request._redirectable && res.request._redirectable._currentUrl) ||
      url;
    let origin = null;
    try { origin = new URL(finalUrl).origin; } catch (_) {}
    return { ok: res.status < 400 && !!origin, origin, status: res.status };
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

  if (cached && now - cached.t < 10 * 60 * 1000) {
    return cached.base;
  }
  if (cached && cached.base) {
    const p = await probe(cached.base);
    if (p.ok) {
      cache[site.id] = { base: p.origin, t: now };
      saveCache(cache);
      return p.origin;
    }
  }

  for (const seed of site.seeds || []) {
    const p = await probe(seed);
    if (p.ok && p.origin) {
      cache[site.id] = { base: p.origin, t: now };
      saveCache(cache);
      return p.origin;
    }
  }

  if (site.mirrorsUrl) {
    try {
      const r = await axios.get(site.mirrorsUrl, {
        timeout: 10000,
        headers: { 'User-Agent': UA },
      });
      for (const host of extractDomains(r.data)) {
        const p = await probe('https://' + host);
        if (p.ok && p.origin) {
          cache[site.id] = { base: p.origin, t: now };
          saveCache(cache);
          return p.origin;
        }
      }
    } catch (_) {}
  }

  if (cached && cached.base) return cached.base;
  return site.seeds[0];
}

async function refresh(site) {
  const cache = loadCache();
  delete cache[site.id];
  saveCache(cache);
  return resolve(site);
}

module.exports = { resolve, refresh, probe, extractDomains, loadCache };