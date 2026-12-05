#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
source "$ROOT/curl-retry.sh"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
COUNT_FILE="$TMP_DIR/curl-count"
sleep() { :; }
count_call() {
  local count=0
  [[ ! -f "$COUNT_FILE" ]] || count="$(cat "$COUNT_FILE")"
  count=$((count + 1))
  printf '%s' "$count" > "$COUNT_FILE"
  printf '%s' "$count"
}

curl() {
  local call
  call="$(count_call)"
  if (( call < 3 )); then return 7; fi
  printf 'application-body\n200'
  return 0
}
if ! daily_content_curl_with_retries 3 0 1 -X POST https://example.invalid/test; then
  echo "expected third transport attempt to succeed" >&2
  exit 1
fi
[[ "$(cat "$COUNT_FILE")" == "3" ]]
[[ "$DAILY_CONTENT_CURL_ATTEMPTS" == "3" ]]
[[ "$DAILY_CONTENT_CURL_RESPONSE" == $'application-body\n200' ]]
echo "ok - transport retries recover and preserve HTTP body/status"

: > "$COUNT_FILE"
curl() {
  count_call >/dev/null
  printf 'business-error-body\n500'
  return 0
}
if ! daily_content_curl_with_retries 3 0 1 -X POST https://example.invalid/test; then
  echo "expected HTTP 500 to be returned for business classification" >&2
  exit 1
fi
[[ "$(cat "$COUNT_FILE")" == "1" ]]
[[ "$DAILY_CONTENT_CURL_RESPONSE" == $'business-error-body\n500' ]]
echo "ok - HTTP business failures are returned without transport retry"

: > "$COUNT_FILE"
curl() { count_call >/dev/null; return 28; }
if daily_content_curl_with_retries 2 0 1 -X POST https://example.invalid/test; then
  echo "expected exhausted transport retries to fail" >&2
  exit 1
fi
[[ "$(cat "$COUNT_FILE")" == "2" ]]
[[ "$DAILY_CONTENT_CURL_ATTEMPTS" == "2" ]]
echo "ok - transport retries stop at configured bound"
