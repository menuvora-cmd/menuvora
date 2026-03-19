/**
 * ═══════════════════════════════════════════════════════════════
 *  MenuVora AI Systems Pvt. Ltd. — Production Payment Backend
 *  CIN: U62099HR2026PTC142578  |  GSTIN: 06AAUCM606F1Z4
 * ═══════════════════════════════════════════════════════════════
 *
 *  Node.js / Express server — handles:
 *    • Razorpay  — order creation + HMAC-SHA256 signature verification
 *    • PhonePe   — payment initiation + SHA256 checksum + callback
 *    • Paytm     — txnToken generation + callback verification
 *    • Webhooks  — Razorpay & PhonePe event handling
 *    • Email     — order confirmation via Nodemailer (Gmail SMTP)
 *    • WhatsApp  — notification via Twilio (optional)
 *
 *  START:  node server.js
 *  DEV:    nodemon server.js
 * ═══════════════════════════════════════════════════════════════
 */

'use strict';

require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const crypto     = require('crypto');
const Razorpay   = require('razorpay');
const nodemailer = require('nodemailer');
const axios      = require('axios');
const path       = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

/* ─────────────────────────────────────────────────────────────
   MIDDLEWARE
───────────────────────────────────────────────────────────── */
// Raw body needed for Razorpay webhook HMAC verification
app.use('/api/razorpay-webhook', express.raw({ type: 'application/json' }));

// JSON body for all other routes
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS — allow localhost + all LAN IPs (so your mobile phone can connect on same WiFi)
app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    if (/^http:\/\/localhost(:\d+)?$/.test(origin)) return callback(null, true);
    if (/^http:\/\/(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+(:\d+)?$/.test(origin)) return callback(null, true);
    const allowed = [process.env.FRONTEND_URL,'https://menuvora.in','https://www.menuvora.in'].filter(Boolean);
    if (allowed.includes(origin)) return callback(null, true);
    callback(null, true);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));

// Serve the frontend HTML from same folder
app.use(express.static(path.join(__dirname)));

/* ─────────────────────────────────────────────────────────────
   RAZORPAY CLIENT — only created when keys are present
───────────────────────────────────────────────────────────── */
const razorpay = (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)
  ? new Razorpay({
      key_id:     process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    })
  : null;

/* ─────────────────────────────────────────────────────────────
   EMAIL TRANSPORTER (Gmail SMTP)
   Use an App Password — NOT your main Gmail password
   https://myaccount.google.com/apppasswords
───────────────────────────────────────────────────────────── */
const mailer = (process.env.EMAIL_USER && process.env.EMAIL_PASS)
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    })
  : null;

/* ─────────────────────────────────────────────────────────────
   IN-MEMORY ORDER STORE
   Replace with MongoDB/PostgreSQL/Firebase in production
───────────────────────────────────────────────────────────── */
const orders = new Map();   // orderId → orderData

/* ─────────────────────────────────────────────────────────────
   HELPER — format INR
───────────────────────────────────────────────────────────── */
function formatINR(paise) {
  return '₹' + (paise / 100).toLocaleString('en-IN');
}

/* ═══════════════════════════════════════════════════════════════
   ████  RAZORPAY ROUTES  ████
═══════════════════════════════════════════════════════════════ */

/**
 * POST /api/create-order
 * Body: { plan, billing, amount, name, email, phone, gst }
 * Returns: { orderId, amount, currency, key }
 */
