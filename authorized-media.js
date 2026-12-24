'use strict';

const MEDIA_EXT_RE = /\.(?:m3u8|mp4|mkv|webm|m4v|mov|mpd)(?:$|[?#])/i;

function hostnameFrom(value) {
  try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); }
  catch (_) { return ''; }
}

function hostMatches(hostname, allowedHosts) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  for (const raw of allowedHosts || []) {
    const allowed = String(raw || '').toLowerCase().replace(/^www\./, '').trim();
    if (allowed && (host === allowed || host.endsWith(`.${allowed}`))) return true;
  }
  return false;
}

function isDirectMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && MEDIA_EXT_RE.test(`${url.pathname}${url.search}${url.hash}`);
  } catch (_) {
    return false;
  }
}

function configuredMediaHosts(site, env = process.env) {
  const fromSite = Array.isArray(site?.mediaHosts) ? site.mediaHosts : [];
  const fromEnv = String(env.ALLOWED_MEDIA_HOSTS || '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  return [...new Set([...fromSite, ...fromEnv].map((host) => String(host).toLowerCase().replace(/^www\./, '')))];
}

function isAllowedProviderPage(pageUrl, site) {
  let parsed;
  try { parsed = new URL(pageUrl); }
  catch (_) { return false; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;

  const seedHosts = (site?.seeds || []).map(hostnameFrom).filter(Boolean);
  const pageHosts = [...seedHosts, ...(site?.pageHosts || [])];
  return hostMatches(parsed.hostname, pageHosts);
}

function readAttribute(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tag.match(new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

function extractDirectMediaUrls(html, pageUrl, site, env = process.env) {
  const rawHtml = String(html || '').replace(/\\u002f/gi, '/').replace(/\\\//g, '/');
  const allowed = [hostnameFrom(pageUrl), ...configuredMediaHosts(site, env)].filter(Boolean);
  const found = new Set();
  const add = (rawValue) => {
    const value = String(rawValue || '').trim().replace(/&amp;/g, '&');
    if (!value || /^(?:data:|blob:|javascript:)/i.test(value)) return;
    let absolute;
    try { absolute = new URL(value, pageUrl); }
    catch (_) { return; }
    if (!isDirectMediaUrl(absolute.toString())) return;
    if (!hostMatches(absolute.hostname, allowed)) return;
    found.add(absolute.toString());
  };

  // Only inspect elements that explicitly declare a media URL. Download-host
  // landing pages, iframes, redirectors, shorteners and script navigations are
  // intentionally not unwrapped into streams.
  const tagPattern = /<(video|source|meta|a)\b[^>]*>/gi;
  let match;
  while ((match = tagPattern.exec(rawHtml)) !== null) {
    const tag = match[0];
    const type = match[1].toLowerCase();
    if (type === 'video' || type === 'source') {
      add(readAttribute(tag, 'src'));
    } else if (type === 'meta') {
      const key = `${readAttribute(tag, 'property')} ${readAttribute(tag, 'name')}`.toLowerCase();
      if (/og:video|twitter:player:stream|video:secure_url/.test(key)) add(readAttribute(tag, 'content'));
    } else if (type === 'a') {
      add(readAttribute(tag, 'href'));
    }
  }

  // Some first-party players serialize direct media URLs in JSON config.
  // The extension + host checks still apply; arbitrary host links are ignored.
  const scriptUrls = rawHtml.match(/https?:\/\/[^\s"'<>\\]+/gi) || [];
  for (const value of scriptUrls) add(value.replace(/[),;]+$/, ''));

  return [...found];
}

module.exports = {
  MEDIA_EXT_RE,
  hostMatches,
  isDirectMediaUrl,
  configuredMediaHosts,
  isAllowedProviderPage,
  extractDirectMediaUrls,
};
