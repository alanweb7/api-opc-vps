require('dotenv').config();
const Fastify = require('fastify');
const axios = require('axios');
const crypto = require('crypto');

const app = Fastify({ logger: true });

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const WEBHOOK_URL = process.env.WEBHOOK_URL;
const WEBHOOK_AUTH = process.env.WEBHOOK_AUTH || '';
const OPENCLAW_GATEWAY_URL = (process.env.OPENCLAW_GATEWAY_URL || '').replace(/\/$/, '');
const OPENCLAW_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN;
const DEFAULT_AGENT = process.env.DEFAULT_AGENT || 'main';
const DEFAULT_USER = process.env.DEFAULT_USER || 'opc-default';
const DEFAULT_TIMEOUT_MS = Number(process.env.OPENCLAW_TIMEOUT_MS || 120000);

if (!WEBHOOK_URL) throw new Error('WEBHOOK_URL is required');
if (!OPENCLAW_GATEWAY_URL || !OPENCLAW_TOKEN) throw new Error('OPENCLAW_GATEWAY_URL and OPENCLAW_GATEWAY_TOKEN are required');

const OPENCLAW_HTTP_BASE = OPENCLAW_GATEWAY_URL
  .replace(/^wss:\/\//i, 'https://')
  .replace(/^ws:\/\//i, 'http://');

function sanitizeCallbackUrl(url) {
  if (!url) return '';
  let u = String(url).trim();
  u = u.replace(/^hhttps:\/\//i, 'https://').replace(/^hhttp:\/\//i, 'http://');
  if (!/^https?:\/\//i.test(u)) return '';
  return u;
}

function extractText(responseData) {
  try {
    const outputs = responseData?.output || [];
    const chunks = [];
    for (const item of outputs) {
      const content = item?.content || [];
      for (const part of content) {
        if (part?.type === 'output_text' && part?.text) chunks.push(part.text);
      }
    }
    return chunks.join('\n').trim();
  } catch {
    return '';
  }
}

async function callOpenClaw({ message, agent, user }) {
  const model = `openclaw:${agent || DEFAULT_AGENT}`;
  const payload = { model, input: message, user: user || DEFAULT_USER };

  const res = await axios.post(`${OPENCLAW_HTTP_BASE}/v1/responses`, payload, {
    headers: {
      Authorization: `Bearer ${OPENCLAW_TOKEN}`,
      'content-type': 'application/json'
    },
    timeout: DEFAULT_TIMEOUT_MS
  });

  return res.data;
}

async function postWebhook(payload, callbackUrl, callbackAuth) {
  const targetUrl = sanitizeCallbackUrl(callbackUrl) || WEBHOOK_URL;
  const headers = { 'content-type': 'application/json' };
  const authHeader = callbackAuth || WEBHOOK_AUTH;
  if (authHeader) headers.authorization = authHeader;
  await axios.post(targetUrl, payload, { headers, timeout: 15000 });
}

app.get('/health', async () => ({ ok: true, service: 'opc', ts: new Date().toISOString() }));

app.post('/opc/send', async (req, reply) => {
  const body = req.body || {};
  const requestId = body.requestId || crypto.randomUUID();
  const message = String(body.message || '').trim();
  const agent = String(body.agent || DEFAULT_AGENT);
  const user = String(body.user || DEFAULT_USER);
  const metadata = body.metadata || {};
  const callbackUrl = sanitizeCallbackUrl(body.callbackUrl);
  const callbackAuth = body.callbackAuth ? String(body.callbackAuth) : '';

  if (!message) return reply.code(400).send({ ok: false, error: 'message is required' });

  reply.code(202).send({ ok: true, requestId, acceptedAt: new Date().toISOString() });

  const startedAt = Date.now();
  try {
    const responseData = await callOpenClaw({ message, agent, user });
    const text = extractText(responseData);
    const finishedAt = Date.now();

    await postWebhook({
      event: 'opc.response',
      ok: true,
      requestId,
      ts: new Date().toISOString(),
      latencyMs: finishedAt - startedAt,
      request: { message, agent, user, metadata },
      response: responseData,
      answerText: text
    }, callbackUrl, callbackAuth);
  } catch (err) {
    const finishedAt = Date.now();
    const normalizedErr = {
      message: err?.message || 'unknown error',
      status: err?.response?.status,
      data: err?.response?.data
    };

    app.log.error({ requestId, normalizedErr }, 'opc send failed');

    try {
      await postWebhook({
        event: 'opc.response',
        ok: false,
        requestId,
        ts: new Date().toISOString(),
        latencyMs: finishedAt - startedAt,
        request: { message, agent, user, metadata },
        error: normalizedErr
      }, callbackUrl, callbackAuth);
    } catch (webhookErr) {
      app.log.error({ requestId, webhookErr }, 'webhook post failed');
    }
  }
});

app.listen({ port: PORT, host: HOST })
  .then(() => app.log.info(`OPC API listening on ${HOST}:${PORT}`))
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
