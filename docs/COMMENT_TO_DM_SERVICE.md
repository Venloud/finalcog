# Comment-to-DM service (planned, 2026-12-02)

Owner request: Final Cog should offer "comment a keyword, get a DM" for customers' posts (the ManyChat-style funnel), built on official APIs only.

## Instagram (build this)
- Official Graph API **private reply**: `POST /{ig-user-id}/messages` with `recipient: { comment_id }`. One DM per comment, up to 7 days after the comment; it opens the chat if none exists.
- Needs: the customer's Instagram Professional (Business/Creator) account linked to a Facebook Page; our Meta app with `instagram_manage_comments` + `instagram_manage_messages` (Meta app review); a `comments` webhook subscription.
- Flow: webhook → match the campaign keyword on that post → send the private reply once (dedupe by comment_id in the store) → log it → optional public reply ("Sent you a DM").
- Limits to enforce server-side: one reply per comment, the 7-day window, Graph API rate limits, opt-out words, pacing.

## TikTok (not yet)
- The Business Messaging API is reply-only (48 h after the user DMs first). The Nov 2026 Comment-to-Message pilot is limited (US/ID/TH/VN, eligible business accounts, high-intent comments, 48 h, adults only, review needed).
- Until then, offer the "comment + DM me" pattern: an auto public reply that tells the user to DM, then an automated reply to the inbound DM.

## Not allowed
No bots that use private or unofficial APIs, drive the app directly, or log in as the user. They break platform terms and risk customer accounts.

## Fits Final Cog's design
Same rules as the rest of the app (see the hosting notes): a plain Node server, env-var secrets, a local SQLite/file store, one JSON API behind the UI plus the MCP server, so an AI can create campaigns (post, keyword, DM text, link) and read results.

## Free references to study (don't copy blindly; check licenses)
n8n "Instagram auto DMs" template, InstaAuto (MIT), CampaignCue / instagram-comment-to-dm (MIT), the `instagram_connect` Ruby gem (`private_reply`). ManyChat's free plan is the competitor baseline: 25 contacts, branded.

## Built (2026-12-02): Instagram backend
- `lib/instagram-dm.mjs`: SQLite tables `ig_dm_campaigns` and `ig_dm_replies`; keyword and media matching; one DM per comment (claimed in the DB before sending, so Meta retries never double-send); 7-day window; skips your own comments and reply threads; hourly cap (`IG_DM_MAX_PER_HOUR`, default 150); optional public reply; HMAC-SHA256 signature check on every webhook.
- Public webhook: `GET/POST /webhooks/instagram` (subscription handshake plus signed events).
- Local API (same auth as the rest): `GET /api/instagram/status`, `GET|POST /api/instagram/campaigns`, `PATCH|DELETE /api/instagram/campaigns/:id`, `GET /api/instagram/replies`.
- Config: `IG_ACCESS_TOKEN`, `IG_USER_ID`, `META_APP_SECRET`, `IG_WEBHOOK_VERIFY_TOKEN` (env or local credential store); see `.env.example`.
- Test: `node --test tests/instagram-dm.test.mjs` runs against a mock Graph API (handshake, bad signature, send, retry dedupe, ignores, pause, auth).

## Still to do
1. Owner: create the Meta app (Instagram API with Instagram Login), add `instagram_business_manage_comments` and `instagram_business_manage_messages`, and get a token for our test account. Set the env vars.
2. A public HTTPS URL for the webhook (Meta can't reach localhost), e.g. a Cloudflare Tunnel to the PC, later AWS. Subscribe to the `comments` field with the verify token.
3. A UI panel and MCP tools for campaigns (the API exists).
4. A live test on our own account; submit for Meta app review before serving customers.
5. Multi-account (per-customer tokens) when it becomes a paid service.
