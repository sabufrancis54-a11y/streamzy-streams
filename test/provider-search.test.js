'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// The focused parser/search tests mock transport and avoid requiring live network
// services. Production dependencies are still declared and installed by npm ci.
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'axios') {
    return {
      create: () => ({ get: async () => { throw new Error('unexpected transport call'); } }),
      get: async () => { throw new Error('unexpected transport call'); },
      post: async () => { throw new Error('unexpected transport call'); },
    };
  }
  if (request === 'cheerio') return { load: () => { throw new Error('unexpected HTML parse in structured fixture test'); } };
  return originalLoad.call(this, request, parent, isMain);
};
const scraper = require('../scraper');
const resolver = require('../resolver');
Module._load = originalLoad;

test('parses Blogger JSONP feeds and returns matching post links', () => {
  const payload = 'streamzyFeed({"feed":{"entry":[{"title":{"$t":"Mutiny (2026)"},"link":[{"rel":"alternate","href":"https://blog.example/2026/01/mutiny.html"}],"media$thumbnail":{"url":"https://img.example/mutiny.jpg"}}]}});';
  const items = [];
  const result = scraper.extractStructuredSearchEntries(
    payload,
    'https://blog.example/feeds/posts/summary?alt=json-in-script&q=Mutiny',
    'Mutiny',
    new Set(),
    items
  );
  assert.equal(result.recognized, true);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Mutiny (2026)');
  assert.equal(items[0].pageUrl, 'https://blog.example/2026/01/mutiny.html');
});

test('parses WordPress REST search results', () => {
  const items = [];
  const result = scraper.extractStructuredSearchEntries(
    JSON.stringify([{ title: { rendered: 'Mutiny (2026)' }, url: 'https://wp.example/mutiny-2026/' }]),
    'https://wp.example/wp-json/wp/v2/search?search=Mutiny',
    'Mutiny',
    new Set(),
    items
  );
  assert.equal(result.recognized, true);
  assert.equal(items.length, 1);
  assert.match(items[0].pageUrl, /mutiny-2026/);
});

test('search checks provider seeds beyond the first two domains', async () => {
  const originalResolve = resolver.resolve;
  const originalGet = scraper.http.get;
  const site = {
    id: 'fixture-multi-mirror',
    name: 'Fixture Provider',
    seeds: [
      'https://mirror-one.example',
      'https://mirror-two.example',
      'https://mirror-three.example',
    ],
    searchPaths: ['/wp-json/wp/v2/search?search={q}&per_page=50'],
  };

  resolver.resolve = async () => site.seeds[0];
  const seenQueries = [];
  scraper.http.get = async (url) => {
    const parsed = new URL(url);
    const query = parsed.searchParams.get('search') || '';
    seenQueries.push({ host: parsed.hostname, query });
    const isTarget = parsed.hostname === 'mirror-three.example' && query === 'RayGunn';
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      data: isTarget
        ? [{ title: { rendered: 'RayGunn (2025)' }, url: 'https://mirror-three.example/raygunn-2025/' }]
        : { items: [], source: 'fixture-empty-response' },
      request: { res: { responseUrl: url } },
    };
  };

  try {
    const result = await scraper.searchSiteWithMeta(site, 'Ray Gunn');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].title, 'RayGunn (2025)');
    assert(result.debug.bases.includes('https://mirror-three.example'));
    assert(result.debug.targetsAttempted >= 3);
    assert(seenQueries.some((entry) => entry.host === 'mirror-three.example' && entry.query === 'RayGunn'), 'compact spelling must reach the third mirror');
  } finally {
    resolver.resolve = originalResolve;
    scraper.http.get = originalGet;
    scraper.clearCache();
  }
});
