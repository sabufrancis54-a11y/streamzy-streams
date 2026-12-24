'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

test('server manifest advertises combined search catalogs and all configured sources', async () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const originalLoad = Module._load;
  const routes = new Map();
  const providerCalls = [];
  const providerQueries = [];
  const app = {
    use() {},
    set() {},
    get(route, handler) { routes.set(route, handler); },
    listen() { return { close() {} }; },
  };
  const express = () => app;
  const axios = { get: async () => ({ data: {} }), post: async () => ({ data: {} }) };
  const cheerio = { load: () => ({}) };
  const scraper = {
    searchSite: async () => [],
    searchSiteWithMeta: async (site, query) => {
      providerCalls.push(site.id);
      providerQueries.push(query);
      if (site.id === 'movienation') throw new Error('mock provider outage');
      const results = {
        mallumv: [{ title: 'Ray Gunn 2025', pageUrl: 'https://mallumv.example/ray-gunn-2025' }],
        dvdplay: [{ title: 'RayGunn (2025)', pageUrl: 'https://dvdplay.example/raygunn-2025' }],
        katmoviehd: [{ title: 'Ray Gunners', pageUrl: 'https://katmoviehd.example/ray-gunners' }],
      };
      return { items: results[site.id] || [], debug: { probes: [{ htmlLen: 300, target: site.id }] } };
    },
    extractStreams: async () => ({ streams: [], responseHosts: [] }),
    clearCache() {},
    cleanTitle: (title) => title || 'Untitled',
    decodeHtmlEntities: (value) => value,
    isBlockedUrl: () => false,
    fetchHtmlWithFallback: async () => ({ html: '', finalUrl: '' }),
  };

  Module._load = function(request, parent, isMain) {
    if (request === 'express') return express;
    if (request === 'cors') return () => (_req, _res, next) => next && next();
    if (request === 'axios') return axios;
    if (request === 'cheerio') return cheerio;
    if (request === './scraper' && parent?.filename === serverPath) return scraper;
    if (request === './resolver' && parent?.filename === serverPath) return { resolve: async () => '' };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[serverPath];
    require(serverPath);
  } finally {
    Module._load = originalLoad;
  }

  const manifestHandler = routes.get('/manifest.json');
  assert.equal(typeof manifestHandler, 'function');
  let payload;
  const res = { setHeader() {}, json(value) { payload = value; } };
  await manifestHandler({ protocol: 'https', headers: {}, get: () => 'test.local' }, res);

  assert.equal(payload.version, '4.8.3');
  assert(payload.catalogs.some((c) => c.id === 'streamzy_global_movie' && c.type === 'movie'));
  assert(payload.catalogs.some((c) => c.id === 'streamzy_global_series' && c.type === 'series'));
  assert(payload.catalogs.find((c) => c.id === 'streamzy_global_movie').extraSupported.includes('search'));
  assert(payload.catalogs.find((c) => c.id === 'streamzy_global_series').extraSupported.includes('search'));
  assert.deepEqual(payload.resources, ['catalog', 'meta', 'stream']);
  assert.deepEqual(payload.types, ['movie', 'series']);
  assert(!payload.catalogs.find((c) => c.id === 'scrape_mallumv').extraSupported.includes('search'), 'source catalogs must not duplicate global search requests');
  for (const id of ['mallumv', 'dvdplay', 'movienation', 'pikahd', 'katmoviehd']) {
    assert(payload.catalogs.some((c) => c.id.endsWith(id)), `missing catalog for ${id}`);
  assert(payload.catalogs.some((c) => c.id === `scrape_${id}`), `missing movie catalog for ${id}`);
  }

  const globalCatalogHandler = routes.get('/catalog/:type/:id/:extra.json');
  let catalogPayload;
  const catalogRes = { json(value) { catalogPayload = value; } };
  await globalCatalogHandler({
    params: { type: 'movie', id: 'streamzy_global_movie', extra: '' },
    query: { search: 'Ray Gunn', skip: '0' },
    protocol: 'https',
    headers: {},
    get: () => 'test.local',
  }, catalogRes);

  assert.equal(catalogPayload.metas.length, 1, 'same title from two sources should appear once');
  assert.equal(catalogPayload.metas[0].name, 'Ray Gunn 2025');
  assert.match(catalogPayload.metas[0].description, /MalluMV, DVDPlay/);
  assert(providerCalls.includes('mallumv'));
  assert(providerCalls.includes('dvdplay'));
  assert(providerCalls.includes('movienation'), 'provider errors should be isolated, not skipped');
  assert(providerCalls.includes('katmoviehd'));
  assert(providerCalls.includes('pikahd'), 'anime provider must also be searched for movie titles, including anime films');

  await globalCatalogHandler({
    params: { type: 'movie', id: 'streamzy_global_movie', extra: 'search=Law & Order' },
    query: {},
    originalUrl: '/catalog/movie/streamzy_global_movie/search=Law%20%26%20Order.json',
    protocol: 'https',
    headers: {},
    get: () => 'test.local',
  }, { json() {} });
  assert(providerQueries.includes('Law & Order'), 'encoded ampersands must survive Stremio extra parsing');

  const homeHandler = routes.get('/');
  let homeHtml = '';
  const homeRes = { type() { return this; }, send(value) { homeHtml = value; } };
  await homeHandler({ protocol: 'https', headers: {}, get: () => 'test.local' }, homeRes);
  assert.match(homeHtml, /stremio:\/\/test\.local\/manifest\.json/);
});
