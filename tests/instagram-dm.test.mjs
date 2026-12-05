import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const dataDir = await mkdtemp(join(tmpdir(), 'finalcog-igdm-'));
Object.assign(process.env, {
  DATA_DIR: dataDir, PORT: '5000', HOST: '127.0.0.1', APP_BASE_URL: 'http://localhost:5000',
  SESSION_SECRET: 'local-test-secret-with-more-than-thirty-two-characters',
  FINALCOG_API_TOKEN: 'test-local-api-token-with-at-least-thirty-two-characters',
  IG_ACCESS_TOKEN: 'test-ig-token', IG_USER_ID: '17841400000000000',
  META_APP_SECRET: 'test-meta-app-secret', IG_WEBHOOK_VERIFY_TOKEN: 'test-verify',
});

test('Instagram comment-to-DM: verify, sign, match, send once, log', async t => {
  const graphCalls = [];
  const graph = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      graphCalls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"recipient_id":"1","message_id":"m1"}');
    });
  });
  await new Promise(r => graph.listen(0, '127.0.0.1', r));
  process.env.IG_GRAPH_BASE = `http://127.0.0.1:${graph.address().port}/v21.0`;

  const { createApplicationServer } = await import('../lib/application.mjs');
  const app = createApplicationServer();
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    await new Promise(r => app.close(r));
    await new Promise(r => graph.close(r));
    (await import('../lib/database.mjs')).db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const api = (path, opts = {}) => fetch(base + path, {
    ...opts,
    headers: { Authorization: `Bearer ${process.env.FINALCOG_API_TOKEN}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });

  // Meta subscription handshake
  let res = await fetch(`${base}/webhooks/instagram?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=abc123`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'abc123');
  res = await fetch(`${base}/webhooks/instagram?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`);
  assert.equal(res.status, 403);

  res = await api('/api/instagram/status');
  assert.deepEqual((await res.json()).missing, []);

  // Campaign: keyword GUIDE on media 555
  res = await api('/api/instagram/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Guide', media_id: '555', keyword: 'guide', dm_text: 'Here is your guide: https://example.com/g', public_reply: 'Sent you a DM!' }) });
  assert.equal(res.status, 201);
  const campaign = (await res.json()).campaign;

  const event = (id, text, extra = {}) => JSON.stringify({ object: 'instagram', entry: [{ id: '17841400000000000', time: Math.floor(Date.now() / 1000),
    changes: [{ field: 'comments', value: { id, text, from: { id: '999', username: 'fan' }, media: { id: '555' }, ...extra } }] }] });
  const post = (body, secret = 'test-meta-app-secret') => fetch(`${base}/webhooks/instagram`, {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') },
  });

  // Bad signature is rejected and sends nothing
  res = await post(event('c0', 'GUIDE'), 'wrong-secret');
  assert.equal(res.status, 401);
  assert.equal(graphCalls.length, 0);

  // Matching comment -> private reply + public reply
  res = await post(event('c1', 'Guide please!!'));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).results[0].status, 'sent');
  assert.equal(graphCalls.length, 2);
  assert.equal(graphCalls[0].path, '/v21.0/17841400000000000/messages');
  assert.deepEqual(graphCalls[0].body, { recipient: { comment_id: 'c1' }, message: { text: 'Here is your guide: https://example.com/g' } });
  assert.equal(graphCalls[0].auth, 'Bearer test-ig-token');
  assert.equal(graphCalls[1].path, '/v21.0/c1/replies');

  // Same comment again (Meta retries) -> no second DM
  res = await post(event('c1', 'Guide please!!'));
  assert.equal((await res.json()).results[0].status, 'duplicate');
  assert.equal(graphCalls.length, 2);

  // Non-matching keyword, own comment, reply thread -> ignored
  res = await post(event('c2', 'nice video'));
  assert.equal((await res.json()).results[0].reason, 'no-campaign');
  res = await post(event('c3', 'guide', { from: { id: '17841400000000000' } }));
  assert.equal((await res.json()).results[0].reason, 'own-comment');
  res = await post(event('c4', 'guide', { parent_id: 'c1' }));
  assert.equal((await res.json()).results[0].reason, 'reply-thread');
  assert.equal(graphCalls.length, 2);

  // Paused campaign sends nothing
  await api(`/api/instagram/campaigns/${campaign.id}`, { method: 'PATCH', body: JSON.stringify({ active: false }) });
  res = await post(event('c5', 'guide'));
  assert.equal((await res.json()).results[0].reason, 'no-campaign');

  res = await api('/api/instagram/replies');
  const replies = (await res.json()).replies;
  assert.equal(replies.length, 1);
  assert.equal(replies[0].status, 'sent');
  assert.equal(replies[0].commenter, 'fan');

  // Campaign API needs auth
  res = await fetch(`${base}/api/instagram/campaigns`);
  assert.equal(res.status, 401);
});
