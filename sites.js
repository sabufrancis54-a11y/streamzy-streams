// sites.js
'use strict';

const SHARED_EMBED_HOSTS = [
  'hubcloud.mov', 'hubcloud.one', 'hubcloud.cx', 'hubcloud.ink',
  'hubcloud.dad', 'hubcloud.xyz', 'hubcloud.club', 'hubcloud.day', 'hubcloud.fans',
  'gamerxyt.com',
  'pixeldrain.dev', 'pixeldrain.com', 'pixeldrain.net',
  'gdflix.io', 'gdflix.dev', 'gdflix.dad', 'gdflix.vip',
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
    seeds: [
      'https://mallumv.study',
      'https://mallumv.live',
      'https://mallumv.xyz',
      'https://mallumv.cc',
      'https://mallumv.to',
      'https://mallumv.fyi',
    ],
    searchPaths: ['/search/{q}', '/search.php?q={q}', '/?s={q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'dvdplay',
    name: 'DVDPlay',
    seeds: [
      'https://dvdplay.love',
      'https://dvdplay.cc',
      'https://dvdplay.to',
      'https://dvdplay.site',
      'https://dvdplay.xyz',
    ],
    searchPaths: ['/search/{q}', '/?s={q}', '/search.php?q={q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'movienation',
    name: 'MovieNation',
    skipInSearch: true,
    seeds: [
      'https://moviesnation.mom',
      'https://movienation.top',
      'https://movienation.mom',
      'https://movienation.site',
    ],
    searchPaths: [
      '/index.php?do=search&subaction=search&story={q}',
      '/?s={q}',
      '/search?q={q}',
      '/?q={q}',
    ],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'pikahd',
    name: 'PikaHD',
    types: ['anime', 'series', 'movie'],
    seeds: ['https://new.pikahd.co', 'https://pikahd.co', 'https://pikahd.life'],
    searchPaths: ['/?s={q}', '/search/{q}'],
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'katmoviehd',
    name: 'KatMovieHD',
    seeds: ['https://new3.katmoviehd.top', 'https://katmoviehd.top'],
    searchPaths: ['/?s={q}', '/search/{q}'],
    embedHosts: KATMOVIEHD_EMBED_HOSTS,
  },
];
