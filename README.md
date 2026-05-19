# OpenClaw Webhook Forwarder

A small local service that receives authenticated webhooks and forwards them to an OpenClaw internal endpoint. No external frameworks — just Node 18+ built-ins and `dotenv`.

## Requirements

- Node.js 18+
- npm

## Quick Setup

```bash
cp .env.example .env
# edit .env — set WEBHOOK_TOKEN and OPENCLAW_WEBHOOK_URL at minimum
npm install
npm start
```

Values in `.env.example` are placeholders only; keep real local secrets in `.env` or another local secret store and out of git.

Generate a strong token with:

```bash
openssl rand -hex 32
```

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `WEBHOOK_TOKEN` | yes | — | Shared secret; callers send via `Authorization: Bearer <token>` or `x-webhook-token: <token>` |
| `OPENCLAW_WEBHOOK_URL` | yes (at request time) | — | Localhost URL to forward accepted payloads to |
| `OPENCLAW_HOOK_TOKEN` | no | — | Bearer token added to forwarded requests when `OPENCLAW_WEBHOOK_URL` points at OpenClaw `/hooks/*` |
| `FORWARDER_HMAC_SECRET` | no | — | When set, requests must include a supported HMAC signature header |
| `ACCEPT_QUERY_TOKEN` | no | `true` | Accept `?token=<WEBHOOK_TOKEN>` for providers that cannot send custom headers |
| `ALLOW_NON_LOCAL_TARGET` | no | `false` | Set to `true` to allow non-localhost forwarding targets |
| `PORT` | no | `3456` | Listening port (always binds to 127.0.0.1) |
| `MAX_BODY_BYTES` | no | `1048576` | Max request body size in bytes |

The service binds to `127.0.0.1` only — it is not directly internet-accessible.

## Endpoints

### GET /health

Returns status and non-secret configuration state. No authentication required. Safe to use as a readiness probe.

### POST /webhook

Accepts a webhook with any content type. Authenticates, optionally verifies HMAC, then forwards the raw body to `OPENCLAW_WEBHOOK_URL`.

### POST /webhooks/:source

Same as `/webhook` but adds an `x-webhook-source: <source>` header on the forwarded request, useful for routing multiple senders.

Known OpenClaw transforms:

- `openclaw-self`: pass-through. Send the OpenClaw hook body directly, for example `{"name":"...","message":"...","deliver":false}`.
- `ambiguous-task-assigned`: converts an Ambiguous `task.assigned` webhook into an OpenClaw agent prompt that tells Claudito to inspect and handle the task if it is assigned to him.
- `mmb-claudito-inbox`: converts a MonsterMailbox `inbox.new` webhook into an OpenClaw agent prompt that tells Claudito to check the trusted MonsterMailbox inbox with the `mmb` CLI.

## Authentication

All `POST` endpoints require one of:

- `Authorization: Bearer <WEBHOOK_TOKEN>`
- `x-webhook-token: <WEBHOOK_TOKEN>`
- `?token=<WEBHOOK_TOKEN>` when `ACCEPT_QUERY_TOKEN` is not `false`

Requests without a valid token receive `401 Unauthorized`.

## Optional HMAC Verification

When `FORWARDER_HMAC_SECRET` is set, requests must also include:

```
x-forwarder-signature: sha256=<hex>
```

The hex value is `HMAC-SHA256(raw_body, FORWARDER_HMAC_SECRET)`.

Accepted signature headers:

- `x-forwarder-signature`
- `x-webhook-signature`
- `x-ambiguous-signature`
- `x-ambi-signature`
- `x-hub-signature-256`

The value may be either `sha256=<hex>` or just `<hex>`.

Compute on the sender side:

```bash
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$FORWARDER_HMAC_SECRET" | awk '{print $NF}')"
curl -X POST https://your-host/webhook \
  -H "Authorization: Bearer $WEBHOOK_TOKEN" \
  -H "x-forwarder-signature: $SIG" \
  -H "Content-Type: application/json" \
  -d "$BODY"
```

For providers that can only configure a URL, use:

```text
https://your-host/webhooks/ambiguous?token=<WEBHOOK_TOKEN>
```

## Smoke Test

Starts an isolated receiver and forwarder on test ports, runs 11 checks, then tears everything down:

```bash
npm run smoke-test
```

## Expose Through Tailscale Funnel

The forwarder listens only on `127.0.0.1`. To expose one authenticated path publicly through Tailscale:

```bash
tailscale serve --https=8443 /openclaw-webhook http://127.0.0.1:3456
tailscale funnel --https=8443 on
tailscale serve status
```

Provider URL shape:

```text
https://YOUR-TAILSCALE-HOST:8443/openclaw-webhook/webhooks/SOURCE?token=<WEBHOOK_TOKEN>
```

Use a source route that matches a transform in `src/index.js`, or use `/webhook` for raw passthrough.

## OpenClaw Skill

This repo includes a reusable skill at `skills/openclaw-webhook-forwarder/SKILL.md`. Copy or symlink that directory into your OpenClaw skills folder, then customize the clone path, hook URL, provider names, and launchd label for your own machine.

## Running as a Service (launchd, macOS)

An editable plist template is available at `launchd/com.openclaw.webhook-forwarder.plist.example`.

Create `~/Library/LaunchAgents/com.openclaw.webhook-forwarder.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.openclaw.webhook-forwarder</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/openclaw-webhook-forwarder/src/index.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WEBHOOK_TOKEN</key><string>YOUR_TOKEN</string>
    <key>OPENCLAW_WEBHOOK_URL</key><string>http://localhost:8080/webhooks/inbound</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/webhook-forwarder.log</string>
  <key>StandardErrorPath</key><string>/tmp/webhook-forwarder.log</string>
</dict>
</plist>
```

Then: `launchctl load ~/Library/LaunchAgents/com.openclaw.webhook-forwarder.plist`

## Security Notes

- Secrets are never logged. Logs are structured JSON.
- Non-local forwarding targets are rejected unless `ALLOW_NON_LOCAL_TARGET=true`.
- The service fails to start if `WEBHOOK_TOKEN` is missing.
- POST requests that lack `OPENCLAW_WEBHOOK_URL` return `503`, not a forward to an arbitrary URL.
- HMAC verification uses constant-time comparison to prevent timing attacks.
