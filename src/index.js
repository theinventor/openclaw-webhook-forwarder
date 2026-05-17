'use strict';
require('dotenv').config();

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '3456');
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN;
const OPENCLAW_WEBHOOK_URL = process.env.OPENCLAW_WEBHOOK_URL;
const OPENCLAW_HOOK_TOKEN = process.env.OPENCLAW_HOOK_TOKEN;
const HMAC_SECRET = process.env.FORWARDER_HMAC_SECRET;
const ALLOW_NON_LOCAL = process.env.ALLOW_NON_LOCAL_TARGET === 'true';
const ACCEPT_QUERY_TOKEN = process.env.ACCEPT_QUERY_TOKEN !== 'false';
const MAX_BODY_BYTES = parseInt(process.env.MAX_BODY_BYTES || String(1024 * 1024));

function log(level, msg, ctx = {}) {
  process.stdout.write(JSON.stringify({ level, msg, ts: new Date().toISOString(), ...ctx }) + '\n');
}

if (!WEBHOOK_TOKEN) {
  log('error', 'WEBHOOK_TOKEN env var is required; refusing to start');
  process.exit(1);
}

function isLocal(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

function safeEqual(a, b) {
  const aBuf = Buffer.from(String(a || ''));
  const bBuf = Buffer.from(String(b || ''));
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

function tokenFromRequest(req) {
  const authHeader = req.headers['authorization'] || '';
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7);
  if (req.headers['x-webhook-token']) return req.headers['x-webhook-token'];

  if (ACCEPT_QUERY_TOKEN) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      return url.searchParams.get('token') || '';
    } catch {
      return '';
    }
  }

  return '';
}

