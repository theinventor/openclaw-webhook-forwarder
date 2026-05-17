#!/usr/bin/env bash
# Self-contained smoke test. Starts its own receiver and forwarder on test ports,
# then tears everything down. Requires Node 18+ and openssl.
set -euo pipefail

TEST_PORT=13456
RECEIVER_PORT=17777
PASS=0
FAIL=0

cleanup() {
  kill "$FORWARDER_PID" "$RECEIVER_PID" 2>/dev/null || true
}
trap cleanup EXIT

# ── start test receiver ────────────────────────────────────────────────────────
node -e "
const http = require('http');
http.createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ received: true }));
}).listen($RECEIVER_PORT, '127.0.0.1', () => process.stderr.write('receiver ready\n'));
" &
RECEIVER_PID=$!

# ── start forwarder (no HMAC first) ────────────────────────────────────────────
WEBHOOK_TOKEN="smoke-token-$$" \
OPENCLAW_WEBHOOK_URL="http://127.0.0.1:$RECEIVER_PORT" \
PORT=$TEST_PORT \
  node src/index.js &>/tmp/forwarder-smoke.log &
FORWARDER_PID=$!

sleep 0.5  # give both processes a moment to bind

BASE="http://127.0.0.1:$TEST_PORT"
TOKEN="smoke-token-$$"

check() {
  local desc="$1" expected="$2" actual="$3"
  if [[ "$actual" == *"$expected"* ]]; then
    printf '  PASS: %s\n' "$desc"
    ((PASS++)) || true
  else
    printf '  FAIL: %s\n        expected: %s\n        got:      %s\n' "$desc" "$expected" "$actual"
    ((FAIL++)) || true
  fi
}

echo "=== Phase 1: no HMAC ==="

# 1. Health
R=$(curl -sf "$BASE/health")
check "GET /health returns status:ok" '"status":"ok"' "$R"

# 2. Unauthorized — no token
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/webhook" \
  -H "Content-Type: application/json" -d '{}')
check "POST /webhook without token → 401" "401" "$CODE"

# 3. Unauthorized — wrong token
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/webhook" \
  -H "Authorization: Bearer wrong-token" \
  -H "Content-Type: application/json" -d '{}')
check "POST /webhook with wrong token → 401" "401" "$CODE"

# 4. Authorized via Authorization: Bearer → forwarded
R=$(curl -s -X POST "$BASE/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hello":"world"}')
check "POST /webhook with Bearer token → forwarded" '"forwarded":true' "$R"

# 5. Authorized via x-webhook-token header → forwarded
R=$(curl -s -X POST "$BASE/webhook" \
  -H "x-webhook-token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hello":"world"}')
check "POST /webhook with x-webhook-token → forwarded" '"forwarded":true' "$R"

# 6. Authorized via query token → forwarded
R=$(curl -s -X POST "$BASE/webhook?token=$TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hello":"query"}')
check "POST /webhook with query token → forwarded" '"forwarded":true' "$R"

# 7. /webhooks/:source route
R=$(curl -s -X POST "$BASE/webhooks/github" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"event":"push"}')
check "POST /webhooks/github → forwarded" '"forwarded":true' "$R"

# ── restart forwarder with HMAC enabled ───────────────────────────────────────
kill "$FORWARDER_PID" 2>/dev/null || true
sleep 0.2

HMAC_SECRET="smoke-hmac-secret-$$"

WEBHOOK_TOKEN="$TOKEN" \
OPENCLAW_WEBHOOK_URL="http://127.0.0.1:$RECEIVER_PORT" \
FORWARDER_HMAC_SECRET="$HMAC_SECRET" \
PORT=$TEST_PORT \
  node src/index.js &>/tmp/forwarder-smoke-hmac.log &
FORWARDER_PID=$!
sleep 0.4

echo ""
echo "=== Phase 2: HMAC enabled ==="

PAYLOAD='{"hmac":"test"}'
GOOD_SIG="sha256=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$HMAC_SECRET" | awk '{print $NF}')"

# 8. Missing HMAC signature
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")
check "POST /webhook missing HMAC → 401" "401" "$CODE"

# 9. Bad HMAC signature
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H "x-forwarder-signature: sha256=badhashvalue" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")
check "POST /webhook with bad HMAC → 401" "401" "$CODE"

# 10. Valid HMAC + valid token → forwarded
R=$(curl -s -X POST "$BASE/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H "x-forwarder-signature: $GOOD_SIG" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")
check "POST /webhook with valid HMAC → forwarded" '"forwarded":true' "$R"

# 11. Valid alternate HMAC header + query token → forwarded
GOOD_SIG_HEX=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$HMAC_SECRET" | awk '{print $NF}')
R=$(curl -s -X POST "$BASE/webhook?token=$TOKEN" \
  -H "x-webhook-signature: $GOOD_SIG_HEX" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")
check "POST /webhook with alternate HMAC header → forwarded" '"forwarded":true' "$R"

echo ""
printf 'Results: %d passed, %d failed\n' "$PASS" "$FAIL"
[[ $FAIL -eq 0 ]]