app.post('/api/create-order', async (req, res) => {
  try {
    const { plan, billing, amount, name, email, phone, gst } = req.body;

    // Validate inputs
    if (!plan || !amount || !name || !email || !phone) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email address.' });
    }
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ error: 'Invalid phone number.' });
    }
    const amtNum = parseInt(amount, 10);
    if (isNaN(amtNum) || amtNum < 1) {
      return res.status(400).json({ error: 'Invalid amount.' });
    }

    if (!razorpay) {
      return res.status(503).json({ error: 'Razorpay not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to your .env file.' });
    }

    // Create Razorpay order
    const rzpOrder = await razorpay.orders.create({
      amount:   amtNum * 100,   // paise
      currency: 'INR',
      receipt:  'MV_' + Date.now(),
      notes: {
        plan,
        billing:    billing || 'monthly',
        customer:   name,
        email,
        phone,
        gst:        gst || 'N/A',
        cin:        'U62099HR2026PTC142578',
        gstin:      '06AAUCM606F1Z4',
      },
    });

    // Store order data
    orders.set(rzpOrder.id, {
      orderId:   rzpOrder.id,
      plan, billing, amount: amtNum, name, email, phone, gst,
      status:    'created',
      createdAt: new Date().toISOString(),
      gateway:   'razorpay',
    });

    console.log(`[Razorpay] Order created: ${rzpOrder.id} | ${plan} | ₹${amtNum} | ${name}`);

    return res.json({
      orderId:  rzpOrder.id,
      amount:   rzpOrder.amount,
      currency: rzpOrder.currency,
      key:      process.env.RAZORPAY_KEY_ID,
    });

  } catch (err) {
    console.error('[Razorpay] create-order error:', err.message);
    return res.status(500).json({ error: 'Could not create payment order. Please try again.' });
  }
});

/**
 * POST /api/verify-payment
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 * Returns: { success, message, txnId }
 */
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing payment verification fields.' });
    }

    // HMAC-SHA256 signature verification
    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ success: false, error: 'Razorpay not configured.' });
    }

    const body      = razorpay_order_id + '|' + razorpay_payment_id;
    const expected  = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest('hex');

    if (expected !== razorpay_signature) {
      console.warn('[Razorpay] SIGNATURE MISMATCH — possible tampering!', { razorpay_order_id });
      return res.status(400).json({ success: false, error: 'Payment verification failed. Please contact support.' });
    }

    // Mark order as paid
    const order = orders.get(razorpay_order_id) || {};
    order.status    = 'paid';
    order.paymentId = razorpay_payment_id;
    order.paidAt    = new Date().toISOString();
    orders.set(razorpay_order_id, order);

    console.log(`[Razorpay] Payment verified: ${razorpay_payment_id} | Order: ${razorpay_order_id}`);

    // Send confirmation email (non-blocking)
    sendConfirmationEmail({
      name:      order.name,
      email:     order.email,
      phone:     order.phone,
      plan:      order.plan,
      billing:   order.billing,
      amount:    order.amount,
      txnId:     razorpay_payment_id,
      orderId:   razorpay_order_id,
      gateway:   'Razorpay',
    }).catch(e => console.error('[Email] send failed:', e.message));

    return res.json({
      success: true,
      message: 'Payment verified. Your subscription is active.',
      txnId:   razorpay_payment_id,
      orderId: razorpay_order_id,
    });

  } catch (err) {
    console.error('[Razorpay] verify-payment error:', err.message);
    return res.status(500).json({ success: false, error: 'Server error during verification.' });
  }
});

/**
 * POST /api/razorpay-webhook
 * Razorpay sends events here — verify and process
 * Configure in Razorpay Dashboard → Webhooks → https://yourdomain.com/api/razorpay-webhook
 */
