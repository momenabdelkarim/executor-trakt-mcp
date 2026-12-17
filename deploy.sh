#!/usr/bin/env bash
# Build-check, stage and deploy this app to Executor Cloud.
#
#   EXECUTOR_ORG=<org> ./deploy.sh              first deploy: creates the app, then deploys it
#   ./deploy.sh --org <org>                     same, with the organization as an argument
#   EXECUTOR_ORG=<org> APP_ID=app_… ./deploy.sh later deploys: updates the existing app
#
# Sign in first with `executor apps login` and approve the organization. This script reads no
# secrets and writes none. For unattended use, EXECUTOR_ACCESS_TOKEN may be set in your shell;
# never put it in this repository.
set -euo pipefail

usage() {
  cat >&2 <<'USAGE'
Usage: EXECUTOR_ORG=<org-slug> ./deploy.sh [--app <app_id>]
   or: ./deploy.sh --org <org-slug> [--app <app_id>]

Environment:
  EXECUTOR_ORG   Executor organization slug to deploy to (required, or pass --org)
  APP_ID         Existing app id to update (omit on the first deploy; or pass --app)
  EXECUTOR_HOST  Executor API host (default https://api.executor.sh)
  APP_NAME       App name used on the first deploy (default Trakt)
  SKIP_CHECKS=1  Skip 'npm run check' (not recommended)
USAGE
}

EXECUTOR_HOST="${EXECUTOR_HOST:-https://api.executor.sh}"
EXECUTOR_ORG="${EXECUTOR_ORG:-}"
APP_NAME="${APP_NAME:-Trakt}"
APP_ID="${APP_ID:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --org) [[ $# -ge 2 ]] || { usage; exit 2; }; EXECUTOR_ORG="$2"; shift 2 ;;
    --org=*) EXECUTOR_ORG="${1#--org=}"; shift ;;
    --app) [[ $# -ge 2 ]] || { usage; exit 2; }; APP_ID="$2"; shift 2 ;;
    --app=*) APP_ID="${1#--app=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -z "$EXECUTOR_ORG" ]]; then
  echo "No Executor organization given: set EXECUTOR_ORG or pass --org <org-slug>." >&2
  usage
  exit 2
fi
if [[ ! "$EXECUTOR_ORG" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$ ]]; then
  echo "EXECUTOR_ORG must be an organization slug (letters, digits, '-' or '_')." >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGE="$ROOT/.deploy"
cd "$ROOT"

command -v executor >/dev/null 2>&1 || {
  echo "The Executor CLI is not installed. Install it with: npm i -g executor@beta" >&2
  exit 1
}
command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "deploy.sh stages only git-tracked files; run it from a git checkout of this repository." >&2
  exit 1
}
# Only tracked files are staged, but 'npm run check' sees every file. Refuse untracked sources so
# what was checked can never silently differ from what is deployed.
UNTRACKED="$(git -C "$ROOT" ls-files --others --exclude-standard -- index.ts src migrations skills)"
if [[ -n "$UNTRACKED" ]]; then
  echo "Untracked files under index.ts, src/, migrations/ or skills/ would be checked or relied on but not deployed:" >&2
  printf '%s\n' "$UNTRACKED" | sed 's/^/  /' >&2
  echo "Add them with 'git add' (or delete them), then deploy again." >&2
  exit 1
fi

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

# 3. Stage only an allowlist of git-tracked sources: index.ts, tracked src/**/*.ts, the SQLite
#    migrations (migrations/NNNN_name.sql, which Executor applies in number order on deploy), the
#    packaged agent skills (skills/<name>/SKILL.md and their text files, which defineApp loads
#    because index.ts declares no explicit `skills`) and a generated minimal package.json.
#    Untracked or ignored files are never uploaded, nor are tests, the lockfile, node_modules or
#    dotfiles (any path component starting with '.', at any depth). Applied migrations must never
#    be edited or renamed: Executor refuses a deploy whose migration history changed. Add a new
#    numbered file instead.
rm -rf "$STAGE"
mkdir -p "$STAGE"
staged=0
while IFS= read -r -d '' file; do
  case "$file" in
    .*|*/.*) continue ;;  # no dotfiles or files in hidden directories, at any depth
    index.ts|src/*.ts|migrations/*.sql|skills/*/*) ;;
    *) continue ;;
  esac
  [[ -f "$file" && ! -L "$file" ]] || { echo "Refusing to stage $file: not a regular file." >&2; exit 1; }
  mkdir -p "$STAGE/$(dirname "$file")"
  cp "$file" "$STAGE/$file"
  staged=$((staged + 1))
done < <(git -C "$ROOT" ls-files -z -- index.ts 'src/*.ts' 'migrations/*.sql' 'skills/*/*')
if [[ ! -f "$STAGE/index.ts" || "$staged" -lt 2 ]]; then
  echo "Nothing to deploy: index.ts and src/*.ts must be tracked by git." >&2
  exit 1
fi
if ! compgen -G "$STAGE/migrations/*.sql" >/dev/null; then
  echo "No migrations staged: migrations/*.sql must be tracked by git (the write log needs its table)." >&2
  exit 1
fi
node -e '
  const p = require("./package.json");
  const out = { name: p.name, version: p.version, private: true, type: "module", dependencies: { apps: p.dependencies.apps } };
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n");
' "$STAGE/package.json"
if [[ -n "$(git -C "$ROOT" status --porcelain -- index.ts src migrations skills)" ]]; then
  echo "Note: index.ts, src/, migrations/ or skills/ has uncommitted changes; the working-tree content of tracked files is deployed." >&2
fi

# 4. Create the app once, then deploy (build and activate) the staged source.
if [[ -z "$APP_ID" ]]; then
  APP_ID="$(ex create --name "$APP_NAME" --files "$STAGE" | json_field id)"
  echo "Created app $APP_ID. Reuse it next time: APP_ID=$APP_ID ./deploy.sh --org $EXECUTOR_ORG"
fi
ex deploy --app "$APP_ID" --files "$STAGE" --message "Deploy executor-trakt-mcp $(node -p 'require("./package.json").version')"

echo
echo "Deployed $APP_ID to $EXECUTOR_ORG. Next: connect both accounts (see README, 'After the first deploy')."
