#!/usr/bin/env bash
set -o errexit

# Define the persistent storage directory for Chrome
STORAGE_DIR=/opt/render/project/.render

# Download and extract Chrome only if it's not already there
if [[ ! -d $STORAGE_DIR/chrome ]]; then
  echo "...Downloading Chrome"
  mkdir -p $STORAGE_DIR/chrome
  cd $STORAGE_DIR/chrome
  wget -P ./ https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  dpkg -x ./google-chrome-stable_current_amd64.deb $STORAGE_DIR/chrome
  rm ./google-chrome-stable_current_amd64.deb
  # Return to the project root
  cd /opt/render/project/src
else
  echo "...Using Chrome from cache"
fi

# Install your Node.js dependencies
echo "Installing dependencies"
npm install