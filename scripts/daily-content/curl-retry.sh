#!/usr/bin/env bash
# Bounded transport retry for Daily Content HTTP calls. HTTP responses,
# including 4xx/5xx, are returned to the caller for business classification.
daily_content_curl_with_retries() {
  local attempts="$1" delay_seconds="$2" timeout_seconds="$3"
  shift 3
  local attempt response rc
  DAILY_CONTENT_CURL_RESPONSE=""
  DAILY_CONTENT_CURL_ATTEMPTS=0

  for ((attempt = 1; attempt <= attempts; attempt++)); do
    DAILY_CONTENT_CURL_ATTEMPTS="$attempt"
    if response=$(curl -sS --max-time "$timeout_seconds" -w $'\n%{http_code}' "$@"); then
      DAILY_CONTENT_CURL_RESPONSE="$response"
      return 0
    else
      rc=$?
      echo "HTTP transport attempt $attempt/$attempts failed (curl exit $rc)." >&2
      if (( attempt < attempts )); then sleep "$delay_seconds"; fi
    fi
  done
  return 1
}
