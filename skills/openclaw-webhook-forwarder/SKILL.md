---
name: openclaw-webhook-forwarder
description: Build, operate, verify, and extend a localhost-only webhook bridge that exposes selected routes through Tailscale Funnel and forwards authenticated provider webhooks into a local OpenClaw hook.
metadata:
  openclaw:
    requires:
      bins: [node, npm, curl, jq, tailscale, launchctl]
---

# OpenClaw Webhook Forwarder

Use this skill for the local webhook bridge in your clone of this repository.

The bridge receives authenticated public webhooks through Tailscale Funnel, transforms known provider payloads into OpenClaw hook prompts, and forwards them only to a local OpenClaw hook URL.

## Security Model

- The service binds to `127.0.0.1` only.
- Every `POST` requires `WEBHOOK_TOKEN` by bearer header, `x-webhook-token`, or query string when enabled.
- Non-local forwarding targets are rejected unless `ALLOW_NON_LOCAL_TARGET=true`.
- Optional HMAC verification is enabled when `FORWARDER_HMAC_SECRET` is set.
- Secrets are never logged.
- Tailscale Funnel exposes only the routes configured with `tailscale serve`, not arbitrary local ports.

Do not paste tokens, provider signing secrets, HMAC secrets, or `.env` contents into chat.

## Setup

```bash
git clone https://github.com/OWNER/openclaw-webhook-forwarder.git
cd openclaw-webhook-forwarder
npm install
cp .env.example .env
chmod 600 .env
```

Edit `.env`:

- `WEBHOOK_TOKEN`: long random shared secret.
- `OPENCLAW_WEBHOOK_URL`: local OpenClaw hook, usually `http://127.0.0.1:<port>/hooks/agent`.
- `OPENCLAW_HOOK_TOKEN`: bearer token if your OpenClaw hook requires one.
- `FORWARDER_HMAC_SECRET`: optional extra signature secret.

## Local Checks

```bash
npm run smoke-test
npm start
curl -sS http://127.0.0.1:3456/health | jq .
```

Smoke test success ends with:

```text
Results: 11 passed, 0 failed
```

## Run On macOS launchd

```bash
cp launchd/com.openclaw.webhook-forwarder.plist.example ~/Library/LaunchAgents/com.openclaw.webhook-forwarder.plist
plutil -lint ~/Library/LaunchAgents/com.openclaw.webhook-forwarder.plist
launchctl load ~/Library/LaunchAgents/com.openclaw.webhook-forwarder.plist
launchctl print gui/$(id -u)/com.openclaw.webhook-forwarder | sed -n '1,120p'
```

Replace all placeholder paths and tokens in the copied plist before loading it.

## Expose Through Tailscale Funnel

```bash
tailscale serve --https=8443 /openclaw-webhook http://127.0.0.1:3456
tailscale funnel --https=8443 on
tailscale serve status
```

Provider URL shape:

```text
https://YOUR-TAILSCALE-HOST:8443/openclaw-webhook/webhooks/SOURCE?token=WEBHOOK_TOKEN
```

Use a source route that matches a transform in `src/index.js`, or use `/webhook` for raw passthrough.

## Known Source Routes

- `/webhooks/openclaw-self`: pass-through OpenClaw hook JSON.
- `/webhooks/ambiguous-task-assigned`: transforms Ambiguous `task.assigned` payloads into an OpenClaw prompt.
- `/webhooks/mmb-claudito-inbox`: transforms MonsterMailbox `inbox.new` payloads into an OpenClaw prompt.

## Register A Provider

1. Create or find the provider's webhook feature.
2. Use the Tailscale Funnel URL for the right source route.
3. Put `WEBHOOK_TOKEN` in a header when the provider supports it; otherwise use `?token=...`.
4. If the provider supports signing, set `FORWARDER_HMAC_SECRET` and configure the provider to send an HMAC header accepted by `src/index.js`.
5. Trigger a provider test event.
6. Check provider delivery logs, `forwarder.log`, and the OpenClaw receiving session.

## Add A Transform

Transforms live in `openClawMessagePayload(source, rawBody)` in `src/index.js`.

Pattern:

1. Add a source name under `/webhooks/:source`.
2. Parse provider JSON defensively.
3. Return an OpenClaw hook body with `name`, `deliver:false`, and a precise `message` prompt.
4. Include raw payload only when useful and cap it with `compactJson`.
5. Run `npm run smoke-test`.
6. Restart launchd and test through the public Funnel route.

## Troubleshooting

- `401`: missing/wrong token or bad HMAC signature.
- `503 Forwarding target not configured`: `OPENCLAW_WEBHOOK_URL` is blank.
- `503 Non-local forwarding target not allowed`: target is not localhost and `ALLOW_NON_LOCAL_TARGET` is not intentionally enabled.
- `502 Upstream unreachable`: local OpenClaw hook server is down or target/port changed.
- Provider delivery succeeds but OpenClaw does nothing: inspect the transform body and OpenClaw hook expectations.

