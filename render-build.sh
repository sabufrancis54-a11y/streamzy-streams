#!/usr/bin/env bash
set -o errexit

rm -rf .cache/puppeteer
npm install
npx puppeteer browsers install chrome