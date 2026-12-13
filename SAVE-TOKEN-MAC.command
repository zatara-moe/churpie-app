#!/bin/bash
# churpie · moves the stitcher password out of STITCH_TOKEN.txt and into this Mac's Keychain, then deletes the file.
# Double-click, or run in Terminal. You never see the password. STITCHER-MAC.command reads it from the Keychain afterwards.
cd "$(dirname "$0")"
SERVICE="churpie STITCH_TOKEN"
echo "churpie · save the stitcher password to the Keychain"
echo
if [ ! -f STITCH_TOKEN.txt ]; then
  if security find-generic-password -s "$SERVICE" -w >/dev/null 2>&1; then echo "Already done: it's in the Keychain as \"$SERVICE\", and the file is gone."; else echo "There's no STITCH_TOKEN.txt here and nothing in the Keychain. Nothing changed."; fi
  exit 0
fi
TOKEN=$(tr -d '\r\n' < STITCH_TOKEN.txt)
[ -n "$TOKEN" ] || { echo "STITCH_TOKEN.txt is empty. Nothing changed."; exit 1; }
# -U updates it if it's already there; the Keychain may ask for your Mac password once
security add-generic-password -U -a "$USER" -s "$SERVICE" -l "$SERVICE" -w "$TOKEN" || { echo "The Keychain didn't save it. Nothing changed, and the file is still there."; exit 1; }
# only delete the file once the Keychain gives back exactly the same password
if [ "$(security find-generic-password -s "$SERVICE" -w 2>/dev/null)" = "$TOKEN" ]; then
  rm -P STITCH_TOKEN.txt 2>/dev/null || rm STITCH_TOKEN.txt
  unset TOKEN
  echo "Done. It's in your Keychain as \"$SERVICE\" and STITCH_TOKEN.txt is deleted."
  echo "To see it: open Keychain Access and search for churpie. To copy it: run"
  echo "   security find-generic-password -s \"$SERVICE\" -w | pbcopy"
else
  unset TOKEN
  echo "The Keychain copy didn't match, so the file was kept. Nothing was deleted."
  exit 1
fi
