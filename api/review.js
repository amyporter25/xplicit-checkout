// Vercel serverless function: POST /api/review
// Records what someone did on the review page (review.html) on their GHL contact.
//
// Body: { action, contactId?, rating?, message?, okToContact?, name?, email? }
//   action "open"      The page was opened                      -> note
//   action "rate"      A star was tapped                        -> rating field, note, tags
//   action "google"    The Google link was tapped (under 5)     -> note, tag
//   action "feedback"  The feedback form was sent               -> fields, note, tags
//
// contactId comes from the link GHL sends: /review?c={{contact.id}}
// Without it, only "feedback" is saved, matched to a contact by the email they type.
//
// Tags are added last so that a workflow they trigger can already read the fields.
//
// Required env vars: GHL_API_KEY, GHL_LOCATION_ID
// Optional GHL custom fields (contact): review_rating, review_feedback

const GHL_API_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';

const TAG_FIVE = 'review 5 stars';
const TAG_UNDER_FIVE = 'review under 5 stars';
const TAG_GOOGLE = 'review google click';
const TAG_FEEDBACK = 'review feedback sent';

const MAX_MESSAGE = 2000;

async function ghl(method, path, payload) {
  const res = await fetch(`${GHL_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GHL_API_KEY}`,
      Version: GHL_API_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GHL ${method} failed: ${res.status} ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch (e) { return {}; }
}

const addNote = (id, body) => ghl('POST', `/contacts/${id}/notes`, { body });
const addTags = (id, tags) => ghl('POST', `/contacts/${id}/tags`, { tags });
const removeTags = (id, tags) => ghl('DELETE', `/contacts/${id}/tags`, { tags });

// The custom fields are a convenience. The note holds the same facts, so a missing
// field must not lose someone's feedback.
async function setFields(id, fields) {
  const customFields = Object.keys(fields).map((key) => ({ key, fieldValue: fields[key] }));
  try {
    await ghl('PUT', `/contacts/${id}`, { customFields });
  } catch (err) {
    console.error('review: could not set custom fields', err.message);
  }
}

// Someone can go back and change their rating, so only the latest rating tag stays.
async function tagRating(id, rating, extraTags) {
  const current = rating === 5 ? TAG_FIVE : TAG_UNDER_FIVE;
  const other = rating === 5 ? TAG_UNDER_FIVE : TAG_FIVE;
  try {
    await removeTags(id, [other]);
  } catch (err) {
    console.error('review: could not remove old rating tag', err.message);
  }
  await addTags(id, [current].concat(extraTags || []));
}

const str = (value) => (typeof value === 'string' ? value.trim() : '');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!process.env.GHL_API_KEY || !process.env.GHL_LOCATION_ID) {
    console.error('review: missing GHL_API_KEY or GHL_LOCATION_ID');
    return res.status(500).json({ error: 'Server is not configured.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const action = str(body.action);
  const rating = Number(body.rating);
  const validRating = Number.isInteger(rating) && rating >= 1 && rating <= 5;
  let contactId = str(body.contactId);

  if (contactId && !/^[A-Za-z0-9_-]{6,64}$/.test(contactId)) {
    return res.status(400).json({ error: 'Invalid contactId' });
  }
  if (!['open', 'rate', 'google', 'feedback'].includes(action)) {
    return res.status(400).json({ error: 'Unknown action' });
  }
  if ((action === 'rate' || action === 'feedback') && !validRating) {
    return res.status(400).json({ error: 'Rating must be 1 to 5' });
  }
  if (action !== 'feedback' && !contactId) {
    return res.status(200).json({ saved: false });
  }

  try {
    if (action === 'open') {
      await addNote(contactId, 'Review page: opened the page');
    }

    if (action === 'rate') {
      const five = rating === 5;
      await setFields(contactId, { review_rating: rating });
      await addNote(contactId, five
        ? 'Review page: tapped 5 stars and was sent to Google'
        : `Review page: tapped ${rating} star${rating === 1 ? '' : 's'}`);
      await tagRating(contactId, rating, five ? [TAG_GOOGLE] : []);
    }

    if (action === 'google') {
      await addNote(contactId, 'Review page: tapped the Google review link');
      await addTags(contactId, [TAG_GOOGLE]);
    }

    if (action === 'feedback') {
      const message = str(body.message);
      if (!message) return res.status(400).json({ error: 'Please write your feedback first.' });
      if (message.length > MAX_MESSAGE) {
        return res.status(400).json({ error: `Please keep it under ${MAX_MESSAGE} characters.` });
      }

      if (!contactId) {
        const name = str(body.name).slice(0, 100);
        const email = str(body.email).toLowerCase();
        if (!name || !/^\S+@\S+\.\S+$/.test(email)) {
          return res.status(400).json({ error: 'Please add your name and a valid email.' });
        }
        // No tags here: tags sent on an upsert can replace the ones a contact already has.
        const data = await ghl('POST', '/contacts/upsert', {
          locationId: process.env.GHL_LOCATION_ID,
          name,
          email,
          source: 'Review page'
        });
        contactId = data.contact && data.contact.id;
        if (!contactId) throw new Error('GHL upsert returned no contact id');
      }

      const reply = body.okToContact === true ? 'Yes' : 'No';
      await setFields(contactId, { review_rating: rating, review_feedback: message });
      await addNote(contactId,
        `Review page: feedback sent\nRating: ${rating} of 5\nOK to contact them about it: ${reply}\n\n${message}`);
      try {
        await tagRating(contactId, rating, [TAG_FEEDBACK]);
      } catch (err) {
        // The feedback is saved in the note, so don't ask them to send it again.
        console.error('review: feedback saved but not tagged', contactId, err.message);
      }
    }

    return res.status(200).json({ saved: true });
  } catch (err) {
    console.error(`review: ${action} failed`, err.message);
    return res.status(502).json({ error: 'That didn’t go through. Please try again, or call us at 619-831-8726.' });
  }
};
