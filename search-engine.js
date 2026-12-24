'use strict';

// Provider-agnostic title matching. This module only ranks metadata already
// returned by a source; it does not fetch pages or resolve download links.

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with', 'at', 'by',
]);

const RELEASE_NOISE = new Set([
  'web', 'webdl', 'webrip', 'hdrip', 'bluray', 'bdrip', 'brrip', 'dvdrip',
  'predvd', 'cam', 'camrip', 'dubbed', 'subbed', 'dual', 'audio', 'multi',
  'lang', 'dl', '4k', '2160p', '1440p', '1080p', '720p', '480p', '360p',
  'hevc', 'x265', 'x264', 'h265', 'h264', 'av1', 'atmos', 'esub', 'hq',
  'untouched', 'full', 'movie', 'series', 'episode', 'season', 'batch',
]);

const CONTEXT_RE = /\b(?:s(?:eason)?\s*\d{1,2}\s*e(?:p(?:isode)?)?\s*\d{1,3}|s\d{1,2}e\d{1,3}|season\s*\d{1,2}|episode\s*\d{1,3}|ep\.?\s*\d{1,3})\b/gi;
const LANGUAGE_WORDS = new Set(['malayalam', 'tamil', 'hindi', 'telugu', 'kannada', 'english', 'japanese', 'korean', 'french', 'spanish', 'german', 'arabic', 'chinese']);
const YEAR_RE = /\b(?:19|20)\d{2}\b/g;

