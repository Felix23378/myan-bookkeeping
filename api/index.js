// Express.js Serverless Backend — TLS-terminating proxy
// =====================================================
// All external API calls from the frontend go through here.
// The browser NEVER calls third-party APIs directly.
//
// Vercel: every request to /api/* is routed to this handler.
// Local:  runs on port 3001 and Vite proxies /api/* here.

import express from 'express';
import cors from 'cors';
import 'dotenv/config';

const app = express();

// ── Middleware ────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10mb' })); // audio blobs can be large

// ── Health check ─────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── Gemini fallback model list ────────────────────────
const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_MODEL_FALLBACKS = [
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
];

function isOverloadError(status, data) {
  if (status === 503 || status === 429) return true;
  const msg = String(data?.error?.message || data?.error || '');
  return /503|overload|high demand|try again later|UNAVAILABLE|RESOURCE_EXHAUSTED|quota/i.test(msg);
}

function getGeminiKey(req) {
  const key = req.get('x-api-key');
  return key && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

// Check credentials with ListModels without depending on generation quota or a model ID.
app.post('/api/gemini/validate', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const apiKey = getGeminiKey(req);
  if (!apiKey) return res.status(400).json({ error: 'invalid_key' });

  try {
    const response = await fetch(`${GEMINI_MODELS_URL}?pageSize=1`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json();
    if (response.ok && Array.isArray(data.models)) return res.json({ valid: true });

    if (response.status === 400) {
      const { error } = data;
      if (error?.details?.some(detail => detail.reason === 'API_KEY_INVALID')) {
        return res.status(400).json({ error: 'invalid_key' });
      }
      if (error?.status === 'FAILED_PRECONDITION') {
        return res.status(403).json({ error: 'access_denied' });
      }
    }
    if (response.status === 401) return res.status(401).json({ error: 'unauthenticated' });
    if (response.status === 403) return res.status(403).json({ error: 'access_denied' });
    if (response.status === 429) return res.status(429).json({ error: 'rate_limited' });
  } catch {
    // Upstream connection and response failures use the same retryable error.
  }
  return res.status(502).json({ error: 'unavailable' });
});

// ── Gemini proxy ─────────────────────────────────────
// Terminates the TLS connection to Google's API on behalf
// of the frontend, keeping the user's Gemini key out of
// browser-visible CORS preflight headers in production.
// Automatically tries each fallback model on overload errors.
app.post('/api/gemini', async (req, res) => {
  const apiKey = getGeminiKey(req);

  if (!apiKey) {
    return res.status(400).json({ error: 'Missing or invalid API key' });
  }

  const { contents } = req.body;
  if (!contents) {
    return res.status(400).json({ error: 'Missing contents' });
  }

  let lastStatus = 503;
  let lastData = null;

  for (const model of GEMINI_MODEL_FALLBACKS) {
    try {
      const geminiRes = await fetch(
        `${GEMINI_MODELS_URL}/${model}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({ contents }),
        }
      );

      const data = await geminiRes.json();

      if (isOverloadError(geminiRes.status, data)) {
        console.warn(`[Gemini proxy] ${model} overloaded (${geminiRes.status}), trying next model`);
        lastStatus = geminiRes.status;
        lastData = data;
        continue;
      }

      return res.status(geminiRes.status).json(data);
    } catch (err) {
      console.error(`[Gemini proxy] ${model} fetch error:`, err.message);
      lastStatus = 503;
      lastData = { error: err.message };
    }
  }

  console.error('[Gemini proxy] All fallback models exhausted');
  return res.status(lastStatus).json(lastData);
});

// ── Supabase auth proxy ──────────────────────────────
// Proxies auth requests to Supabase so the frontend
// doesn't need to connect to Supabase directly.
const SUPABASE_URL = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

app.use('/api/supabase', async (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return res.status(500).json({ error: 'Supabase not configured on server' });
  }

  // targetUrl is just based on originalUrl which has the full path
  // Since we use app.use('/api/supabase'), req.url is the path *after* the mount point
  // however req.originalUrl is the full /api/supabase/rest/v1/...
  const supabasePath = req.originalUrl.replace('/api/supabase', '');
  const targetUrl = `${SUPABASE_URL}${supabasePath}`;

  try {
    // Forward all headers except host
    const forwardHeaders = { ...req.headers };
    delete forwardHeaders.host;
    // Ensure the anon key is present
    forwardHeaders['apikey'] = SUPABASE_ANON_KEY;
    if (!forwardHeaders['authorization']) {
      forwardHeaders['authorization'] = `Bearer ${SUPABASE_ANON_KEY}`;
    }

    const proxyRes = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
    });

    const data = await proxyRes.text();

    // Forward response headers we care about
    const contentType = proxyRes.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);

    return res.status(proxyRes.status).send(data);
  } catch (err) {
    console.error('[Supabase proxy error]', err);
    return res.status(500).json({ error: err.message });
  }
});

// ── Catch-all for unknown /api routes ────────────────
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Local dev server (not used on Vercel) ────────────
if (process.env.NODE_ENV !== 'production') {
  const PORT = process.env.API_PORT || 3001;
  app.listen(PORT, () => {
    console.log(`⚡ API server running on http://localhost:${PORT}`);
  });
}

export default app;
