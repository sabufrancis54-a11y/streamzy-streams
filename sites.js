'use strict';

const SHARED_EMBED_HOSTS = [
  'hubcloud.mov', 'hubcloud.one', 'hubcloud.cx', 'hubcloud.ink',
  'hubcloud.dad', 'hubcloud.xyz', 'hubcloud.club', 'hubcloud.day', 'hubcloud.fans',
  'gamerxyt.com',
  'pixeldrain.dev', 'pixeldrain.com', 'pixeldrain.net',
  'gdflix.io', 'gdflix.dev', 'gdflix.dad', 'gdflix.vip', 'new11.gdflix.io', 'new12.gdflix.io',
  'gofile.io',
  'drive.google.com', 'drive.usercontent.google.com', 'drive.googleusercontent.com',
  'video-downloads.googleusercontent.com',
  'workers.dev', 'r2.dev',
  'streamtape.com', 'streamtape.net', 'doodstream.com', 'dood.la', 'filemoon.sx',
  'mega.nz', 'mediafire.com', '1fichier.com', 'instadl.rest', 'fastserver.instadl.rest',
];

const KATMOVIEHD_EMBED_HOSTS = [
  ...SHARED_EMBED_HOSTS,
  'kmhd.net',
  'links.kmhd.me',
  'get.kmhd.eu',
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
    searchPaths: ['/search.php?q={q}', '/search/{q}', '/?s={q}', '/wp-json/wp/v2/search?search={q}&per_page=50'],
    mediaHosts: [], // Add only CDN hostnames you own or are licensed to proxy.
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
    searchPaths: ['/?s={q}', '/search/{q}', '/wp-json/wp/v2/search?search={q}&per_page=50'],
    mediaHosts: [], // Add only CDN hostnames you own or are licensed to proxy.
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'movienation',
    name: 'MovieNation',
    skipInSearch: false,
    seeds: [
      'https://movienation.mom',
      'https://www.movienation.top',
      'https://movienation.top',
      'https://movienation.lol',
    ],
    searchPaths: [
      '/feeds/posts/summary?alt=json&q={q}&max-results=50',
      '/feeds/posts/default?alt=json&q={q}&max-results=50',
      '/feeds/posts/summary?alt=json-in-script&callback=streamzyFeed&q={q}&max-results=50',
      '/search?q={q}',
      '/?s={q}',
    ],
    mediaHosts: [], // Add only CDN hostnames you own or are licensed to proxy.
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'pikahd',
    name: 'PikaHD',
    types: ['anime'],
    skipInSearch: false,
    seeds: [
      'https://new.pikahd.co',
      'https://pikahd.co',
      'https://www.pikahd.co',
    ],
    searchPaths: ['/?s={q}', '/search?q={q}', '/wp-json/wp/v2/search?search={q}&per_page=50'],
    mediaHosts: [], // Add only CDN hostnames you own or are licensed to proxy.
    embedHosts: SHARED_EMBED_HOSTS,
  },
  {
    id: 'katmoviehd',
    name: 'KatMovieHD',
    seeds: [
      'https://new3.katmoviehd.top',
      'https://katmoviehd.top',
      'https://katmoviehd.ms',
      'https://katmoviehd.fi',
    ],
    searchPaths: ['/?s={q}', '/search/{q}', '/wp-json/wp/v2/search?search={q}&per_page=50'],
    mediaHosts: [], // Add only CDN hostnames you own or are licensed to proxy.
    embedHosts: KATMOVIEHD_EMBED_HOSTS,
  },
];
