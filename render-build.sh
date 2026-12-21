#!/usr/bin/env bash
set -o errexit

rm -rf .cache/puppeteer

npm install
./node_modules/.bin/puppeteer browsers install chrome
