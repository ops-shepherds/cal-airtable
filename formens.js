// formens.js: receives Formens webhooks and writes them into Airtable.
// Loaded from index.js with: require('./formens')(app);

const express = require('express');
const crypto = require('crypto');

// Settings come from Railway's environment variables.
const AIRTABLE_TOKEN = process.env.AIRTABLE_API_KEY;
const AIRTABLE_BASE_ID = process.env.AIRTABLE_BASE_ID;
const FORMENS_WEBHOOK_SECRET = process.env.FORMENS_WEBHOOK_SECRET;
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN;

const TABLES = {
  events: 'Formens Events',
  pieces: 'Formens Pieces',
  orders: 'Formens Orders',
  shopify: 'Orders',
};

// ---------- Airtable helpers ----------
async function airtable(method, table, query = '', body) {
  const url = `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(table)}${query}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Airtable ${method} ${table} ${res.status}: ${JSON.stringify(json)}`);
  return json;
}
const quote = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
async function findOne(table, formula) {
  const r = await airtable('GET', table, `?maxRecords=1&filterByFormula=${encodeURIComponent(formula)}`);
  return r.records[0] || null;
}
async function createRecord(table, fields) {
  const r = await airtable('POST', table, '', { records: [{ fields }], typecast: true });
  return r.records[0];
}
async function updateRecord(table, id, fields) {
  await airtable('PATCH', table, '', { records: [{ id, fields }], typecast: true });
}

// ---------- Order details ----------
// "jacket (GAR402), trousers (PD10 19.5)"; quantities above 1 show as "2× shirt (...)"
function formatProducts(products) {
  if (!Array.isArray(products) || !products.length) return '';
  return products
    .map((p) => {
      const qty = Number(p.quantity) > 1 ? `${p.quantity}× ` : '';
      const model = p.model ? ` (${p.model})` : '';
      return `${qty}${p.product || 'item'}${model}`;
    })
    .join(', ');
}

