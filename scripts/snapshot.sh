#!/usr/bin/env bash
# Print the JSON snapshot the composer pill renders from.
#
#   snapshot.sh <web-url> [session-id]
#   DSH_WEB_URL=http://127.0.0.1:PORT snapshot.sh "" <session-id>
#
# The web URL is the one printed by `dsh web` (and shown in the runtime
# context). The session id selects which route/model gets priced; omit it to
# get the default selection only.
set -euo pipefail

base="${1:-${DSH_WEB_URL:-}}"
session="${2:-${DSH_SESSION_ID:-}}"

if [ -z "${base}" ]; then
  echo "usage: snapshot.sh <web-url> [session-id]" >&2
  echo "       (or export DSH_WEB_URL)" >&2
  exit 2
fi

url="${base%/}/__dsh_provider_budget/snapshot"
if [ -n "${session}" ]; then
  url="${url}?session=${session}"
fi

echo "# ${url}" >&2
curl -fsS --max-time 10 "${url}" | python3 -m json.tool
