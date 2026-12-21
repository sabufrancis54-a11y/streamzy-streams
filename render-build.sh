#!/usr/bin/env bash
set -o errexit

npm install

export PUPPETEER_CACHE_DIR=$(pwd)/.puppeteer_cache
mkdir -p "$PUPPETEER_CACHE_DIR"

rm -rf "$PUPPETEER_CACHE_DIR/chrome"
npx puppeteer browsers install chrome