const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// SwiftWallet Configuration from Render Environment Variables
const SWIFTWALLET_API_KEY = process.env.SWIFTWALLET_API_KEY || '';
const SWIFTWALLET_URL = process.env.SWIFTWALLET_URL || 'https://swiftwallet.co.ke/v3/stk-initiate';

// 29 requests per minute = 1 request every ~2,069 ms
const REQUESTS_PER_MINUTE = 29;
const INTERVAL_MS = Math.ceil(60000 / REQUESTS_PER_MINUTE);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory queue & activity log
const queue = [];
const recentLogs = [];
let isProcessing = false;
let lastDispatchTime = 0;

function logToRender(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...meta
  };

  // Structured JSON output so Render Logs captures full error details clearly
  const line = `[${entry.timestamp}] [${level}] ${message} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`;
  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }

  recentLogs.unshift(entry);
  if (recentLogs.length > 100) recentLogs.pop();
}

function normalizePhone254(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^254[71]\d{8}$/.test(digits)) return digits;
  return null;
}

async function sendSingleStkPush(job) {
  if (!SWIFTWALLET_API_KEY) {
    logToRender('ERROR', 'Missing SWIFTWALLET_API_KEY environment variable on Render', {
      phone: job.phone_number,
      external_reference: job.external_reference
    });
    return;
  }

  const payload = {
    amount: job.amount,
    phone_number: job.phone_number,
    external_reference: job.external_reference,
    customer_name: job.customer_name
  };

  if (job.channel_id) {
    payload.channel_id = Number(job.channel_id);
  }

  logToRender('INFO', 'Dispatching STK Push', {
    phone: job.phone_number,
    amount: job.amount,
    external_reference: job.external_reference,
    remaining_in_queue: queue.length
  });

  try {
    const response = await fetch(SWIFTWALLET_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SWIFTWALLET_API_KEY}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { raw_response: rawText };
    }

    if (!response.ok || data.success === false) {
      logToRender('ERROR', 'SwiftWallet API Rejected Request', {
        http_status: response.status,
        phone: job.phone_number,
        external_reference: job.external_reference,
        api_error: data
      });
      return;
    }

    logToRender('SUCCESS', 'STK Push Initiated', {
      http_status: response.status,
      phone: job.phone_number,
      external_reference: job.external_reference,
      transaction_id: data.transaction_id || null,
      checkout_request_id: data.checkout_request_id || null,
      status: data.status || 'INITIATED'
    });
  } catch (err) {
    logToRender('ERROR', 'Network / Fetch Exception calling SwiftWallet', {
      phone: job.phone_number,
      external_reference: job.external_reference,
      error_name: err.name,
      error_message: err.message,
      cause: err.cause ? String(err.cause) : undefined
    });
  }
}

async function processQueue() {
  if (isProcessing) return;
  isProcessing = true;

  while (queue.length > 0) {
    const now = Date.now();
    const elapsed = now - lastDispatchTime;
    if (elapsed < INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS - elapsed));
    }

    const nextJob = queue.shift();
    if (!nextJob) continue;

    lastDispatchTime = Date.now();
    await sendSingleStkPush(nextJob);
  }

  isProcessing = false;
}

// Health check endpoint (prevents Render free tier sleep when pinged)
app.get('/health', (req, res) => {
  res.status(200).json({
    ok: true,
    rate_limit: `${REQUESTS_PER_MINUTE} req/min (${INTERVAL_MS}ms interval)`,
    queued: queue.length,
    api_key_configured: Boolean(SWIFTWALLET_API_KEY)
  });
});

// Enqueue one or multiple 254 numbers
app.post('/api/enqueue', (req, res) => {
  const { numbers, amount, customer_name, prefix, channel_id } = req.body;

  const parsedAmount = Number(amount);
  if (!Number.isInteger(parsedAmount) || parsedAmount < 1 || parsedAmount > 250000) {
    return res.status(400).json({
      success: false,
      error: 'Amount must be a whole KES integer between 1 and 250000.'
    });
  }

  if (!Array.isArray(numbers) || numbers.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Provide at least one phone number starting with 254.'
    });
  }

  const accepted = [];
  const rejected = [];
  const refPrefix = String(prefix || 'ORD').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 20) || 'ORD';
  const cleanName = String(customer_name || 'Customer').trim().slice(0, 150) || 'Customer';

  for (const item of numbers) {
    const validPhone = normalizePhone254(item);
    if (!validPhone) {
      rejected.push(item);
      logToRender('WARN', 'Rejected invalid phone format (must start with 2547 or 2541, 12 digits)', {
        input: item
      });
      continue;
    }

    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const job = {
      phone_number: validPhone,
      amount: parsedAmount,
      customer_name: cleanName,
      external_reference: `${refPrefix}-${uniqueSuffix}`,
      channel_id: channel_id || null
    };

    queue.push(job);
    accepted.push(job);
  }

  if (accepted.length > 0) {
    processQueue();
  }

  res.json({
    success: true,
    queued_count: accepted.length,
    rejected_count: rejected.length,
    rejected_numbers: rejected,
    total_queue_size: queue.length,
    estimated_minutes: Number(((queue.length * INTERVAL_MS) / 60000).toFixed(2))
  });
});

// Clear pending queue
app.post('/api/clear', (req, res) => {
  const cleared = queue.length;
  queue.length = 0;
  logToRender('WARN', 'Queue manually cleared by user', { cleared_items: cleared });
  res.json({ success: true, cleared });
});

// Live status & logs for UI polling
app.get('/api/status', (req, res) => {
  res.json({
    queued: queue.length,
    is_processing: isProcessing,
    interval_ms: INTERVAL_MS,
    rate_per_min: REQUESTS_PER_MINUTE,
    api_key_configured: Boolean(SWIFTWALLET_API_KEY),
    logs: recentLogs
  });
});

// Optional SwiftWallet Webhook Callback receiver (logs callback results to Render)
app.post('/api/callback', (req, res) => {
  const signature = req.headers['x-swiftwallet-signature'] || 'missing';
  logToRender('INFO', 'Received SwiftWallet Webhook Callback', {
    signature_present: signature !== 'missing',
    payload: req.body
  });
  res.status(200).json({ received: true });
});

app.listen(PORT, () => {
  logToRender('INFO', `SwiftWallet STK Bot running on port ${PORT}`, {
    rate_limit: `${REQUESTS_PER_MINUTE} req/min`,
    interval_ms: INTERVAL_MS,
    api_key_configured: Boolean(SWIFTWALLET_API_KEY)
  });
});
