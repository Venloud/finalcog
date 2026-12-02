// Instagram comment-to-DM ("comment a keyword, get a DM") on the official Graph API.
// Each matching comment gets exactly one private reply (recipient: { comment_id }),
// within Instagram's 7-day window, deduplicated in SQLite and paced per hour.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { db } from './database.mjs';
import { getLocalCredential } from './local-secrets.mjs';
import { HttpError } from './http.mjs';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

db.exec(`
CREATE TABLE IF NOT EXISTS ig_dm_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  media_id TEXT NOT NULL DEFAULT '',
  keyword TEXT NOT NULL DEFAULT '',
  dm_text TEXT NOT NULL,
  public_reply TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ig_dm_replies (
  comment_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  media_id TEXT NOT NULL DEFAULT '',
  commenter TEXT NOT NULL DEFAULT '',
  comment_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
`);

const now = () => new Date().toISOString();
const cred = (env, name) => process.env[env] || getLocalCredential(name) || '';

export function instagramSettings() {
  return {
    accessToken: cred('IG_ACCESS_TOKEN', 'ig_access_token'),
    igUserId: cred('IG_USER_ID', 'ig_user_id'),
    appSecret: cred('META_APP_SECRET', 'meta_app_secret'),
    verifyToken: cred('IG_WEBHOOK_VERIFY_TOKEN', 'ig_webhook_verify_token'),
    graphBase: (process.env.IG_GRAPH_BASE || 'https://graph.instagram.com/v21.0').replace(/\/$/, ''),
    maxPerHour: Number(process.env.IG_DM_MAX_PER_HOUR || 150),
  };
}

export function instagramConfigProblems() {
  const s = instagramSettings();
  const missing = [];
  if (!s.accessToken) missing.push('IG_ACCESS_TOKEN');
  if (!s.igUserId) missing.push('IG_USER_ID');
  if (!s.appSecret) missing.push('META_APP_SECRET');
  if (!s.verifyToken) missing.push('IG_WEBHOOK_VERIFY_TOKEN');
  return missing;
}

