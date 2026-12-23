'use strict';

const SHARED_EMBED_HOSTS = [
  'hubcloud.mov', 'hubcloud.one', 'hubcloud.cx', 'hubcloud.ink',
  'hubcloud.dad', 'hubcloud.xyz', 'hubcloud.club', 'hubcloud.day', 'hubcloud.fans',
  'gamerxyt.com',
  'pixeldrain.dev', 'pixeldrain.com', 'pixeldrain.net',
  'gdflix.io', 'gdflix.dev', 'gdflix.dad', 'gdflix.vip', 'new12.gdflix.io',
  'gofile.io',
  'drive.google.com', 'drive.usercontent.google.com', 'video-downloads.googleusercontent.com',
  'workers.dev', 'r2.dev',
  'streamtape.com', 'doodstream.com', 'dood.la', 'filemoon.sx',
  'mega.nz', 'mediafire.com', '1fichier.com', 'instadl.rest',
];

const KATMOVIEHD_EMBED_HOSTS = [
  ...SHARED_EMBED_HOSTS,
  'kmhd.net',
  'links.kmhd.me',
];

module.exports = [
  {
    id: 'mallumv',
    name: 'MalluMV',
    seeds: ['https://mallumv.study'],
    searchPaths: ['/search/{q}', '/?s={q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'dvdplay',
    name: 'DVDPlay',
    seeds: ['https://dvdplay.love'],
    searchPaths: ['/?s={q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'movienation',
    name: 'MovieNation',
    skipInSearch: false,
    seeds: [
      'https://www.movienation.top',
      'https://movienation.top',
      // 'https://movienation.mom', // 403 on probes
    ],
    searchPaths: [
      '/feeds/posts/summary?alt=json&q={q}&max-results=25',
      '/search?q={q}',
      '/?s={q}',
    ],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'pikahd',
    name: 'PikaHD',
    types: ['anime'],
    skipInSearch: true, // SvelteKit SPA shell; no static HTML cards or public API
    seeds: ['https://new.pikahd.co', 'https://pikahd.co'],
    searchPaths: ['/?s={q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'katmoviehd',
    name: 'KatMovieHD',
    seeds: ['https://new3.katmoviehd.top', 'https://katmoviehd.top'],
    searchPaths: ['/?s={q}'],
    embedHosts: KATMOVIEHD_EMBED_HOSTS,
  },
];
```[cite: 8]

Deploy and verify with:

```powershell
cd C:\Users\USER\stremio-adult-scraper
node -c sites.js
git add sites.js
git commit -m "fix(sites): use /search/{q} first for mallumv and prune dead seeds"
git push origin main
