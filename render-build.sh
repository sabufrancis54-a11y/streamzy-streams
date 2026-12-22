#!/usr/bin/env bash
set -o errexit

npm ci --omit=dev || npm install --omit=dev
