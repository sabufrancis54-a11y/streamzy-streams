'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Search = require('../search-engine');
const { buildQueryVariants } = require('../query-variants');

test('matches joined title words: Ray Gunn vs RayGunn', () => {
  const result = Search.titleMatch({ title: 'RayGunn (2025) 1080p WEB-DL' }, 'Ray Gunn');
  assert.equal(result.matched, true);
  assert.equal(result.coverage, 1);
  assert.equal(Search.titleMatch({ title: 'Ray Gunn Malayalam 1080p' }, 'Ray Gunn Malayalam').matched, true);
});

test('matches punctuation and accents consistently', () => {
  assert.equal(Search.titleMatch({ title: 'Spider-Man: Across the Spider-Verse' }, 'Spider Man Across the Spider Verse').matched, true);
  assert.equal(Search.titleMatch({ title: 'Amélie' }, 'Amelie').matched, true);
});

test('tolerates a small spelling error but rejects unrelated titles', () => {
  assert.equal(Search.titleMatch({ title: 'Stranger Things' }, 'Strnger Things').matched, true);
  assert.equal(Search.titleMatch({ title: 'Ray Gunn' }, 'Ray Gunnn').matched, true);
  assert.equal(Search.titleMatch({ title: 'Raymond Gunnery' }, 'Ray Gunn').matched, false);
  assert.equal(Search.titleMatch({ title: 'Ray Gunners' }, 'Ray Gunn').matched, false);
  assert.equal(Search.titleMatch({ title: 'The Gunners' }, 'Ray Gunn').matched, false);
});

test('ignores year, season and episode qualifiers while keeping title identity', () => {
  assert.equal(Search.titleMatch({ title: 'The Office' }, 'The Office Season 2 Episode 3').matched, true);
  const preferred = Search.rankCandidates([
    { title: 'Dune (2021)' },
    { title: 'Dune (1984)' },
  ], 'Dune 2021');
  assert.equal(preferred[0].candidate.title, 'Dune (2021)');
});

test('supports non-Latin title scripts without stripping meaningful marks', () => {
  assert.equal(Search.titleMatch({ title: '君の名は。' }, '君の名は').matched, true);
  assert.equal(Search.titleMatch({ title: '千と千尋の神隠し' }, '千と千尋の神隠し').matched, true);
  assert.equal(Search.titleMatch({ title: 'Amélie' }, 'Amelie').matched, true);
});

test('supports aliases supplied by metadata', () => {
  const result = Search.titleMatch({ title: 'Local Release Name', aliases: ['The Grand Budapest Hotel'] }, 'Grand Budapest Hotel');
  assert.equal(result.matched, true);
});

test('deduplicates duplicate provider cards but keeps different release years', () => {
  const rows = Search.dedupeCandidates([
    { title: 'Dune 1080p', pageUrl: 'https://one.example/dune' },
    { title: 'Dune WEB-DL', pageUrl: 'https://two.example/dune' },
    { title: 'Dune 1984', pageUrl: 'https://three.example/dune-1984' },
  ], 'Dune');
  assert.equal(rows.length, 2);
});


test('query variants include compact spellings without wasting a slot on case-only duplicates', () => {
  const variants = buildQueryVariants('Ray Gunn');
  assert(variants.some((value) => value.toLowerCase() === 'raygunn'));
  assert.equal(new Set(variants.map((value) => value.toLowerCase())).size, variants.length);
});
