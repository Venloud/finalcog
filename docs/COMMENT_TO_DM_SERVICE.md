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

## Next steps
1. Meta app: add the products, permissions and webhook; submit for review (owner does sign-ins and approvals).
2. Webhook endpoint + campaign table + dedupe + send.
3. UI and API: create a campaign, view sent and failed DMs.
4. Test on our own account before offering it to customers.
