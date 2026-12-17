#!/usr/bin/env bash
# Build-check, stage and deploy this app to Executor Cloud.
#
#   ./deploy.sh                   first deploy: creates the app, then deploys it
#   APP_ID=app_… ./deploy.sh      later deploys: updates the existing app
#
# Sign in first with `executor apps login` and approve the organization. This script reads no
# secrets and writes none. For unattended use, EXECUTOR_ACCESS_TOKEN may be set in your shell;
# never put it in this repository.
set -euo pipefail

EXECUTOR_HOST="${EXECUTOR_HOST:-https://api.executor.sh}"
EXECUTOR_ORG="${EXECUTOR_ORG:-momen-abdelkarim}"
APP_NAME="${APP_NAME:-Trakt}"
APP_ID="${APP_ID:-}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGE="$ROOT/.deploy"
cd "$ROOT"

command -v executor >/dev/null 2>&1 || {
  echo "The Executor CLI is not installed. Install it with: npm i -g executor@beta" >&2
  exit 1
}

# Run Executor's CLI against the chosen host and organization, never a local fallback.
ex() { executor apps "$@" --host "$EXECUTOR_HOST" --organization "$EXECUTOR_ORG"; }
json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(v===undefined)process.exit(1);console.log(v)})' "$1"; }

# 1. The host's framework version must match the pinned dependency.
PINNED="$(node -p 'require("./package.json").dependencies.apps')"
HOST_FRAMEWORK="$(ex framework | json_field version)"
if [[ "$HOST_FRAMEWORK" != "$PINNED" ]]; then
  echo "Executor runs apps@$HOST_FRAMEWORK but package.json pins apps@$PINNED." >&2
  echo "Update dependencies.apps, run 'npm install', 'npm run check', then deploy again." >&2
  exit 1
fi

# 2. The build does not type-check, so check and test here first.
if [[ "${SKIP_CHECKS:-0}" != "1" ]]; then
  npm run check
fi

# 3. Stage only what the host builds: index.ts, src/ and a minimal package.json.
#    No tests, lockfile, node_modules or dotfiles are uploaded.
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp index.ts "$STAGE/"
cp -R src "$STAGE/src"
node -e '
  const p = require("./package.json");
  const out = { name: p.name, version: p.version, private: true, type: "module", dependencies: { apps: p.dependencies.apps } };
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n");
' "$STAGE/package.json"

# 4. Create the app once, then deploy (build and activate) the staged source.
if [[ -z "$APP_ID" ]]; then
  APP_ID="$(ex create --name "$APP_NAME" --files "$STAGE" | json_field id)"
  echo "Created app $APP_ID. Reuse it next time: APP_ID=$APP_ID ./deploy.sh"
fi
ex deploy --app "$APP_ID" --files "$STAGE" --message "Deploy executor-trakt-mcp $(node -p 'require("./package.json").version')"

echo
echo "Deployed $APP_ID to $EXECUTOR_ORG. Next: connect both accounts (see README, 'After the first deploy')."
