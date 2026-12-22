# Source from a production audit workflow. Never use shell tracing here.
# Inputs arrive through environment, never interpolated into executable source.
case "${APP_BASE_URL:-}" in
  https://brain-seven-puce.vercel.app|https://brain-harbourview.vercel.app) ;;
  *) echo "Unverified production Observatory origin" >&2; exit 1 ;;
esac
app="$APP_BASE_URL"
umask 077
audit_cookie_file=$(mktemp)
audit_headers=$(mktemp)
trap 'rm -f "$audit_cookie_file" "$audit_headers"' EXIT
case "${OBSERVATORY_AUDIT_AUTHORITY:-operator-session}" in
  operator-session)
    test -n "${OBSERVATORY_ACCESS_KEY:-}" || { echo "Operator audit credential unavailable" >&2; exit 1; }
    node -e 'process.stdout.write(JSON.stringify({access_key:process.env.OBSERVATORY_ACCESS_KEY}))' |
      curl --silent --show-error --fail --max-time 20 -X POST "$app/api/auth/login" -H 'content-type: application/json' --data-binary @- -c "$audit_cookie_file" -o /dev/null
    ;;
  vercel-deployment-protection)
    test -n "${OBSERVATORY_VERCEL_AUDIT_BYPASS:-}" || { echo "Vercel audit credential unavailable" >&2; exit 1; }
    anonymous=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "$app/api/brain/executive?activation=1")
    case "$anonymous" in 401|403|302|307|308) ;; *) echo "Unauthenticated readiness did not deny access" >&2; exit 1 ;; esac
    code=$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' -c "$audit_cookie_file" -D "$audit_headers" \
      -H "x-vercel-protection-bypass: $OBSERVATORY_VERCEL_AUDIT_BYPASS" -H 'x-vercel-set-bypass-cookie: true' "$app/login")
    test "$code" = 307 || { echo "Hosted operator login redirect did not match expected status" >&2; exit 1; }
    location=$(awk 'tolower($1) == "location:" {sub(/\r$/, "", $2); print $2}' "$audit_headers" | tail -1)
    case "$location" in /|"$app/") ;; *) echo "Unexpected hosted login redirect destination" >&2; exit 1 ;; esac
    readiness=$(curl -sS --max-time 20 --cookie "$audit_cookie_file" "$app/api/brain/executive?activation=1" -o /dev/null -w '%{http_code}')
    test "$readiness" = 200 || { echo "Hosting-authenticated readiness failed" >&2; exit 1; }
    ;;
  *) echo "Unknown production audit authority" >&2; exit 1 ;;
esac
auth=(--cookie "$audit_cookie_file")
