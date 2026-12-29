// Vercel serverless function: POST /api/stripe-webhook
// Stripe calls this URL when events happen (checkout completed, payment failed, refund, etc.).
// On checkout.session.completed we add the offer's Step 2 tag to the matching GHL contact.
//
// Required env vars:
//   STRIPE_SECRET_KEY            sk_test_... or sk_live_...
//   STRIPE_WEBHOOK_SECRET        whsec_... (created in Stripe Dashboard after first deploy)
//   GHL_API_KEY                  GHL Private Integration token
//   GHL_LOCATION_ID              GHL sub-account Location ID
// Optional:
//   GHL_TAG_STEP_2               tag name; defaults to "step 2 form"

const Stripe = require('stripe');
const { getOffer } = require('./_offers');

const GHL_API_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function addTagsToContact(contactId, tags) {
  const apiKey = process.env.GHL_API_KEY;
  if (!apiKey || !contactId) return;

  const response = await fetch(`${GHL_API_BASE}/contacts/${contactId}/tags`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Version: GHL_API_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ tags })
  });
  if (!response.ok) {
    const text = await response.text();
    console.error('GHL add-tag failed', response.status, text);
    const error = new Error(`GHL add-tag failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
}

async function ghl(path, options) {
  const response = await fetch(`${GHL_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.GHL_API_KEY}`,
      Version: GHL_API_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    }
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`GHL ${path.split('?')[0]} failed: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Finds the contact for a payment that came without a contact id. Looks up the email and the phone separately,
// because a parent may use one email on the ad's lead form and another at checkout.
// Returns { id, unmatched }. unmatched means nobody was found, so a new contact was created.
async function findPayer(customer, offer) {
  const email = (customer.email || '').trim().toLowerCase();
  const phone = (customer.phone || '').trim();
  if (!email && !phone) return {};
  const locationId = process.env.GHL_LOCATION_ID;

  const matches = [];
  for (const [field, value] of [['email', email], ['number', phone]]) {
    if (!value) continue;
    const query = new URLSearchParams({ locationId, [field]: value });
    try {
      const { contact } = await ghl(`/contacts/search/duplicate?${query}`);
      if (contact && contact.id) matches.push(contact);
    } catch (err) {
      // The upsert below matches by email or phone too, so a failed lookup doesn't lose the payment.
      console.error('GHL contact lookup failed', err.message);
    }
  }
  // If they point to two people, the one who came in through this offer is the one paying.
  const match = matches.find((c) => (c.tags || []).includes(offer.step1Tag)) || matches[0];
  if (match) return { id: match.id, unmatched: false };

  // Nobody yet: the payment beat the lead form into GHL, or they never filled it in.
  // GHL joins the two by email or phone when the lead form arrives.
  const [firstName, ...rest] = (customer.name || '').trim().split(/\s+/);
  const contact = { locationId, source: offer.paidSource };
  if (email) contact.email = email;
  if (phone) contact.phone = phone;
  if (firstName) contact.firstName = firstName;
  if (rest.length) contact.lastName = rest.join(' ');
  // No tags here: on an existing contact, this list would replace all of their tags.
  const created = await ghl('/contacts/upsert', { method: 'POST', body: JSON.stringify(contact) });
  // If a lookup above failed, the upsert may still have matched someone; `new` tells us.
  return { id: created.contact && created.contact.id, unmatched: created.new !== false };
}

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end('Method not allowed');
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeKey || !webhookSecret) {
    console.error('Missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET env vars');
    return res.status(500).end('Server not configured');
  }

  const stripe = Stripe(stripeKey);
  const signature = req.headers['stripe-signature'];

  let event;
  try {
    const rawBody = await readRawBody(req);
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error('Stripe signature verification failed', err.message);
    return res.status(400).end(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const metadata = session.metadata || {};
      const offer = getOffer(metadata.offer);
      let contactId = metadata.ghl_contact_id || null;
      let tags = [offer.step2Tag];
      const usePayerDetails = async () => {
        const payer = await findPayer(session.customer_details || {}, offer);
        contactId = payer.id || null;
        // Starts the GHL alert that asks the team to check who paid.
        if (payer.unmatched) tags = [offer.step2Tag, offer.unmatchedTag];
      };
      if (!contactId && metadata.offer === 'teen') await usePayerDetails();
      if (contactId) {
        try {
          await addTagsToContact(contactId, tags);
        } catch (err) {
          // A mistyped or deleted contact id in a payment link would fail on every retry.
          if (metadata.offer !== 'teen' || !metadata.ghl_contact_id || ![400, 404].includes(err.status)) throw err;
          await usePayerDetails();
          if (!contactId) throw err;
          await addTagsToContact(contactId, tags);
        }
        console.log(`Tagged GHL contact ${contactId} with "${tags.join('", "')}"`);
      } else {
        console.warn('checkout.session.completed could not be matched to a GHL contact', session.id);
      }
    } else {
      console.log('Ignoring Stripe event type:', event.type);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('webhook handler error', err);
    // Return 500 so Stripe retries the delivery.
    return res.status(500).end('Webhook handler failed');
  }
}

// Tell Vercel NOT to parse the body — Stripe needs the raw bytes to verify the signature.
handler.config = { api: { bodyParser: false } };

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