function asciiFold(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .replace(/[’']/g, '')
    .replace(/&/g, ' and ')
    .toLowerCase();
}

function normalizeTitle(value) {
  return asciiFold(value)
    .replace(CONTEXT_RE, ' ')
    .replace(YEAR_RE, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactTitle(value) {
  return normalizeTitle(value).replace(/\s+/g, '');
}

function tokens(value) {
  const result = normalizeTitle(value)
    .split(' ')
    .filter((token) => (token.length >= 2 || /[^\x00-\x7F]/u.test(token)) && !STOP_WORDS.has(token) && !RELEASE_NOISE.has(token));
  while (result.length > 2 && LANGUAGE_WORDS.has(result[result.length - 1])) result.pop();
  return result;
}

function collectCandidateTitles(candidate) {
  if (typeof candidate === 'string') return [candidate];
  if (!candidate || typeof candidate !== 'object') return [];
  const fields = [
    candidate.title, candidate.name, candidate.originalTitle, candidate.original_title,
    candidate.label, candidate.pageTitle, candidate.page_title, candidate.slug,
  ];
  for (const field of ['aliases', 'aka', 'alternativeTitles', 'alternateTitles', 'akaTitles']) {
    const value = candidate[field];
    if (Array.isArray(value)) fields.push(...value);
    else if (typeof value === 'string') fields.push(value);
  }
  return fields.filter((value) => typeof value === 'string' && value.trim());
}

function levenshteinAtMostTwo(a, b) {
  if (a === b) return 0;
  const left = Array.from(a);
  const right = Array.from(b);
  if (Math.abs(left.length - right.length) > 2) return 3;
  if (!left.length || !right.length) return 3;
  let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  let curr = new Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      rowMin = Math.min(rowMin, curr[j]);
    }
    if (rowMin > 2) return 3;
    [prev, curr] = [curr, prev];
  }
  return prev[right.length];
}

function tokenSimilarity(queryToken, candidateToken) {
  if (queryToken === candidateToken) return 1;
  const shorter = queryToken.length <= candidateToken.length ? queryToken : candidateToken;
  const longer = queryToken.length > candidateToken.length ? queryToken : candidateToken;
  if (shorter.length >= 5 && longer.startsWith(shorter)) return 0.88;
  if (shorter.length >= 5) {
    const distance = levenshteinAtMostTwo(queryToken, candidateToken);
    if (distance === 1) return 0.82;
    if (distance === 2 && shorter.length >= 8) return 0.72;
  }
  return 0;
}

function extractYear(value) {
  const match = String(value ?? '').match(YEAR_RE);
  return match ? match[0] : '';
}

function titleMatch(candidate, query, { includeArchive = false, broad = false } = {}) {
  const queryText = String(query ?? '').trim();
  const qTokens = tokens(queryText);
  const compactQuery = compactTitle(queryText);
  if (!queryText || (!qTokens.length && compactQuery.length < 2)) {
    return { matched: false, score: 0, coverage: 0, hits: 0, total: qTokens.length, reason: 'empty-query' };
  }
  const candidateTitles = collectCandidateTitles(candidate);
  if (candidate && typeof candidate === 'object' && candidate.pageUrl) {
    try {
      const last = new URL(candidate.pageUrl).pathname.split('/').filter(Boolean).pop() || '';
      candidateTitles.push(decodeURIComponent(last).replace(/^page-\d+-+/i, '').replace(/\.(?:html?|php|aspx?)$/i, '').replace(/[-_]+/g, ' '));
    } catch (_) {}
  }
  if (!candidateTitles.length) return { matched: false, score: 0, coverage: 0, hits: 0, total: qTokens.length, reason: 'no-title' };

  let best = { matched: false, score: 0, coverage: 0, hits: 0, total: qTokens.length, reason: 'no-match' };
  const queryYear = extractYear(queryText);
  const isArchiveCandidate = Boolean(candidate && typeof candidate === 'object' && candidate.isArchive);
  for (const title of candidateTitles) {
    const normalized = normalizeTitle(title);
    const candidateCompact = normalized.replace(/\s+/g, '');
    const cTokens = tokens(title);
    const normalizedQuery = normalizeTitle(queryText);
    const joinedQueryTokens = qTokens.join('');
    const phraseInTitle = normalizedQuery.length >= 3 && ` ${normalized} `.includes(` ${normalizedQuery} `);
    const joinedTokenMatch = qTokens.length >= 2 && cTokens.some((token) => token === joinedQueryTokens);
    const compactTokenMatch = candidateCompact === compactQuery || joinedTokenMatch;
    const compactPhraseMatch = phraseInTitle || compactTokenMatch;

    let hits = 0;
    let tokenScore = 0;
    const used = new Set();
    for (const qToken of qTokens) {
      let bestSimilarity = 0;
      let bestIndex = -1;
      cTokens.forEach((cToken, index) => {
        if (used.has(index)) return;
        const similarity = tokenSimilarity(qToken, cToken);
        if (similarity > bestSimilarity) {
          bestSimilarity = similarity;
          bestIndex = index;
        }
      });
      if (bestSimilarity > 0) {
        hits += 1;
        tokenScore += bestSimilarity;
        used.add(bestIndex);
      }
    }

    let coverage = qTokens.length ? hits / qTokens.length : 0;
    if (compactPhraseMatch || compactTokenMatch) {
      hits = Math.max(hits, qTokens.length);
      coverage = 1;
      tokenScore = Math.max(tokenScore, qTokens.length);
    }

    const required = qTokens.length <= 2 ? qTokens.length : Math.max(2, Math.ceil(qTokens.length * 0.65));
    let matched = qTokens.length === 0
      ? (compactPhraseMatch || compactTokenMatch)
      : hits >= required && coverage >= (qTokens.length <= 2 ? 1 : 0.65);

    let tier = 'primary';
    if (!matched && (includeArchive || broad) && qTokens.length >= 2 && hits >= 1) {
      const longestToken = qTokens.slice().sort((a, b) => b.length - a.length)[0] || '';
      const hasStrongToken = cTokens.some((t) => t === longestToken || (longestToken.length >= 5 && t.startsWith(longestToken)));
      if (hasStrongToken && (broad || isArchiveCandidate)) {
        matched = true;
        tier = isArchiveCandidate ? 'archive' : 'broad';
      }
    }

    const candidateYear = extractYear(title);
    let yearAdjustment = 0;
    if (queryYear && candidateYear) yearAdjustment = queryYear === candidateYear ? 2 : -1.5;
    const exactPhraseBonus = compactPhraseMatch || compactTokenMatch ? 5 : 0;
    const tierPenalty = tier === 'primary' ? 0 : tier === 'archive' ? -1.5 : -2.5;
    const score = (tokenScore * 3) + exactPhraseBonus + yearAdjustment + tierPenalty - Math.max(0, cTokens.length - qTokens.length) * 0.08;

    if ((matched && !best.matched) || (matched === best.matched && score > best.score)) {
      best = {
        matched,
        score,
        coverage,
        hits,
        total: qTokens.length,
        tier,
        reason: matched ? (tier === 'primary' ? 'title-match' : `${tier}-match`) : 'insufficient-overlap',
        title,
      };
    }
  }
  return best;
}

function canonicalKey(candidate) {
  const titles = collectCandidateTitles(candidate);
  const primary = titles[0] || '';
  const normalized = tokens(primary).join('');
  const year = extractYear(primary);
  return `${normalized}|${year}`;
}

function rankCandidates(candidates, query, opts = {}) {
  return (Array.isArray(candidates) ? candidates : [])
    .map((candidate) => ({ candidate, ...titleMatch(candidate, query, opts) }))
    .filter((entry) => entry.matched)
    .sort((a, b) => b.score - a.score || String(a.candidate.title || a.candidate.name || '').localeCompare(String(b.candidate.title || b.candidate.name || '')));
}

function dedupeCandidates(candidates, query, opts = {}) {
  const ranked = rankCandidates(candidates, query, opts);
  const output = [];
  const seenUrls = new Set();
  const seenTitles = new Set();
  for (const entry of ranked) {
    const item = entry.candidate;
    let urlKey = '';
    try {
      const url = new URL(item.pageUrl);
      url.hash = '';
      urlKey = url.toString().replace(/\/$/, '').toLowerCase();
    } catch (_) {}
    const titleKey = canonicalKey(item);
    if ((urlKey && seenUrls.has(urlKey)) || (titleKey && seenTitles.has(titleKey))) continue;
    if (urlKey) seenUrls.add(urlKey);
    if (titleKey) seenTitles.add(titleKey);
    output.push({ ...entry, candidate: item });
  }
  return output;
}

module.exports = {
  normalizeTitle, compactTitle, tokens, titleMatch,
  rankCandidates, dedupeCandidates, canonicalKey, extractYear,
};