// ---------- campaigns ----------
function cleanCampaign(input, existing = {}) {
  const pick = (key, max) => {
    const value = input[key] ?? existing[key] ?? '';
    if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${key} must be text up to ${max} characters.`);
    return value.trim();
  };
  const campaign = {
    name: pick('name', 120),
    media_id: pick('media_id', 64),
    keyword: pick('keyword', 60),
    dm_text: pick('dm_text', 1000),
    public_reply: pick('public_reply', 300),
    active: input.active === undefined ? (existing.active ?? 1) : (input.active ? 1 : 0),
  };
  if (!campaign.dm_text) throw new HttpError(400, 'dm_text is required.');
  if (campaign.media_id && !/^\d+$/.test(campaign.media_id)) throw new HttpError(400, 'media_id must be an Instagram media id (digits).');
  return campaign;
}

export function listCampaigns() {
  return db.prepare('SELECT * FROM ig_dm_campaigns ORDER BY created_at DESC').all()
    .map(c => ({ ...c, active: Boolean(c.active) }));
}

export function createCampaign(input) {
  const c = cleanCampaign(input);
  const id = randomUUID();
  const t = now();
  db.prepare(`INSERT INTO ig_dm_campaigns (id, name, media_id, keyword, dm_text, public_reply, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, c.name, c.media_id, c.keyword, c.dm_text, c.public_reply, c.active, t, t);
  return listCampaigns().find(x => x.id === id);
}

export function updateCampaign(id, input) {
  const existing = db.prepare('SELECT * FROM ig_dm_campaigns WHERE id = ?').get(id);
  if (!existing) throw new HttpError(404, 'Campaign not found.');
  const c = cleanCampaign(input, existing);
  db.prepare(`UPDATE ig_dm_campaigns SET name = ?, media_id = ?, keyword = ?, dm_text = ?, public_reply = ?, active = ?, updated_at = ? WHERE id = ?`)
    .run(c.name, c.media_id, c.keyword, c.dm_text, c.public_reply, c.active, now(), id);
  return listCampaigns().find(x => x.id === id);
}

export function deleteCampaign(id) {
  if (!db.prepare('DELETE FROM ig_dm_campaigns WHERE id = ?').run(id).changes) throw new HttpError(404, 'Campaign not found.');
}

export function listReplies(limit = 100) {
  return db.prepare('SELECT * FROM ig_dm_replies ORDER BY created_at DESC LIMIT ?').all(Math.min(Math.max(Number(limit) || 100, 1), 500));
}

// ---------- matching ----------
const normalize = text => String(text || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ');

export function matchCampaign(comment) {
  const words = new Set(normalize(comment.text).split(/\s+/).filter(Boolean));
  const candidates = db.prepare('SELECT * FROM ig_dm_campaigns WHERE active = 1 ORDER BY media_id DESC, created_at ASC').all();
  return candidates.find(c => (!c.media_id || c.media_id === comment.mediaId) &&
    (!c.keyword || normalize(c.keyword).split(/\s+/).filter(Boolean).every(w => words.has(w)))) || null;
}

// ---------- webhook ----------
export function verifySubscription(url) {
  const s = instagramSettings();
  if (url.searchParams.get('hub.mode') !== 'subscribe' || !s.verifyToken) return null;
  const token = url.searchParams.get('hub.verify_token') || '';
  const a = Buffer.from(token), b = Buffer.from(s.verifyToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return url.searchParams.get('hub.challenge') || '';
}

export function validSignature(rawBody, header) {
  const { appSecret } = instagramSettings();
  if (!appSecret || !header || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex'));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function commentsFromPayload(payload) {
  if (payload?.object !== 'instagram' || !Array.isArray(payload.entry)) return [];
  const out = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (!['comments', 'live_comments'].includes(change.field) || !v.id) continue;
      out.push({
        commentId: String(v.id),
        text: String(v.text || ''),
        fromId: String(v.from?.id || ''),
        username: String(v.from?.username || ''),
        mediaId: String(v.media?.id || ''),
        parentId: String(v.parent_id || ''),
        time: entry.time ? Number(entry.time) * (Number(entry.time) < 1e12 ? 1000 : 1) : Date.now(),
      });
    }
  }
  return out;
}

async function graphPost(path, body, fetchImpl) {
  const s = instagramSettings();
  const res = await fetchImpl(`${s.graphBase}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.accessToken}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Graph API ${res.status}`);
  return data;
}

export async function handleComment(comment, { fetchImpl = fetch } = {}) {
  const s = instagramSettings();
  if (comment.parentId) return { status: 'ignored', reason: 'reply-thread' };
  if (comment.fromId && comment.fromId === s.igUserId) return { status: 'ignored', reason: 'own-comment' };
  if (Date.now() - comment.time > SEVEN_DAYS_MS) return { status: 'ignored', reason: 'older-than-7-days' };
  const campaign = matchCampaign(comment);
  if (!campaign) return { status: 'ignored', reason: 'no-campaign' };
  const sentLastHour = db.prepare("SELECT COUNT(*) AS n FROM ig_dm_replies WHERE status = 'sent' AND created_at > ?")
    .get(new Date(Date.now() - 3600_000).toISOString()).n;
  const status = sentLastHour >= s.maxPerHour ? 'skipped-rate-limit' : 'sending';
  const claimed = db.prepare(`INSERT OR IGNORE INTO ig_dm_replies (comment_id, campaign_id, media_id, commenter, comment_text, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(comment.commentId, campaign.id, comment.mediaId, comment.username, comment.text.slice(0, 500), status, now()).changes;
  if (!claimed) return { status: 'duplicate' };
  if (status !== 'sending') return { status };
  try {
    await graphPost(`${s.igUserId}/messages`, { recipient: { comment_id: comment.commentId }, message: { text: campaign.dm_text } }, fetchImpl);
    let publicError = '';
    if (campaign.public_reply) {
      try { await graphPost(`${comment.commentId}/replies`, { message: campaign.public_reply }, fetchImpl); }
      catch (e) { publicError = `public reply failed: ${e.message}`; }
    }
    db.prepare("UPDATE ig_dm_replies SET status = 'sent', error = ? WHERE comment_id = ?").run(publicError, comment.commentId);
    return { status: 'sent', campaignId: campaign.id };
  } catch (error) {
    db.prepare("UPDATE ig_dm_replies SET status = 'failed', error = ? WHERE comment_id = ?").run(String(error.message).slice(0, 500), comment.commentId);
    return { status: 'failed', error: error.message };
  }
}

async function readRaw(request, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Public endpoint for Meta: GET = subscription check, POST = signed events.
export async function handleInstagramWebhook(request, response, url, { fetchImpl = fetch } = {}) {
  if (request.method === 'GET') {
    const challenge = verifySubscription(url);
    if (challenge === null) throw new HttpError(403, 'Webhook verification failed.');
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(challenge);
    return;
  }
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const raw = await readRaw(request);
  if (!validSignature(raw, String(request.headers['x-hub-signature-256'] || ''))) throw new HttpError(401, 'Invalid signature.');
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON.'); }
  const results = [];
  for (const comment of commentsFromPayload(payload)) results.push(await handleComment(comment, { fetchImpl }));
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, results }));
}
