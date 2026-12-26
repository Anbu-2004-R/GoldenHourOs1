'use strict';
// Lightweight Express security helpers: security headers, same-origin/allowlist CORS,
// and bounded in-memory IP rate limiting with zero extra dependencies.

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT_MAX = 20;
const INCIDENT_RATE_LIMIT_MAX = 120;
const MAX_RATE_BUCKETS = 10000;

function applySecurityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(self), camera=(), microphone=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()'
  );
  next();
}

function parseCorsOrigins(raw) {
  const allow = new Set();
  if (!raw) return allow;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  for (const item of list) {
    const trimmed = String(item || '').trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        allow.add(u.origin.toLowerCase());
      }
    } catch {
      // Ignore invalid origin entries instead of crashing or widening policy.
    }
  }
  return allow;
}

function isSameOrigin(origin, req) {
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  const host = String(req.get('host') || '').trim().toLowerCase();
  if (!host) return false;
  return originUrl.host.toLowerCase() === host;
}

function createCorsMiddleware(allowedOrigins) {
  const allowlist = allowedOrigins instanceof Set ? allowedOrigins : parseCorsOrigins(allowedOrigins);
  return function corsMiddleware(req, res, next) {
    const origin = req.get('origin');
    // Requests without an Origin header (health checks, curl, server-to-server) are allowed.
    if (!origin) return next();

    let normalized;
    try {
      normalized = new URL(origin).origin.toLowerCase();
    } catch {
      return res.status(403).json({
        error: { code: 'CORS_FORBIDDEN', message: 'Origin is not allowed by CORS policy.' }
      });
    }

    const allowed = isSameOrigin(origin, req) || allowlist.has(normalized);
    if (!allowed) {
      return res.status(403).json({
        error: { code: 'CORS_FORBIDDEN', message: 'Origin is not allowed by CORS policy.' }
      });
    }

    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Role,X-Hospital-Id');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  };
}

function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  max = 20,
  message = 'Too many requests. Please try again later.',
  maxBuckets = MAX_RATE_BUCKETS
} = {}) {
  const buckets = new Map();

  function prune(now) {
    for (const [key, entry] of buckets) {
      if (now >= entry.resetAt) buckets.delete(key);
    }
    while (buckets.size >= maxBuckets) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const key = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      if (buckets.size > 1000) prune(now);
      if (buckets.size >= maxBuckets) prune(now);
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: { code: 'RATE_LIMITED', message }
      });
    }
    return next();
  };
}

function createRateLimiters(opts = {}) {
  const authWindowMs = Number.isFinite(opts.authRateLimitWindowMs) && opts.authRateLimitWindowMs > 0
    ? opts.authRateLimitWindowMs
    : DEFAULT_WINDOW_MS;
  const authMax = Number.isFinite(opts.authRateLimitMax) && opts.authRateLimitMax > 0
    ? opts.authRateLimitMax
    : AUTH_RATE_LIMIT_MAX;
  const incidentWindowMs = Number.isFinite(opts.incidentRateLimitWindowMs) && opts.incidentRateLimitWindowMs > 0
    ? opts.incidentRateLimitWindowMs
    : DEFAULT_WINDOW_MS;
  const incidentMax = Number.isFinite(opts.incidentRateLimitMax) && opts.incidentRateLimitMax > 0
    ? opts.incidentRateLimitMax
    : INCIDENT_RATE_LIMIT_MAX;

  return {
    auth: createRateLimiter({
      windowMs: authWindowMs,
      max: authMax,
      message: `Too many authentication requests (limit ${authMax} per ${Math.round(authWindowMs / 60000)} minutes).`
    }),
    incident: createRateLimiter({
      windowMs: incidentWindowMs,
      max: incidentMax,
      message: `Too many incident or location updates (limit ${incidentMax} per ${Math.round(incidentWindowMs / 60000)} minutes).`
    })
  };
}

module.exports = {
  DEFAULT_WINDOW_MS,
  AUTH_RATE_LIMIT_MAX,
  INCIDENT_RATE_LIMIT_MAX,
  applySecurityHeaders,
  parseCorsOrigins,
  isSameOrigin,
  createCorsMiddleware,
  createRateLimiter,
  createRateLimiters
};