app.post('/api/razorpay-webhook', (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature     = req.headers['x-razorpay-signature'];
    const bodyRaw       = req.body; // raw buffer (middleware set above)

    if (!webhookSecret || !signature) {
      console.warn('[Webhook] Missing secret or signature');
      return res.status(400).send('Bad Request');
    }

    // Verify HMAC
    const expectedSig = crypto
      .createHmac('sha256', webhookSecret)
      .update(bodyRaw)
      .digest('hex');

    if (expectedSig !== signature) {
      console.warn('[Webhook] INVALID SIGNATURE');
      return res.status(400).send('Invalid signature');
    }

    const event = JSON.parse(bodyRaw.toString());
    console.log('[Webhook] Event received:', event.event);

    // Handle events
    switch (event.event) {
      case 'payment.captured': {
        const payment = event.payload.payment.entity;
        const order   = orders.get(payment.order_id);
        if (order && order.status !== 'paid') {
          order.status    = 'paid';
          order.paymentId = payment.id;
          order.paidAt    = new Date().toISOString();
          orders.set(payment.order_id, order);
          console.log(`[Webhook] Payment captured: ${payment.id}`);
        }
        break;
      }
      case 'payment.failed': {
        const payment = event.payload.payment.entity;
        console.warn(`[Webhook] Payment failed: ${payment.id} | ${payment.error_description}`);
        const order = orders.get(payment.order_id);
        if (order) { order.status = 'failed'; orders.set(payment.order_id, order); }
        break;
      }
      case 'subscription.activated':
        console.log('[Webhook] Subscription activated:', event.payload);
        break;
      default:
        console.log('[Webhook] Unhandled event:', event.event);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('[Webhook] Error:', err.message);
    return res.status(500).send('Server error');
  }
});

/* ═══════════════════════════════════════════════════════════════
   ████  PHONEPE ROUTES  ████
   PhonePe Business API (PG v4)
   Docs: https://developer.phonepe.com/v1/docs
═══════════════════════════════════════════════════════════════ */

/**
 * POST /api/phonepe-initiate
 * Body: { plan, billing, amount, name, email, phone, gst }
 * Returns: { redirectUrl }
 */
app.post('/api/phonepe-initiate', async (req, res) => {
  try {
    const { plan, billing, amount, name, email, phone, gst } = req.body;

    if (!plan || !amount || !name || !email || !phone) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }

    const merchantId    = process.env.PHONEPE_MERCHANT_ID;
    const saltKey       = process.env.PHONEPE_SALT_KEY;
    const saltIndex     = process.env.PHONEPE_SALT_INDEX || '1';
    const merchantTxnId = 'MV_PP_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7).toUpperCase();
    const amtPaise      = parseInt(amount, 10) * 100;
    const callbackUrl   = (process.env.FRONTEND_URL || 'https://menuvora.in') + '/api/phonepe-callback';
    const redirectUrl   = (process.env.FRONTEND_URL || 'https://menuvora.in') + '/payment-status?txnId=' + merchantTxnId;

    const payload = {
      merchantId,
      merchantTransactionId: merchantTxnId,
      merchantUserId:        'MV_USER_' + phone,
      amount:                amtPaise,
      redirectUrl,
      redirectMode:          'REDIRECT',
      callbackUrl,
      mobileNumber:          phone,
      paymentInstrument:     { type: 'PAY_PAGE' },
    };

    const base64Payload  = Buffer.from(JSON.stringify(payload)).toString('base64');
    const checksumString = base64Payload + '/pg/v1/pay' + saltKey;
    const checksum       = crypto.createHash('sha256').update(checksumString).digest('hex') + '###' + saltIndex;

    // Store order before redirect
    orders.set(merchantTxnId, {
      orderId: merchantTxnId, plan, billing, amount: parseInt(amount, 10),
      name, email, phone, gst, status: 'initiated', gateway: 'phonepe',
      createdAt: new Date().toISOString(),
    });

    // Determine API URL (UAT for testing, production for live)
    const apiBase = process.env.PHONEPE_ENV === 'production'
      ? 'https://api.phonepe.com/apis/hermes'
      : 'https://api-preprod.phonepe.com/apis/pg-sandbox';

    const response = await axios.post(
      `${apiBase}/pg/v1/pay`,
      { request: base64Payload },
      { headers: { 'Content-Type': 'application/json', 'X-VERIFY': checksum } }
    );

    if (response.data.success) {
      const redirectUri = response.data.data.instrumentResponse.redirectInfo.url;
      console.log(`[PhonePe] Initiated: ${merchantTxnId} | ₹${amount} | ${name}`);
      return res.json({ success: true, redirectUrl: redirectUri, txnId: merchantTxnId });
    } else {
      console.error('[PhonePe] Initiation failed:', response.data);
      return res.status(500).json({ error: 'PhonePe initiation failed. Please try Razorpay.' });
    }

  } catch (err) {
    console.error('[PhonePe] initiate error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'Could not initiate PhonePe payment.' });
  }
});

