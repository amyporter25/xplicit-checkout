// The offers sold on this site. The leading underscore keeps Vercel from serving this file.
// Prices live here, never in the browser, so a visitor can't change what they pay.

const OFFERS = {
  // 10 classes for $29: index.html, step2.html, success.html
  intro: {
    step1Tag: process.env.GHL_TAG_STEP_1 || 'step 1 form',
    step2Tag: process.env.GHL_TAG_STEP_2 || 'step 2 form',
    source: 'Website - Step 1 Form',
    productName: process.env.PRODUCT_NAME || '10-Class Pack',
    amount: parseInt(process.env.PRODUCT_AMOUNT, 10) || 2900,
    successPath: '/success.html',
    cancelPath: '/step2.html'
  },
  // 2-week Teen Program for $19: teen.html, teen-success.html
  teen: {
    step1Tag: 'teen step 1 form',
    step2Tag: 'teen step 2 form',
    unmatchedTag: 'teen check match',
    source: 'Website - Teen Step 1 Form',
    paidSource: 'Website - Teen Program payment',
    productName: 'Level Up: 2 Weeks of Teen Boxing + Strength',
    productDescription:
      'Limit 1 per customer. A parent or legal guardian must sign a liability waiver for any minor under 18 before the first class. Canceling a class less than 5 hours before it starts, or missing it, forfeits the promo with no refund.',
    amount: 1900,
    successPath: '/teen-success.html',
    cancelPath: '/teen'
  }
};

// Vercel preview copies of the teen pages can be clicked through without saving
// a contact in GHL or charging a card.
const PREVIEW_CONTACT_ID = 'preview-contact';

function getOffer(key) {
  return Object.prototype.hasOwnProperty.call(OFFERS, key) ? OFFERS[key] : OFFERS.intro;
}

function isTeenPreview(key) {
  return key === 'teen' && process.env.VERCEL_ENV === 'preview';
}

module.exports = { getOffer, isTeenPreview, PREVIEW_CONTACT_ID };