function signatureFromRequest(req) {
  return (
    req.headers['x-forwarder-signature'] ||
    req.headers['x-webhook-signature'] ||
    req.headers['x-ambiguous-signature'] ||
    req.headers['x-ambi-signature'] ||
    req.headers['x-hub-signature-256'] ||
    ''
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        return resolve(null);
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function tryParseJson(rawBody) {
  try {
    return JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    return null;
  }
}

function compactJson(value) {
  return JSON.stringify(value, null, 2).slice(0, 4000);
}

function firstPresent(...values) {
  return values.find(value => value !== undefined && value !== null && value !== '') || '';
}

function summarizeTask(payload) {
  const task = firstPresent(payload.task, payload.data && payload.data.task, payload.data, payload);
  return {
    event: firstPresent(payload.event, payload.type, payload.name, 'task.assigned'),
    id: firstPresent(task.id, task.task_id),
    key: firstPresent(task.task_key, task.key),
    title: firstPresent(task.title, task.name),
    status: firstPresent(task.status),
    priority: firstPresent(task.priority),
    assignee: firstPresent(
      task.assignee && task.assignee.display_name,
      task.assignee_name,
      task.assignee_id,
    ),
    creator: firstPresent(
      task.creator && task.creator.display_name,
      task.creator_name,
      task.creator_id,
    ),
  };
}

function openClawMessagePayload(source, rawBody) {
  const payload = tryParseJson(rawBody);
  if (!payload) {
    return null;
  }

  if (source === 'ambiguous-task-assigned' || source === 'ambiguous') {
    const summary = summarizeTask(payload);
    return {
      name: 'Ambiguous task assigned',
      deliver: false,
      message:
        'Ambiguous sent a task.assigned webhook. Use the ambiguous skill and inspect the task. ' +
        'If this is assigned to Claudito, handle the task or mark/report the blocker using normal Ambiguous task workflow. ' +
        'If it is not assigned to Claudito, no-op.\n\n' +
        'Summary:\n' + compactJson(summary) + '\n\nRaw webhook payload:\n' + compactJson(payload),
    };
  }

  if (
    source === 'mmb-claudito-inbox' ||
    source === 'mmb-inbox' ||
    source === 'monstermailbox'
  ) {
    return {
      name: 'MonsterMailbox Claudito inbox',
      deliver: false,
      message:
        'MonsterMailbox sent an inbox.new webhook for Claudito. Use the monstermailbox skill and the official mmb CLI. ' +
        'Check trusted actionable inbox mail, claim before work, then mark done/blocked/deferred as appropriate. ' +
        'Do not reply in Telegram unless there is a blocker Troy needs to resolve.\n\n' +
        'Raw webhook payload:\n' + compactJson(payload),
    };
  }

  return null;
}

function outgoingBodyFor(source, rawBody) {
  const transformed = openClawMessagePayload(source, rawBody);
  if (!transformed) {
    return { body: rawBody, transformed: false };
  }

  return {
    body: Buffer.from(JSON.stringify(transformed)),
    transformed: true,
  };
}

async function handleWebhook(req, res, source) {
  const token = tokenFromRequest(req);

  if (!token || !safeEqual(token, WEBHOOK_TOKEN)) {
    log('warn', 'Unauthorized webhook request', { source, ip: req.socket.remoteAddress });
    return sendJson(res, 401, { error: 'Unauthorized' });
  }

  const rawBody = await readBody(req);
  if (rawBody === null) {
    log('warn', 'Payload too large', { source });
    return sendJson(res, 413, { error: 'Payload too large' });
  }

  if (HMAC_SECRET) {
    const sig = signatureFromRequest(req);
    const expected = 'sha256=' + crypto.createHmac('sha256', HMAC_SECRET).update(rawBody).digest('hex');
    const expectedHexOnly = expected.slice('sha256='.length);
    const valid = safeEqual(sig, expected) || safeEqual(sig, expectedHexOnly);
    if (!valid) {
      log('warn', 'Invalid HMAC signature', { source });
      return sendJson(res, 401, { error: 'Invalid HMAC signature' });
    }
  }

  if (!OPENCLAW_WEBHOOK_URL) {
    log('error', 'OPENCLAW_WEBHOOK_URL not configured');
    return sendJson(res, 503, { error: 'Forwarding target not configured' });
  }

  if (!ALLOW_NON_LOCAL && !isLocal(OPENCLAW_WEBHOOK_URL)) {
    log('error', 'Non-local forwarding target rejected', { target: OPENCLAW_WEBHOOK_URL });
    return sendJson(res, 503, { error: 'Non-local forwarding target not allowed' });
  }

  const outgoing = outgoingBodyFor(source, rawBody);
  const fwdHeaders = {};
  fwdHeaders['content-type'] = outgoing.transformed
    ? 'application/json'
    : (req.headers['content-type'] || 'application/octet-stream');
  if (OPENCLAW_HOOK_TOKEN) fwdHeaders['authorization'] = `Bearer ${OPENCLAW_HOOK_TOKEN}`;
  if (source) fwdHeaders['x-webhook-source'] = source;
  fwdHeaders['x-forwarded-for'] = req.socket.remoteAddress || '';
  fwdHeaders['x-forwarded-host'] = req.headers.host || '';
  fwdHeaders['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'https';
  fwdHeaders['x-forwarded-method'] = req.method || 'POST';
  fwdHeaders['x-forwarded-path'] = (req.url || '/').split('?')[0];

  try {
    const upstream = await fetch(OPENCLAW_WEBHOOK_URL, {
      method: 'POST',
      headers: fwdHeaders,
      body: outgoing.body,
    });
    log('info', 'Webhook forwarded', {
      source,
      upstreamStatus: upstream.status,
      transformed: outgoing.transformed,
    });
    return sendJson(res, 200, {
      forwarded: true,
      upstreamStatus: upstream.status,
      transformed: outgoing.transformed,
    });
  } catch (err) {
    log('error', 'Forward error', { source, error: err.message });
    return sendJson(res, 502, { error: 'Upstream unreachable' });
  }
}

const server = http.createServer(async (req, res) => {
  const method = req.method;
  const path = (req.url || '/').split('?')[0];

  if (method === 'GET' && path === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      ts: new Date().toISOString(),
      configured: {
        token: true,
        target: !!OPENCLAW_WEBHOOK_URL,
        hmac: !!HMAC_SECRET,
        queryToken: ACCEPT_QUERY_TOKEN,
        nonLocalTarget: ALLOW_NON_LOCAL,
      },
    });
  }

  if (method === 'POST' && path === '/webhook') {
    return handleWebhook(req, res, 'default');
  }

  const m = path.match(/^\/webhooks\/([^/]+)$/);
  if (method === 'POST' && m) {
    return handleWebhook(req, res, m[1]);
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.on('error', err => {
  log('error', 'Server error', { error: err.message });
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  log('info', 'Webhook forwarder started', {
    port: PORT,
    hmac: !!HMAC_SECRET,
    target: OPENCLAW_WEBHOOK_URL ? '[configured]' : '[not set]',
  });
});
