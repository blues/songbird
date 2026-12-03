#!/usr/bin/env bash
# Synthesize SongbirdStack with Lambda asset bundling and no AWS credentials.
#
# HostedZone.fromLookup and the VPC availability-zone lookup both want an
# account plus a context cache or a live AWS call. This script:
#   - forces a dummy account (000000000000) so the cache key cannot match
#     a real deploy
#   - sets SONGBIRD_CI_HOSTED_ZONE_ID so the app uses fromHostedZoneAttributes
#   - seeds only the dummy account's availability zones in cdk.context.json
#   - passes --no-lookups so a missing context key fails instead of calling AWS
#   - restores any pre-existing cdk.context.json on exit
#
# The dummy zone id is a placeholder, not the live songbird.live zone.
# cdk diff and cdk deploy must not use this script.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

export CDK_DEFAULT_ACCOUNT=000000000000
export CDK_DEFAULT_REGION=us-east-1
# The CDK CLI replaces CDK_DEFAULT_REGION with the SDK default region when it
# starts the app. A GitHub runner whose default is us-west-2 then looks up
# availability zones for us-west-2 and misses the us-east-1 context key.
export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION=us-east-1
export SONGBIRD_CI_HOSTED_ZONE_ID="${SONGBIRD_CI_HOSTED_ZONE_ID:-Z0123456789SYNTHCI}"
export AWS_EC2_METADATA_DISABLED=true
export CDK_DISABLE_VERSION_CHECK=1

unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN \
  AWS_PROFILE AWS_DEFAULT_PROFILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN \
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI \
  AWS_ACCOUNT_ID

context_file="$root/cdk.context.json"
backup="$(mktemp)"
had_context=0
if [[ -f "$context_file" ]]; then
  cp "$context_file" "$backup"
  had_context=1
fi

cleanup() {
  local status=$?
  if [[ "$had_context" -eq 1 ]]; then
    mv "$backup" "$context_file"
  else
    rm -f "$context_file"
    rm -f "$backup"
  fi
  exit "$status"
}
trap cleanup EXIT

node << 'NODE'
const fs = require('fs');

const file = 'cdk.context.json';
const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
const key = `availability-zones:account=${account}:region=${region}`;
if (!Array.isArray(existing[key]) || existing[key].length < 2) {
  existing[key] = ['us-east-1a', 'us-east-1b', 'us-east-1c'];
}
fs.writeFileSync(file, `${JSON.stringify(existing, null, 2)}\n`);
NODE

npx cdk synth SongbirdStack --no-lookups --no-color
