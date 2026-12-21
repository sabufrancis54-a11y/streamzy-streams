$script = @'
#!/usr/bin/env bash
set -o errexit

# 1. Delete the specific broken folder named in the error
rm -rf /opt/render/project/src/.cache/puppeteer/chrome/linux-131.0.6778.204

# 2. (Optional but recommended) Wipe the entire local cache to be safe
rm -rf .cache/puppeteer

# 3. Install dependencies
npm install

# 4. Install Chrome using the EXACT puppeteer version from package.json
npx puppeteer@23.6.0 browsers install chrome
'@
[IO.File]::WriteAllText("$PWD\render-build.sh", $script, (New-Object Text.UTF8Encoding($false)))