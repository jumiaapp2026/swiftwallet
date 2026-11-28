const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// SwiftWallet Configuration from Render Environment Variables
const SWIFTWALLET_API_KEY = process.env.SWIFTWALLET_API_KEY || '';
const SWIFTWALLET_WALLET_URL = process.env.SWIFTWALLET_WALLET_URL || 'https://swiftwallet.co.ke/v3/wallet';
const SWIFTWALLET_ACCOUNT_URL = process.env.SWIFTWALLET_ACCOUNT_URL || 'https://swiftwallet.co.ke/v3/account';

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

async function sendSingleWalletTopup(job) {
  if (!SWIFTWALLET_API_KEY) {
    logToRender('ERROR', 'Missing SWIFTWALLET_API_KEY environment variable on Render', {
      phone: job.phone_number,
      amount: job.amount,
      wallet_type: job.wallet_type
    });
    return;
  }

  const payload = {
    action: job.wallet_type === 'payments' ? 'deposit' : 'topup',
    wallet_type: job.wallet_type,
    amount: job.amount,
    phone_number: job.phone_number
  };

  logToRender('INFO', 'Dispatching Payments Wallet Top-Up', {
    phone: job.phone_number,
    amount: job.amount,
    wallet_type: payload.wallet_type,
    action: payload.action,
    remaining_in_queue: queue.length
  });

  try {
    const response = await fetch(SWIFTWALLET_WALLET_URL, {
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
      logToRender('ERROR', 'SwiftWallet Wallet Top-Up Rejected', {
        http_status: response.status,
        phone: job.phone_number,
        amount: job.amount,
        wallet_type: payload.wallet_type,
        api_error: data
      });
      return;
    }

    logToRender('SUCCESS', 'Wallet Top-Up Prompt Initiated', {
      http_status: response.status,
      phone: job.phone_number,
      amount: job.amount,
      wallet_type: payload.wallet_type,
      response: data
    });
  } catch (err) {
    logToRender('ERROR', 'Network / Fetch Exception calling /v3/wallet', {
      phone: job.phone_number,
      amount: job.amount,
      wallet_type: payload.wallet_type,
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
    await sendSingleWalletTopup(nextJob);
  }

  isProcessing = false;
}

// Health check endpoint (prevents Render free tier sleep when pinged)
app.get('/health', (req, res) => {
  res.status(200).json({
    ok: true,
    mode: 'payments_wallet_topup',
    rate_limit: `${REQUESTS_PER_MINUTE} req/min (${INTERVAL_MS}ms interval)`,
    queued: queue.length,
    api_key_configured: Boolean(SWIFTWALLET_API_KEY)
  });
});

// Enqueue one or multiple 254 numbers for wallet top-up
app.post('/api/enqueue', (req, res) => {
  const { numbers, amount, wallet_type } = req.body;
  const targetWallet = wallet_type === 'service' ? 'service' : 'payments';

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

  for (const item of numbers) {
    const validPhone = normalizePhone254(item);
    if (!validPhone) {
      rejected.push(item);
      logToRender('WARN', 'Rejected invalid phone format (must be 12 digits starting with 2547 or 2541)', {
        input: item
      });
      continue;
    }

    const job = {
      phone_number: validPhone,
      amount: parsedAmount,
      wallet_type: targetWallet
    };

    queue.push(job);
    accepted.push(job);
  }

  if (accepted.length > 0) {
    processQueue();
  }

  res.json({
    success: true,
    wallet_type: targetWallet,
    queued_count: accepted.length,
    rejected_count: rejected.length,
    rejected_numbers: rejected,
    total_queue_size: queue.length,
    estimated_minutes: Number(((queue.length * INTERVAL_MS) / 60000).toFixed(2))
  });
});

// Fetch current wallet balances via GET /v3/account
app.get('/api/account', async (req, res) => {
  if (!SWIFTWALLET_API_KEY) {
    logToRender('ERROR', 'Missing SWIFTWALLET_API_KEY when checking /v3/account');
    return res.status(500).json({ success: false, error: 'Missing SWIFTWALLET_API_KEY' });
  }

  try {
    const response = await fetch(SWIFTWALLET_ACCOUNT_URL, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${SWIFTWALLET_API_KEY}`,
        'Accept': 'application/json'
      }
    });

    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { raw_response: rawText };
    }

    if (!response.ok || data.success === false) {
      logToRender('ERROR', 'SwiftWallet /v3/account Check Failed', {
        http_status: response.status,
        api_error: data
      });
      return res.status(response.status || 502).json({ success: false, error: data });
    }

    res.json({
      success: true,
      service_wallet_balance: data.service_wallet_balance ?? 0,
      payments_wallet_balance: data.payments_wallet_balance ?? 0,
      raw: data
    });
  } catch (err) {
    logToRender('ERROR', 'Network Exception calling /v3/account', {
      error_message: err.message
    });
    res.status(502).json({ success: false, error: err.message });
  }
});

// Clear pending queue
app.post('/api/clear', (req, res) => {
  const cleared = queue.length;
  queue.length = 0;
  logToRender('WARN', 'Top-up queue manually cleared by user', { cleared_items: cleared });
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

app.listen(PORT, () => {
  logToRender('INFO', `SwiftWallet Payments Wallet Bot running on port ${PORT}`, {
    rate_limit: `${REQUESTS_PER_MINUTE} req/min`,
    interval_ms: INTERVAL_MS,
    api_key_configured: Boolean(SWIFTWALLET_API_KEY)
  });
});