// The Shopify order whose number matches the order number entered in Formens ("1234" or "#1234")
async function findShopifyOrder(ref) {
  const num = String(ref).replace(/^#/, '').trim();
  if (!num) return null;
  return findOne(TABLES.shopify, `{Order Number} = "#${quote(num)}"`);
}

// Fills client name, products, order date and the Shopify link, only where they are still blank,
// so nothing typed by hand is overwritten and events arriving out of order don't matter.
async function fillOrderDetails(order, d) {
  const f = order.fields || {};
  const fields = {};

  const client = [d.client_firstname, d.client_lastname].filter(Boolean).join(' ').trim();
  if (client && !f['Client Name']) fields['Client Name'] = client;
  if (d.order_date && !f['Order Date']) fields['Order Date'] = d.order_date;
  const products = formatProducts(d.products);
  if (products && !f['Products']) fields['Products'] = products;

  // Order number: a Shopify number ("2549" or "#2549") is linked to its Shopify order.
  // Anything else ("Staff", "Free") marks the order Ignore Mapping, so no missing-Shopify alert.
  const ref = String(d.internal_order_no || f['Internal Order No'] || '').trim();
  if (d.internal_order_no && d.internal_order_no !== f['Internal Order No']) fields['Internal Order No'] = d.internal_order_no;
  if (ref) {
    const isShopifyNumber = /^#?\d+$/.test(ref);
    if (!isShopifyNumber !== !!f['Ignore Mapping']) fields['Ignore Mapping'] = !isShopifyNumber;
    // Tries again on every order-level event until the Shopify order is found
    if (isShopifyNumber && !(f['Shopify Order'] || []).length) {
      const shopifyOrder = await findShopifyOrder(ref);
      if (shopifyOrder) fields['Shopify Order'] = [shopifyOrder.id];
    }
  }

  if (Object.keys(fields).length) await updateRecord(TABLES.orders, order.id, fields);
}

// ---------- Applying one event ----------
async function findOrCreateOrder(w, data) {
  const existing = await findOne(TABLES.orders, `{W Number} = "${quote(w)}"`);
  if (existing) return existing;
  const fields = { 'W Number': w };
  if (data.shop) fields['Store'] = data.shop;
  return createRecord(TABLES.orders, fields);
}

async function applyEvent(e) {
  const d = e.data || {};
  if (e.type === 'webhook.test' || d.test || !d.order) return null; // log only

  const order = await findOrCreateOrder(d.order, d);
  const when = e.created_at;

  // Production step for one piece (jacket, trousers...)
  if (e.type === 'order.location_changed') {
    const key = `${d.order}-${d.product_element}`;
    const piece = await findOne(TABLES.pieces, `{Piece Key} = "${quote(key)}"`);
    const fields = {
      'Location': d.location || '',
      'Previous Location': d.previous_location || '',
      'Last Event Time': when,
    };
    if (!piece) {
      await createRecord(TABLES.pieces, { ...fields, 'Formens Order': [order.id], 'Piece': d.product_element });
    } else {
      const last = piece.fields['Last Event Time'];
      if (!last || new Date(when) > new Date(last)) await updateRecord(TABLES.pieces, piece.id, fields);
    }
    // Shopify orders arrive in Airtable up to an hour late: keep trying to link on piece moves too
    if (!(order.fields['Shopify Order'] || []).length && !order.fields['Ignore Mapping']) await fillOrderDetails(order, d);
    return order.id;
  }

  // Order details and Shopify link: applied whatever the event time, blanks only
  await fillOrderDetails(order, d);

  // Order-level events: created, status changed, shipped.
  // Formens Orders' Last Event Time tracks only these, so a late event can't undo a newer one.
  const lastOrderEvent = order.fields['Last Event Time'];
  if (lastOrderEvent && new Date(when) <= new Date(lastOrderEvent)) return order.id;

  const fields = { 'Last Event Time': when };
  if (d.status) fields['Formens Status'] = d.status;

  if (e.type === 'order.shipped') {
    const parcels = d.tracking || [];
    fields['Shipped At'] = d.shipped_at;
    fields['Shipped'] = 'true'; // keeps the older formulas working during the switchover
    if (parcels.length) {
      fields['Courier'] = parcels[0].courier;
      fields['Tracking Number'] = parcels.map((p) => p.awb).filter(Boolean).join(', ');
      const withLink = parcels.find((p) => p.url);
      if (withLink) fields['Tracking Link'] = withLink.url;
    }
  } else if (e.type !== 'order.created' && e.type !== 'order.status_changed') {
    return order.id; // a new event type Formens may add later: logged, not applied
  }

  await updateRecord(TABLES.orders, order.id, fields);
  return order.id;
}

async function handleEvent(e) {
  // Skip events already received (Formens can send the same one twice)
  if (await findOne(TABLES.events, `{Event ID} = "${quote(e.id)}"`)) {
    console.log('[formens] duplicate, skipped', e.id);
    return;
  }
  const d = e.data || {};
  const logFields = {
    'Event ID': e.id,
    'Type': e.type,
    'W Number': d.order || '',
    'Location': d.location || '',
    'Previous Location': d.previous_location || '',
    'Status': d.status || '',
    'Event Time': e.created_at,
    'Raw JSON': JSON.stringify(e),
  };
  if (d.product_element) logFields['Piece'] = d.product_element;
  const log = await createRecord(TABLES.events, logFields);

  try {
    const orderId = await applyEvent(e);
    const done = { 'Processed': true };
    if (orderId) done['Formens Order'] = [orderId];
    await updateRecord(TABLES.events, log.id, done);
    console.log('[formens] processed', e.type, d.order || '');
  } catch (err) {
    console.error('[formens] failed', e.id, err.message);
    await updateRecord(TABLES.events, log.id, { 'Error': String(err.message).slice(0, 5000) });
  }
}

// ---------- The web address Formens calls ----------
module.exports = function mountFormens(app) {
  app.post('/formens/webhook', express.raw({ type: '*/*' }), (req, res) => {
    // 1. Our own token in the URL
    if (WEBHOOK_TOKEN && req.query.token !== WEBHOOK_TOKEN) return res.sendStatus(401);

    // 2. Formens signature, checked on the raw body
    const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.get('X-Formens-Signature') || '');
    if (!m || !Buffer.isBuffer(req.body)) return res.sendStatus(401);
    const [, t, v1] = m;
    const expected = crypto.createHmac('sha256', FORMENS_WEBHOOK_SECRET).update(`${t}.`).update(req.body).digest('hex');
    const fresh = Math.abs(Date.now() / 1000 - Number(t)) < 300;
    if (!fresh || !crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'))) {
      return res.sendStatus(401);
    }

    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }

    // 3. Answer Formens straight away, then do the Airtable work
    res.sendStatus(200);
    handleEvent(event).catch((err) => console.error('[formens] error', event.id, err.message));
  });
};