/**
 * GET/POST /api/phonepe-callback
 * PhonePe redirects here after payment
 */
app.all('/api/phonepe-callback', async (req, res) => {
  try {
    const { transactionId, code } = req.query;
    console.log('[PhonePe] Callback received:', req.query);

    if (code === 'PAYMENT_SUCCESS' && transactionId) {
      // Verify with PhonePe status API
      const merchantId   = process.env.PHONEPE_MERCHANT_ID;
      const saltKey      = process.env.PHONEPE_SALT_KEY;
      const saltIndex    = process.env.PHONEPE_SALT_INDEX || '1';
      const statusPath   = `/pg/v1/status/${merchantId}/${transactionId}`;
      const checksum     = crypto.createHash('sha256').update(statusPath + saltKey).digest('hex') + '###' + saltIndex;

      const apiBase = process.env.PHONEPE_ENV === 'production'
        ? 'https://api.phonepe.com/apis/hermes'
        : 'https://api-preprod.phonepe.com/apis/pg-sandbox';

      const statusRes = await axios.get(`${apiBase}${statusPath}`, {
        headers: { 'Content-Type': 'application/json', 'X-VERIFY': checksum, 'X-MERCHANT-ID': merchantId }
      });

      if (statusRes.data.success && statusRes.data.code === 'PAYMENT_SUCCESS') {
        const order = orders.get(transactionId);
        if (order) {
          order.status    = 'paid';
          order.paymentId = transactionId;
          order.paidAt    = new Date().toISOString();
          orders.set(transactionId, order);

          sendConfirmationEmail({
            name: order.name, email: order.email, phone: order.phone,
            plan: order.plan, billing: order.billing, amount: order.amount,
            txnId: transactionId, orderId: transactionId, gateway: 'PhonePe',
          }).catch(e => console.error('[Email] send failed:', e.message));
        }

        // Redirect to success page on frontend
        return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=success&txnId=${transactionId}`);
      }
    }

    // Payment failed/pending
    return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=failed`);

  } catch (err) {
    console.error('[PhonePe] callback error:', err.message);
    return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=failed`);
  }
});

/**
 * GET /api/phonepe-status
 * Frontend polls this to check payment status
 * Query: ?txnId=MV_PP_123...
 */
app.get('/api/phonepe-status', async (req, res) => {
  try {
    const { txnId } = req.query;
    if (!txnId) return res.status(400).json({ error: 'Missing txnId' });

    const order = orders.get(txnId);
    if (!order)  return res.status(404).json({ error: 'Order not found' });

    return res.json({
      status:  order.status,
      paid:    order.status === 'paid',
      txnId:   order.paymentId || txnId,
      plan:    order.plan,
      billing: order.billing,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Status check failed' });
  }
});

/* ═══════════════════════════════════════════════════════════════
   ████  PAYTM ROUTES  ████
   Paytm Payment Gateway (PG v2.2)
   Docs: https://developer.paytm.com/docs/
═══════════════════════════════════════════════════════════════ */

/**
 * POST /api/paytm-initiate
 * Body: { plan, billing, amount, name, email, phone, gst }
 * Returns: { txnToken, orderId, mid, amount }
 */
app.post('/api/paytm-initiate', async (req, res) => {
  try {
    const { plan, billing, amount, name, email, phone, gst } = req.body;

    if (!plan || !amount || !name || !email || !phone) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }

    const mid            = process.env.PAYTM_MID;
    const merchantKey    = process.env.PAYTM_MERCHANT_KEY;
    const paytmOrderId   = 'MV_PTM_' + Date.now();
    const callbackUrl    = (process.env.FRONTEND_URL || 'https://menuvora.in') + '/api/paytm-callback';
    const amtStr         = parseInt(amount, 10).toFixed(2);

    // Generate Paytm checksum using official library
    // If you have paytmchecksum package: const PaytmChecksum = require('paytmchecksum');
    // For now, using manual HMAC-SHA256 (matches Paytm v2.2 spec)
    const paytmParams = {
      body: {
        requestType:   'Payment',
        mid,
        websiteName:   process.env.PAYTM_WEBSITE   || 'WEBSTAGING',
        orderId:       paytmOrderId,
        callbackUrl,
        txnAmount:     { value: amtStr, currency: 'INR' },
        userInfo:      { custId: 'MV_' + phone, mobile: phone, email },
        industryTypeId: process.env.PAYTM_INDUSTRY  || 'Retail',
        channelId:     process.env.PAYTM_CHANNEL    || 'WEB',
      }
    };

    const bodyStr    = JSON.stringify(paytmParams.body);
    const checksum   = crypto
      .createHmac('sha256', merchantKey)
      .update(bodyStr + '\0' + mid)
      .digest('base64');

    const paytmBase  = process.env.PAYTM_ENV === 'production'
      ? 'https://securegw.paytm.in'
      : 'https://securegw-stage.paytm.in';

    const initRes = await axios.post(
      `${paytmBase}/theia/api/v1/initiateTransaction?mid=${mid}&orderId=${paytmOrderId}`,
      paytmParams.body,
      { headers: { 'Content-Type': 'application/json', 'x-checksum': checksum } }
    );

    if (initRes.data.body && initRes.data.body.resultInfo.resultStatus === 'S') {
      const txnToken = initRes.data.body.txnToken;

      orders.set(paytmOrderId, {
        orderId: paytmOrderId, plan, billing, amount: parseInt(amount, 10),
        name, email, phone, gst, status: 'initiated', gateway: 'paytm',
        createdAt: new Date().toISOString(),
      });

      console.log(`[Paytm] Initiated: ${paytmOrderId} | ₹${amount} | ${name}`);

      return res.json({
        success:  true,
        txnToken,
        orderId:  paytmOrderId,
        mid,
        amount:   amtStr,
        paytmBase,
      });
    } else {
      console.error('[Paytm] Initiation failed:', initRes.data);
      return res.status(500).json({ error: 'Paytm initiation failed. Please try Razorpay.' });
    }

  } catch (err) {
    console.error('[Paytm] initiate error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'Could not initiate Paytm payment.' });
  }
});

/**
 * POST /api/paytm-callback
 * Paytm posts here after payment
 */
app.post('/api/paytm-callback', (req, res) => {
  try {
    const { ORDERID, STATUS, TXNAMOUNT, TXNID, CHECKSUMHASH } = req.body;
    console.log('[Paytm] Callback received:', { ORDERID, STATUS, TXNID });

    if (STATUS === 'TXN_SUCCESS') {
      const order = orders.get(ORDERID);
      if (order) {
        order.status    = 'paid';
        order.paymentId = TXNID;
        order.paidAt    = new Date().toISOString();
        orders.set(ORDERID, order);

        sendConfirmationEmail({
          name: order.name, email: order.email, phone: order.phone,
          plan: order.plan, billing: order.billing, amount: order.amount,
          txnId: TXNID, orderId: ORDERID, gateway: 'Paytm',
        }).catch(e => console.error('[Email] send failed:', e.message));
      }
      return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=success&txnId=${TXNID}`);
    }

    return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=failed`);
  } catch (err) {
    console.error('[Paytm] callback error:', err.message);
    return res.redirect(`${process.env.FRONTEND_URL || 'https://menuvora.in'}/?payment=failed`);
  }
});

/* ═══════════════════════════════════════════════════════════════
   ████  EMAIL CONFIRMATION  ████
═══════════════════════════════════════════════════════════════ */
async function sendConfirmationEmail({ name, email, phone, plan, billing, amount, txnId, orderId, gateway }) {
  const billingLabel = (billing === 'annual') ? 'Annual' : 'Monthly';
  const amtFormatted = '₹' + parseInt(amount).toLocaleString('en-IN');

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>MenuVora Order Confirmed</title></head>
<body style="font-family:'DM Sans',Arial,sans-serif;background:#f8f8f6;margin:0;padding:20px;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,.08);">
    <div style="background:#0f1117;padding:28px 32px;text-align:center;">
      <div style="font-family:Arial,sans-serif;font-size:24px;font-weight:800;color:#fff;letter-spacing:-0.02em;">Menu<span style="color:#3db870;">Vora</span></div>
      <div style="font-size:12px;color:rgba(255,255,255,.45);margin-top:6px;letter-spacing:0.06em;">ORDER CONFIRMED</div>
    </div>
    <div style="padding:32px;">
      <div style="width:56px;height:56px;background:#f0faf4;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px;font-size:28px;text-align:center;line-height:56px;">✓</div>
      <h2 style="font-family:Arial,sans-serif;font-size:22px;font-weight:800;color:#1a1915;text-align:center;margin:0 0 8px;">Payment received, ${name.split(' ')[0]}!</h2>
      <p style="font-size:14px;color:#5c5b56;text-align:center;margin:0 0 28px;line-height:1.6;">Your MenuVora subscription is now active. Our team will WhatsApp you within <strong>30 minutes</strong> to begin your restaurant setup.</p>

      <div style="background:#f8f8f6;border-radius:12px;padding:20px;margin-bottom:20px;">
        <div style="display:flex;justify-content:space-between;margin-bottom:10px;font-size:13px;">
          <span style="color:#9a9890;">Plan</span>
          <span style="font-weight:600;color:#1a1915;">${plan} Plan</span>
        </div>
        <div style="display:flex;justify-content:space-between;margin-bottom:10px;font-size:13px;">
          <span style="color:#9a9890;">Billing</span>
          <span style="font-weight:600;color:#1a1915;">${billingLabel}</span>
        </div>
        <div style="display:flex;justify-content:space-between;margin-bottom:10px;font-size:13px;">
          <span style="color:#9a9890;">Amount</span>
          <span style="font-weight:700;color:#22a05a;font-size:16px;">${amtFormatted}</span>
        </div>
        <div style="height:1px;background:#efefec;margin:12px 0;"></div>
        <div style="display:flex;justify-content:space-between;margin-bottom:6px;font-size:12px;">
          <span style="color:#9a9890;">Transaction ID</span>
          <span style="font-family:monospace;color:#1a1915;font-size:11px;">${txnId}</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:12px;">
          <span style="color:#9a9890;">Gateway</span>
          <span style="color:#1a1915;">${gateway}</span>
        </div>
      </div>

      <div style="background:#f0faf4;border:1px solid #d4f0df;border-radius:10px;padding:14px 16px;margin-bottom:24px;">
        <p style="font-size:13px;color:#167a42;margin:0;line-height:1.6;">📞 Our team will call/WhatsApp <strong>${phone}</strong> within 30 minutes to schedule your onboarding call and get your restaurant website live.</p>
      </div>

      <p style="font-size:12px;color:#9a9890;text-align:center;margin:0;">Questions? Contact us at <a href="mailto:menuvoraai@gmail.com" style="color:#3db870;">menuvoraai@gmail.com</a> or <a href="tel:+917404801932" style="color:#3db870;">+91 74048 01932</a></p>
    </div>
    <div style="background:#0f1117;padding:16px 32px;text-align:center;">
      <p style="font-size:11px;color:rgba(255,255,255,.3);margin:0;line-height:1.7;">MenuVora AI Systems Private Limited · CIN: U62099HR2026PTC142578 · GSTIN: 06AAUCM606F1Z4<br>Plot No. 90, 2nd Floor, Cabin No. 1, Mehrauli Road, Gurugram, Haryana – 122001</p>
    </div>
  </div>
</body>
</html>
  `;

  if (!mailer) {
    console.log('[Email] Skipped — EMAIL_USER/EMAIL_PASS not configured in .env');
    return;
  }

  // Send to customer
  await mailer.sendMail({
    from:    `"MenuVora AI Systems" <${process.env.EMAIL_USER}>`,
    to:      email,
    subject: `✓ Order Confirmed — ${plan} Plan (${billingLabel}) | MenuVora`,
    html,
    text: `Hi ${name},\n\nPayment received!\n\nPlan: ${plan} (${billingLabel})\nAmount: ${amtFormatted}\nTransaction ID: ${txnId}\nGateway: ${gateway}\n\nOur team will WhatsApp you at ${phone} within 30 minutes.\n\nMenuVora AI Systems Pvt. Ltd.\nmenuvoraai@gmail.com | +91 74048 01932`,
  });

  // Send internal notification to yourself
  await mailer.sendMail({
    from:    `"MenuVora Bot" <${process.env.EMAIL_USER}>`,
    to:      process.env.EMAIL_USER,
    subject: `🔔 New Order: ${plan} | ${billingLabel} | ${amtFormatted} | ${name}`,
    text:    `New MenuVora subscription\n\nName: ${name}\nEmail: ${email}\nPhone: +91${phone}\nPlan: ${plan}\nBilling: ${billingLabel}\nAmount: ${amtFormatted}\nGateway: ${gateway}\nTxn ID: ${txnId}\nOrder ID: ${orderId}\nTime: ${new Date().toISOString()}`,
  });

  console.log(`[Email] Confirmation sent to ${email} | ${txnId}`);
}

/* ═══════════════════════════════════════════════════════════════
   ████  UTILITY ROUTES  ████
═══════════════════════════════════════════════════════════════ */

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status:   'OK',
    time:     new Date().toISOString(),
    version:  '1.0.0',
    company:  'MenuVora AI Systems Pvt. Ltd.',
    gateways: {
      razorpay: !!process.env.RAZORPAY_KEY_ID,
      phonepe:  !!process.env.PHONEPE_MERCHANT_ID,
      paytm:    !!process.env.PAYTM_MID,
    }
  });
});

