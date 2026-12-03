#!/bin/bash
# Put the latest signed release on instantwallet.app. README: "Signed releases".
#
#   tools/release.sh            the newest finished `release` run on main
#   tools/release.sh <run id>   that run
#
# The files come from GitHub exactly as the workflow signed them; nothing is built here. Needs `gh` and `vercel`,
# and a Vercel token in VERCEL_TOKEN (or a `vercel login`).
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=clawdbotatg/instant-wallet-apps
export VERCEL_ORG_ID=team_CGnKjJxxZopM4R0pQR8RsBSP VERCEL_PROJECT_ID=prj_lvE3oTlY2IZCUOLdhZjX6QEAU2Td

RUN="${1:-$(gh run list -R "$REPO" --workflow release.yml --branch main --status success --limit 1 --json databaseId --jq '.[0].databaseId')}"
[ -n "$RUN" ] || { echo "No finished release run on main."; exit 1; }
rm -rf .vercel/output
gh run download "$RUN" -R "$REPO" --name vercel-output --dir .vercel/output
[ -f .vercel/output/static/.well-known/webcat/bundle.json ] || { echo "That run has no signed bundle."; exit 1; }
echo "Deploying run $RUN: $(node -e 'console.log(JSON.parse(fs.readFileSync(".vercel/output/static/.well-known/webcat/bundle.json")).manifest.version)')"
vercel deploy --prebuilt --prod ${VERCEL_TOKEN:+--token "$VERCEL_TOKEN"}
