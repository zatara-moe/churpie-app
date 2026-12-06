#!/bin/bash
# churpie · keep admins signed in for 12 hours. Double-click, or run in Terminal.
# It makes a long random secret and stores it on the Worker as ADMIN_SESSION_SECRET. You never see or type it.
cd "$(dirname "$0")"
export CI=true
echo "churpie admin sign-in"
echo
if [ ! -d node_modules/wrangler ]; then echo "Installing the app's packages (first run only)..."; npm install --no-audit --no-fund >/dev/null 2>&1 || { echo "Could not install packages."; exit 1; }; fi
DEFAULT="churpie-app" # the Worker that serves churpie.me (deployed from GitHub); wrangler.toml still says "churpie"
echo "The name of the Worker that serves churpie.me."
read -r -p "   Worker name [${DEFAULT}]: " WORKER
WORKER=$(printf '%s' "${WORKER:-$DEFAULT}" | tr -d '[:space:]')
if ! npx wrangler deployments list --name "$WORKER" >/dev/null 2>&1 < /dev/null; then
  echo "There's no Worker called '$WORKER' in this Cloudflare account (or you're not logged in: run 'npx wrangler login'). Nothing changed."
  exit 1
fi
SECRET=$(openssl rand -base64 48 | tr -d '\n')
printf '%s' "$SECRET" | npx wrangler secret put ADMIN_SESSION_SECRET --name "$WORKER" >/dev/null 2>&1 < /dev/stdin || { echo "The secret could not be saved. Nothing changed."; exit 1; }
unset SECRET
echo
echo "Done. ADMIN_SESSION_SECRET is set on '$WORKER'."
echo "Once the new admin page is live, sign in once and you'll stay signed in for 12 hours."
echo "(Running this again makes a new secret, which signs every admin out. That's a quick way to end all sessions.)"
