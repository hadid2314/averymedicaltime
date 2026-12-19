// Creates a Stripe Checkout session for the bag.
// Prices, names and images are set here on the server, never taken from the browser.
// Needs the Netlify environment variable STRIPE_SECRET_KEY.

const SITE = 'https://averymedicaltime.com';
const SLOGAN_PRICE = 3800;    // pence
const CHARACTER_PRICE = 4200; // pence
const SHIPPING = { name: 'UK tracked delivery', amount: 495, min: 3, max: 7 };
const SIZES = ['S', 'M', 'L', 'XL', 'XXL'];

const ROLES = [
  { id: 'medstudent', n: 'Medical Student' },
  { id: 'resident', n: 'Resident Doctor' },
  { id: 'sho', n: 'Senior House Officer' },
  { id: 'registrar', n: 'Registrar' },
  { id: 'consultant', n: 'Consultant' },
];
const COLS = [
  { id: 'black', n: 'Jet Black' },
  { id: 'navy', n: 'Oxford Navy' },
  { id: 'grey', n: 'Heather Grey' },
  { id: 'sand', n: 'Desert Sand' },
];
const CH = [
  { id: 'consultant', n: 'The Consultant', c: 'Vanilla Milkshake' },
  { id: 'registrar', n: 'The Registrar', c: 'Jet Black' },
  { id: 'staffnurse', n: 'The Staff Nurse', c: 'Heather Grey' },
  { id: 'patient', n: 'The Patient', c: 'Earthy Green' },
  { id: 'porter', n: 'The Porter', c: 'Oxford Navy' },
  { id: 'visitor', n: 'The Visitor', c: 'Mustard' },
  { id: 'f1', n: 'The Resident Doctor', c: 'Burnt Orange' },
];

// Simple per-visitor limit: at most 8 checkout attempts per 10 minutes. Memory is per warm instance, so this is a
// brake on floods rather than a hard wall; Stripe's own limits sit behind it.
const WINDOW_MS = 10 * 60 * 1000, MAX_HITS = 8, hits = new Map();
function tooMany(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  return list.length > MAX_HITS;
}

const json = (status, body) => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  body: JSON.stringify(body),
});

// Turn one bag entry into a Stripe line item, or null if it is not a real product.
function lineItem(it) {
  if (!it || typeof it !== 'object') return null;
  const q = Number(it.q), a = Number(it.a), b = Number(it.b);
  if (!Number.isInteger(q) || q < 1 || q > 20) return null;
  if (!SIZES.includes(it.s)) return null;

  if (it.kind === 's' || it.kind === 'm') {
    const r = ROLES[a], c = COLS[b];
    if (!r || !c) return null;
    const simple = it.kind === 'm';
    const style = simple ? 'Simple (small chest print)' : 'Bold (big print)';
    return {
      quantity: q,
      price_data: {
        currency: 'gbp',
        unit_amount: SLOGAN_PRICE,
        product_data: {
          name: `Very ${r.n} Time sweatshirt`,
          description: `${style} · ${c.n} · Size ${it.s}`,
          images: [`${SITE}/img/${simple ? 'm' : 's'}-${r.id}-${c.id}.webp`],
          metadata: { design: `slogan-${simple ? 'simple' : 'bold'}`, grade: r.n, style: simple ? 'Simple' : 'Bold', colour: c.n, size: it.s },
        },
      },
    };
  }
  if (it.kind === 'c') {
    const p = CH[a];
    if (!p) return null;
    return {
      quantity: q,
      price_data: {
        currency: 'gbp',
        unit_amount: CHARACTER_PRICE,
        product_data: {
          name: `${p.n} character sweatshirt`,
          description: `${p.c} · Size ${it.s}`,
          images: [`${SITE}/img/${p.id}.webp`],
          metadata: { design: `character-${p.id}`, character: p.n, colour: p.c, size: it.s },
        },
      },
    };
  }
  return null;
}

// Stripe's API takes form encoding with bracketed keys: line_items[0][price_data][currency]=gbp
function encode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') encode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join('&');
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Use POST.' });

  // Only our own pages may start a checkout (blocks other sites calling this from a visitor's browser).
  const origin = event.headers.origin || event.headers.Origin || '';
  if (origin && origin !== SITE && origin !== 'https://www.averymedicaltime.com' && !/^http:\/\/localhost(:\d+)?$/.test(origin)) {
    return json(403, { error: 'Not allowed.' });
  }
  const ctype = String(event.headers['content-type'] || event.headers['Content-Type'] || '');
  if (!ctype.toLowerCase().startsWith('application/json')) return json(415, { error: 'Bad request.' });
  if (String(event.body || '').length > 20000) return json(413, { error: 'Bad request.' });
  const ip = event.headers['x-nf-client-connection-ip'] || String(event.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (tooMany(ip)) return json(429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return json(503, { error: 'Payments are not switched on yet.' });

  let bag;
  try { bag = JSON.parse(event.body || '{}').items; } catch { return json(400, { error: 'Bad request.' }); }
  if (!Array.isArray(bag) || bag.length === 0 || bag.length > 30) return json(400, { error: 'Your bag is empty.' });

  const items = bag.map(lineItem);
  if (items.some((x) => !x)) return json(400, { error: 'Something in your bag is no longer available. Please remove it and try again.' });

  // Short order summary for the dashboard and receipts (Stripe caps each metadata value at 500 characters).
  const summary = items
    .map((x) => `${x.quantity}x ${x.price_data.product_data.name} (${x.price_data.product_data.description})`)
    .join(' | ')
    .slice(0, 500);

  const params = {
    mode: 'payment',
    success_url: `${SITE}/?paid=1&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE}/?cancelled=1`,
    line_items: Object.fromEntries(items.map((x, i) => [i, x])),
    shipping_address_collection: { allowed_countries: { 0: 'GB' } },
    shipping_options: {
      0: {
        shipping_rate_data: {
          type: 'fixed_amount',
          display_name: SHIPPING.name,
          fixed_amount: { amount: SHIPPING.amount, currency: 'gbp' },
          delivery_estimate: {
            minimum: { unit: 'business_day', value: SHIPPING.min },
            maximum: { unit: 'business_day', value: SHIPPING.max },
          },
        },
      },
    },
    phone_number_collection: { enabled: 'true' },
    allow_promotion_codes: 'true',
    billing_address_collection: 'auto',
    metadata: { order: summary },
    payment_intent_data: { description: 'A Very Medical Time order', metadata: { order: summary } },
  };

  // Stripe ignores "{CHECKOUT_SESSION_ID}" if it is percent-encoded, so put the braces back.
  const body = encode(params).replace(/%7BCHECKOUT_SESSION_ID%7D/g, '{CHECKOUT_SESSION_ID}');

  let res, data;
  try {
    res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    data = await res.json();
  } catch (e) {
    return json(502, { error: 'Could not reach the payment provider. Please try again.' });
  }
  if (!res.ok || !data.url) {
    console.error('Stripe error', res.status, data && data.error && data.error.message);
    return json(502, { error: 'Checkout could not be started. Please try again in a moment.' });
  }
  return json(200, { url: data.url });
};
