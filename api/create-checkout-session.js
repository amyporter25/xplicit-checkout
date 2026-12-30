// Vercel serverless function: POST /api/create-checkout-session
// Creates a one-time Stripe Checkout session for the $29 / 10-class pack or the teen offer.
// Stores the GHL contactId in session metadata so the webhook can tag the contact after payment.
// Returns { url } — the browser then redirects to Stripe.
// The teen page sends { embedded: true } to show Stripe's form inside the page instead. That returns
// { clientSecret, publishableKey }, or { embedded: false } if no publishable key is set.
//
// Required env vars:
//   STRIPE_SECRET_KEY   sk_test_... or sk_live_...
//   PUBLIC_BASE_URL     e.g. https://your-domain.vercel.app  (used for success/cancel redirects)
// Optional env vars:
//   STRIPE_PUBLISHABLE_KEY  pk_test_... or pk_live_..., from the same Stripe account and mode as the secret key
//   STRIPE_SECRET_KEY_TEST, STRIPE_PUBLISHABLE_KEY_TEST  test keys, used by the teen page on Vercel previews
//   PRODUCT_NAME        defaults to "10-Class Pack"
//   PRODUCT_AMOUNT      price in cents, defaults to 2900 ($29.00)
//   PRODUCT_CURRENCY    defaults to "usd"

const Stripe = require('stripe');
const { getOffer, isTeenPreview } = require('./_offers');

// Must match the Stripe.js version loaded in teen.html.
const TEEN_API_VERSION = '2026-12-16.endive';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const productCurrency = (process.env.PRODUCT_CURRENCY || 'usd').toLowerCase();

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const contactId = typeof body.contactId === 'string' ? body.contactId.trim() : '';
  const customerEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  // Teen parents can come straight from the ad's lead form, with no contact id yet.
  if (!contactId && body.offer !== 'teen') {
    return res.status(400).json({ error: 'Missing contactId. Please start at Step 1.' });
  }

  const offer = getOffer(body.offer);
  const teen = body.offer === 'teen';
  const embedded = body.embedded === true && teen;
  const preview = isTeenPreview(body.offer);
  const keySuffix = preview ? '_TEST' : '';
  const stripeKey = process.env['STRIPE_SECRET_KEY' + keySuffix];
  const publishableKey = process.env['STRIPE_PUBLISHABLE_KEY' + keySuffix] || '';

  // A preview only ever talks to Stripe's test mode, so it can't charge a real card.
  const testKeys = /^(sk|rk)_test_/.test(stripeKey || '') && /^pk_test_/.test(publishableKey);
  if (preview && !testKeys) {
    // Names and key types only, never the keys themselves.
    console.log('Teen preview has no usable Stripe test keys.', JSON.stringify({
      secretKeyOk: /^(sk|rk)_test_/.test(stripeKey || ''),
      publishableKeyOk: /^pk_test_/.test(publishableKey),
      stripeVariables: Object.keys(process.env).filter((name) => /stripe/i.test(name))
    }));
    return res.status(200).json(embedded ? { preview: true } : { url: offer.successPath });
  }
  if (embedded && !publishableKey) {
    return res.status(200).json({ embedded: false });
  }

  const baseUrl = preview ? `https://${process.env.VERCEL_URL}` : process.env.PUBLIC_BASE_URL;
  if (!stripeKey || (!baseUrl && !embedded)) {
    console.error('Missing STRIPE_SECRET_KEY or PUBLIC_BASE_URL env vars');
    return res.status(500).json({ error: 'Server is not configured. Please contact the site owner.' });
  }

  const productData = { name: offer.productName };
  if (offer.productDescription) productData.description = offer.productDescription;

  // The webhook uses these to find the GHL contact and pick the right tag.
  // A preview saves no contact, so there is none to tag.
  const metadata = { offer: body.offer === 'teen' ? 'teen' : 'intro' };
  if (!preview && contactId) metadata.ghl_contact_id = contactId;

  try {
    const stripe = Stripe(stripeKey);
    const sessionParams = {
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: productCurrency,
            product_data: productData,
            unit_amount: offer.amount
          },
          quantity: 1
        }
      ],
      // Critical: pass contactId through Stripe so the webhook can match the payment back to the GHL contact.
      metadata: metadata,
      payment_intent_data: {
        metadata: metadata
      },
      allow_promotion_codes: false
    };
    // With no contact id, the webhook matches the payment by email or phone. Stripe always asks for email.
    if (!contactId) sessionParams.phone_number_collection = { enabled: true };
    if (teen) {
      // This API version renamed payment_method_types.
      sessionParams.allowed_payment_method_types = ['card'];
      // Link fills in the email saved on the parent's Link account, which may not be the one they gave us.
      // It also adds its own sign-up and a "Bank, $5 back" offer.
      sessionParams.wallet_options = { link: { display: 'never' } };
    } else {
      sessionParams.payment_method_types = ['card'];
    }
    if (embedded) {
      sessionParams.ui_mode = 'embedded_page';
      sessionParams.redirect_on_completion = 'never';
    } else {
      sessionParams.success_url = `${baseUrl}${offer.successPath}?session_id={CHECKOUT_SESSION_ID}`;
      sessionParams.cancel_url = `${baseUrl}${offer.cancelPath}`;
    }
    if (customerEmail && /^\S+@\S+\.\S+$/.test(customerEmail)) {
      sessionParams.customer_email = customerEmail;
    }
    // Leave the options out entirely when there are none: Stripe's library rejects an empty {} here.
    const session = teen
      ? await stripe.checkout.sessions.create(sessionParams, { apiVersion: TEEN_API_VERSION })
      : await stripe.checkout.sessions.create(sessionParams);
    if (embedded) {
      return res.status(200).json({ clientSecret: session.client_secret, publishableKey });
    }

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('create-checkout-session error', err && err.message);
    return res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
};
