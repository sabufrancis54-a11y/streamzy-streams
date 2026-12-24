'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const CACHE_FILE = path.join(__dirname, '.cache', 'domains.json');
const CACHE_TTL = 10 * 60 * 1000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const _failUntil = new Map();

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
      timeout: 8000,
      maxRedirects: 6,
      validateStatus: () => true,
      headers: { 'User-Agent': UA },
    });
    const finalUrl =
      res.request?.res?.responseUrl ||
      res.request?._redirectable?._currentUrl ||
      url;
    let origin = null;
    try { origin = new URL(finalUrl).origin; } catch (_) {}
    const ok = res.status >= 200 && res.status < 400 && !!origin;
    return { ok, origin, status: res.status, serverError: res.status >= 500 };
  } catch (err) {
    return { ok: false, error: err.message, serverError: false };
  }
}

function extractDomains(text) {
  const out = new Set();
  const re = /https?:\/\/([a-z0-9][a-z0-9.-]+\.[a-z]{2,})/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) out.add(m[1].toLowerCase());
  return [...out];
}

async function resolve(site) {
  const now = Date.now();
  const cooled = _failUntil.get(site.id);
  if (cooled && now < cooled.until) {
    return cooled.base || (site.seeds && site.seeds[0]) || '';
  }

  const cache = loadCache();
  const cached = cache[site.id];
  if (cached && now - cached.t < CACHE_TTL && cached.base) {
    return cached.base;
  }

  const candidates = [...(cached?.base ? [cached.base] : []), ...(site.seeds || [])];
  for (const seed of candidates) {
    const p = await probe(seed);
    if (p.ok && p.origin) {
      cache[site.id] = { base: p.origin, t: now };
      saveCache(cache);
      _failUntil.delete(site.id);
      return p.origin;
    }
  }

  if (site.mirrorsUrl) {
    try {
      const r = await axios.get(site.mirrorsUrl, { timeout: 7000, headers: { 'User-Agent': UA } });
      for (const host of extractDomains(r.data)) {
        const p = await probe(`https://${host}`);
        if (p.ok && p.origin) {
          cache[site.id] = { base: p.origin, t: now };
          saveCache(cache);
          _failUntil.delete(site.id);
          return p.origin;
        }
      }
    } catch (_) {}
  }

  const had500 = /mallumv\.live/i.test((site.seeds || []).join(' '));
  const fallback = cached?.base || (site.seeds && site.seeds[0]) || '';
  _failUntil.set(site.id, { until: now + (had500 ? 180 * 1000 : 60 * 1000), base: fallback });
  return fallback;
}

async function refresh(site) {
  _failUntil.delete(site.id);
  const cache = loadCache();
  delete cache[site.id];
  saveCache(cache);
  return resolve(site);
}

module.exports = { resolve, refresh, probe, extractDomains, loadCache };
