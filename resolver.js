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
      timeout: Number(process.env.DOMAIN_PROBE_TIMEOUT_MS) || 4500,
      maxRedirects: 6,
      maxContentLength: 2 * 1024 * 1024,
      validateStatus: () => true,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
    });
    const finalUrl = res.request?.res?.responseUrl || res.request?._redirectable?._currentUrl || url;
    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
    let origin = null;
    try { origin = new URL(finalUrl).origin; } catch (_) {}
    const challenge = /just a moment|checking your browser|cf-browser-verification|captcha|verify you are human|access denied/i.test(body.slice(0, 16000));
    const ok = res.status >= 200 && res.status < 400 && !!origin && !challenge && body.length > 20;
    return {
      ok, origin, status: res.status, contentType,
      reason: challenge ? 'challenge-page' : (res.status < 200 || res.status >= 400 ? `http-status-${res.status}` : (!body.length ? 'empty-body' : 'ok')),
    };
  } catch (err) {
    return { ok: false, reason: err.message || 'probe-failed', error: err.message };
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
  if (cooled && now < cooled.until) return cooled.base || (site.seeds && site.seeds[0]) || '';

  const cache = loadCache();
  const cached = cache[site.id];
  if (cached && now - cached.t < CACHE_TTL && cached.base) return cached.base;

  const candidates = [...new Set([...(cached?.base ? [cached.base] : []), ...(site.seeds || [])].filter(Boolean))];
  const probeLimit = Math.max(1, Math.min(12, Number(process.env.MAX_DOMAIN_PROBES) || 8));
  const selected = candidates.slice(0, probeLimit);
  const checks = await Promise.all(selected.map(async (seed) => ({ seed, result: await probe(seed) })));
  const winner = checks.find((entry) => entry.result.ok && entry.result.origin);
  if (winner) {
    cache[site.id] = { base: winner.result.origin, t: now, status: winner.result.status };
    saveCache(cache);
    _failUntil.delete(site.id);
    return winner.result.origin;
  }

  if (site.mirrorsUrl) {
    try {
      const r = await axios.get(site.mirrorsUrl, { timeout: 7000, headers: { 'User-Agent': UA } });
      const hosts = extractDomains(r.data).slice(0, probeLimit);
      const mirrorChecks = await Promise.all(hosts.map(async (host) => ({ host, result: await probe(`https://${host}`) })));
      const mirrorWinner = mirrorChecks.find((entry) => entry.result.ok && entry.result.origin);
      if (mirrorWinner) {
        cache[site.id] = { base: mirrorWinner.result.origin, t: now, status: mirrorWinner.result.status };
        saveCache(cache);
        _failUntil.delete(site.id);
        return mirrorWinner.result.origin;
      }
    } catch (_) {}
  }

  const fallback = cached?.base || (site.seeds && site.seeds[0]) || '';
  _failUntil.set(site.id, { until: now + 60 * 1000, base: fallback });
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
