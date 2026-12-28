// Vercel serverless function: POST /api/log-activity
// Writes a short note onto a GHL contact so page visits appear in the contact's activity log.
// The browser sends { contactId, event } — `event` is a whitelisted key so callers can't
// inject arbitrary note bodies. Fire-and-forget from the client: failures are silent.
//
// Required env vars:
//   GHL_API_KEY      Private Integration token
//   GHL_LOCATION_ID  Sub-account Location ID (used only to sanity-check config)

const { PREVIEW_CONTACT_ID, isTeenPreview } = require('./_offers');

const GHL_API_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';

// Whitelist of allowed events → note body. Add new events here as the funnel grows.
const EVENT_NOTES = {
  viewed_step_2: 'Viewed Step 2 checkout page',
  reached_success: 'Reached post-payment confirmation page',
  teen_viewed_step_2: 'Viewed Teen Program Step 2 checkout page',
  teen_reached_success: 'Reached Teen Program post-payment confirmation page'
};

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GHL_API_KEY;
  if (!apiKey) {
    console.error('log-activity: missing GHL_API_KEY');
    return res.status(500).json({ error: 'Server not configured' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const contactId = typeof body.contactId === 'string' ? body.contactId.trim() : '';
  const event = typeof body.event === 'string' ? body.event.trim() : '';

  if (!contactId || !/^[A-Za-z0-9_-]{6,64}$/.test(contactId)) {
    return res.status(400).json({ error: 'Invalid contactId' });
  }
  const noteBody = EVENT_NOTES[event];
  if (!noteBody) {
    return res.status(400).json({ error: 'Unknown event' });
  }

  if (contactId === PREVIEW_CONTACT_ID || (event.startsWith('teen_') && isTeenPreview('teen'))) {
    return res.status(200).json({ logged: false });
  }

  try {
    const ghlRes = await fetch(`${GHL_API_BASE}/contacts/${encodeURIComponent(contactId)}/notes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Version: GHL_API_VERSION,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ body: noteBody })
    });

    if (!ghlRes.ok) {
      const text = await ghlRes.text();
      console.error('log-activity: GHL note failed', ghlRes.status, text);
      return res.status(502).json({ error: 'Could not log activity' });
    }

    return res.status(200).json({ logged: true });
  } catch (err) {
    console.error('log-activity error', err && err.message);
    return res.status(500).json({ error: 'Unexpected error' });
  }
};
