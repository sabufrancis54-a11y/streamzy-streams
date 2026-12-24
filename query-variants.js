'use strict';

const SearchEngine = require('./search-engine');

function normalizeAnimeQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\b(?:s\d{1,2}e\d{1,3}|s\d{1,2}|season\s*\d{1,2}|ep\.?\s*\d{1,3}|episode\s*\d{1,3}|batch|mkv|hindi|english|tamil|malayalam|telugu|dubbed|subbed|dual\s*audio|multi\s*audio|web-?dl|bluray|hevc|x265|x264|4k|1080p|720p|480p)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || raw;
}

/**
 * Make a small, deterministic set of high-value search variants.
 * The compact form is deliberately second so joined titles such as
 * "Ray Gunn" -> "RayGunn" are queried before lower-value URL patterns.
 */
function buildQueryVariants(query, siteId = '') {
  const raw = String(query || '').trim();
  if (!raw) return [''];

  const effective = siteId === 'pikahd' ? (normalizeAnimeQuery(raw) || raw) : raw;
  const compact = effective.replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
  const variants = [];
  const seen = new Set();
  const add = (value) => {
    const candidate = String(value || '').trim();
    const key = candidate.toLocaleLowerCase();
    if (candidate && !seen.has(key)) {
      seen.add(key);
      variants.push(candidate);
    }
  };

  add(raw);
  add(effective);
  if (compact.length >= 3 && compact.toLocaleLowerCase() !== raw.toLocaleLowerCase()) add(compact);

  // A hyphenated spelling is useful to path-based CMS search routes. Keep it
  // as a final fallback rather than spending the first request budget on it.
  const tokens = SearchEngine.tokens(effective);
  if (tokens.length > 1) add(tokens.join('-'));

  return variants.slice(0, 3);
}

module.exports = { buildQueryVariants, normalizeAnimeQuery };
