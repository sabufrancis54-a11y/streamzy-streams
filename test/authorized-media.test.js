'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Media = require('../authorized-media');

test('extracts direct media URLs only from provider or explicitly approved media hosts', () => {
  const html = `
    <video controls src="/media/ray-gunn-1080p.mp4"></video>
    <source src="https://cdn.owned.example/hls/ray-gunn.m3u8?token=fixture" type="application/x-mpegURL">
    <meta property="og:video" content="https://cdn.owned.example/dash/ray-gunn.mpd">
    <a href="https://fileshare.example/download/ray-gunn">landing page</a>
    <iframe src="https://unapproved.example/player/ray-gunn.mp4"></iframe>
    <script>const player = { file: "https:\\/\\/cdn.owned.example\\/media\\/ray-gunn.webm" };</script>
  `;
  const urls = Media.extractDirectMediaUrls(html, 'https://catalog.owned.example/title/ray-gunn', {
    seeds: ['https://catalog.owned.example'],
    mediaHosts: ['cdn.owned.example'],
  }, {});

  assert(urls.includes('https://catalog.owned.example/media/ray-gunn-1080p.mp4'));
  assert(urls.some((url) => url.startsWith('https://cdn.owned.example/hls/ray-gunn.m3u8')));
  assert(urls.includes('https://cdn.owned.example/dash/ray-gunn.mpd'));
  assert(urls.includes('https://cdn.owned.example/media/ray-gunn.webm'));
  assert(!urls.some((url) => url.includes('fileshare.example')));
  assert(!urls.some((url) => url.includes('unapproved.example')));
});

test('provider page URLs must belong to a configured source domain', () => {
  const site = { seeds: ['https://catalog.owned.example'] };
  assert.equal(Media.isAllowedProviderPage('https://www.catalog.owned.example/title/one', site), true);
  assert.equal(Media.isAllowedProviderPage('https://attacker.example/title/one', site), false);
  assert.equal(Media.isAllowedProviderPage('http://127.0.0.1/internal', site), false);
});

test('direct media detector rejects landing pages and non-http protocols', () => {
  assert.equal(Media.isDirectMediaUrl('https://cdn.example/video/movie.mp4?token=x'), true);
  assert.equal(Media.isDirectMediaUrl('https://files.example/d/abc123'), false);
  assert.equal(Media.isDirectMediaUrl('javascript:alert(1)'), false);
});
