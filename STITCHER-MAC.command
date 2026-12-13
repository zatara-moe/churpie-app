#!/bin/bash
# churpie · runs the stitcher on this Mac. Leave the window open; close it when you're done.
cd "$(dirname "$0")/stitcher"
if [ ! -d node_modules/ffmpeg-static ] || [ ! -d node_modules/playwright ]; then
  echo "first run: installing the stitcher's tools (FFmpeg and a small browser for the card frames). about 2 minutes..."
  npm install --no-audit --no-fund || exit 1
  npx playwright install chromium || exit 1
fi
# the stitcher password: from the Keychain (SAVE-TOKEN-MAC.command puts it there), or the old STITCH_TOKEN.txt if it's still around
STITCH_TOKEN=$(security find-generic-password -s "churpie STITCH_TOKEN" -w 2>/dev/null || cat ../STITCH_TOKEN.txt 2>/dev/null)
[ -n "$STITCH_TOKEN" ] || { echo "No stitcher password found: run SAVE-TOKEN-MAC.command, or put it back in STITCH_TOKEN.txt."; exit 1; }
export APP_URL=$(cat ../APP_URL.txt) STITCH_TOKEN
echo "stitching for $APP_URL"
node stitch.js