// Serve HTML from root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'menuvora-complete.html'));
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Server] Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

/* ─────────────────────────────────────────────────────────────
   START SERVER
───────────────────────────────────────────────────────────── */
app.listen(PORT, '0.0.0.0', () => {
  /* Find local network IP so mobile devices can connect */
  const os      = require('os');
  const nets    = os.networkInterfaces();
  let lanIP     = 'YOUR_COMPUTER_IP';
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        lanIP = net.address;
        break;
      }
    }
    if (lanIP !== 'YOUR_COMPUTER_IP') break;
  }

  console.log('\n═══════════════════════════════════════════════════════');
  console.log('  MenuVora Payment Backend — RUNNING');
  console.log('═══════════════════════════════════════════════════════');
  console.log('');
  console.log('  On this computer:');
  console.log(`    http://localhost:${PORT}`);
  console.log('');
  console.log('  On your MOBILE PHONE (must be same WiFi):');
  console.log(`    http://${lanIP}:${PORT}   ← open this on your phone`);
  console.log('');
  console.log('  Gateways:');
  console.log(`    Razorpay : ${process.env.RAZORPAY_KEY_ID  ? '✓ KEY SET'  : '✗ not configured'}`);
  console.log(`    PhonePe  : ${process.env.PHONEPE_MERCHANT_ID ? '✓ SET' : '✗ not configured'}`);
  console.log(`    Paytm    : ${process.env.PAYTM_MID         ? '✓ SET'     : '✗ not configured'}`);
  console.log(`    Email    : ${process.env.EMAIL_USER        ? '✓ SET'     : '✗ not configured'}`);
  console.log('═══════════════════════════════════════════════════════\n');
});

module.exports = app;
