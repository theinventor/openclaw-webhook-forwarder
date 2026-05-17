# OpenClaw Webhook Forwarder TODO

## Goal
Build a small local service that can receive authenticated external webhooks, expose a health endpoint, and forward accepted payloads to an internal OpenClaw webhook URL on localhost.

## Tasks
- [x] Create service implementation (`src/index.js`) — no external deps except dotenv.
- [x] Add configuration via environment variables and sample env file (`.env.example`).
- [x] Add request authentication (Bearer token + x-webhook-token header).
- [x] Add URL-token support for providers that cannot set custom auth headers.
- [x] Optional HMAC verification via `FORWARDER_HMAC_SECRET` + common signature headers.
- [x] Add health/readiness endpoint (`GET /health`).
- [x] Raw body handling, size limit, JSON-transparent passthrough.
- [x] Add forwarded metadata headers.
- [x] Reject non-local targets unless `ALLOW_NON_LOCAL_TARGET=true`.
- [x] Structured JSON logs — no secrets emitted.
- [x] Add smoke test script (`smoke-test.sh`).
- [x] Write README with setup, config table, security notes, launchd snippet.
- [ ] Wire OpenClaw's internal inbound webhook target into `.env` as `OPENCLAW_WEBHOOK_URL`.
- [x] Expose via Tailscale Funnel once local checks pass.

## Verification Commands

```bash
# Install deps
cd ~/openclaw-webhook-forwarder && npm install

# Run smoke test (self-contained, no .env needed)
npm run smoke-test

# Start manually
cp .env.example .env  # then fill in WEBHOOK_TOKEN and OPENCLAW_WEBHOOK_URL
npm start

# Health check (separate terminal)
curl http://127.0.0.1:3456/health
curl https://YOUR-TAILSCALE-HOST:8443/openclaw-webhook/health

# Send a test webhook
curl -X POST http://127.0.0.1:3456/webhook \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"event":"test"}'
```

## Constraints
- Do not hard-code secrets.
- Do not expose arbitrary forwarding targets; keep upstream target local/private by config.
- Fail closed when required auth/config is missing.

## Runtime
- LaunchAgent: `com.openclaw.webhook-forwarder`
- Local health: `http://127.0.0.1:3456/health`
- Tailscale Funnel health: `https://YOUR-TAILSCALE-HOST:8443/openclaw-webhook/health`
- Exact tokenized provider URL is stored in `.runtime-url.txt`.
