#!/usr/bin/env bash
# Verify the installed bundle: profile link, files, and the live Host route.
#
#   verify-install.sh <web-url>
#
# Read-only. Exits non-zero on the first structural problem; a failing HTTP
# probe is reported but does not fail the script (the Host may be stopped).
set -uo pipefail

base="${1:-${DSH_WEB_URL:-}}"
profile="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/desktop}"
link="${profile}/node_modules/dsh-yuki-balance"
target="${YB_BUNDLE_DIR:-${HOME}/Projects/dsh/dsh-yuki-balance}"

fail=0
say() { printf '%s\n' "$*"; }

say "profile: ${profile}"
say "target:  ${target}"
if [ ! -d "${profile}" ]; then
  say "FAIL profile directory is missing"
  exit 1
fi

if [ -L "${link}" ]; then
  say "link:    ${link} -> $(readlink "${link}")"
elif [ -d "${link}" ]; then
  say "link:    ${link} (real directory, not a link)"
else
  say "FAIL no dsh-yuki-balance under the profile's node_modules"
  fail=1
fi

for f in package.json index.js client.js host/usage.js cordis.patch.yml README.md; do
  if [ -f "${target}/${f}" ]; then
    say "file:    ${target}/${f}"
  else
    say "FAIL missing ${target}/${f}"
    fail=1
  fi
done

if grep -q '"dsh-yuki-balance"' "${profile}/package.json" 2>/dev/null; then
  say "bundle:  listed in ${profile}/package.json"
else
  say "FAIL dsh-yuki-balance is not listed as a profile bundle"
  fail=1
fi

if [ -n "${base}" ]; then
  code="$(curl -s -o /tmp/dsh-yuki-balance-verify.json -w '%{http_code}' \
    --max-time 10 "${base%/}/__dsh_provider_budget/snapshot" || true)"
  say "http:    ${code} ${base%/}/__dsh_provider_budget/snapshot"
  if [ "${code}" = "200" ]; then
    python3 - <<'PY'
import json
d = json.load(open('/tmp/dsh-yuki-balance-verify.json'))
print('route:  ', d.get('route'))
for name, account in (d.get('accounts') or {}).items():
    print(f'account: {name} ok={account.get("ok")} balance={(account.get("balance") or {}).get("amount")} '
          f'error={(account.get("error") or {}).get("message")}')
PY
  else
    say "note:    route not reachable (Host stopped, plugin disabled, or wrong URL)"
  fi
else
  say "note:    no web URL given, skipped the HTTP probe"
fi

exit "${fail}"
