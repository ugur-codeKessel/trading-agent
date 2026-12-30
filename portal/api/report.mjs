import { createHash, timingSafeEqual } from 'node:crypto';
import { get, list, put, BlobPreconditionFailedError } from '@vercel/blob';
import { sessionEmail } from '../lib/auth.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const ny = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' });
const path = day => 'paper/' + day + '.json';
const digest = value => createHash('sha256').update(value).digest();

function isDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const stamp = Date.parse(day);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === day;
}

function isTime(value) {
  return typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value) &&
    isDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

// Only the fields emitted by export_paper.py are permitted, including in nested rows.
function fields(record, spec) {
  return record !== null && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === Object.keys(spec).length &&
    Object.entries(spec).every(([key, check]) => Object.hasOwn(record, key) && check(record[key]));
}

const finite = value => Number.isFinite(value) && Math.abs(value) < 1e300;
const numeric = value => value === null || finite(value);
const currency = value => value === null || (typeof value === 'string' && /^[A-Z]{3}$/.test(value));
const forbidden = /[\p{C}\p{Zl}\p{Zp}]|\b(?:D?[UFA]\d{3,}\b|sk-[\w-]+|bearer\s+\S+|(?:api[_ -]?key|token|password|secret|(?:entry)?order[_ -]?(?:id|ref)|(?:client|exec|perm|account)[_ -]?id)\s*[:=]\s*\S+|https?:\/\/)/iu;
const text = max => value => value === null || (typeof value === 'string' &&
  value.length <= max * 2 && [...value].length <= max && !forbidden.test(value));
const symbol = value => text(48)(value) && value !== null && value.trim().length > 0;
const positionFields = {
  symbol: text(48), quantity: numeric, currency: text(3), security_type: text(16), local_symbol: text(64)
};
const decisionFields = {
  timestamp: isTime, symbol: text(48), kind: text(24), action: text(32), title: text(500),
  reason: text(2048), source: text(160), agent: text(64), direction: text(12),
  chance: x => x === null || (finite(x) && x >= 0 && x <= 1),
  horizon_days: x => x === null || (Number.isSafeInteger(x) && x >= 0)
};
const executionFields = {
  timestamp: isTime, symbol, side: x => x === 'BUY' || x === 'SELL',
  quantity: x => finite(x) && x > 0, price: finite, currency,
  commission: numeric, commission_currency: currency, realized_pnl: numeric,
  security_type: x => text(16)(x) && x !== null && /^[A-Z0-9_]{1,16}$/.test(x),
  decision_index: x => x === null || (Number.isSafeInteger(x) && x >= 0)
};
const baseFields = {
  schema_version: x => x === 1,
  mode: x => x === 'paper_trading',
  captured_at: isTime,
  trading_day: isDay,
  market_data_live: x => x === null || typeof x === 'boolean',
  currency, daily_pnl: numeric, realized_pnl: numeric, unrealized_pnl: numeric,
  positions: x => Array.isArray(x) && x.every(row => fields(row, positionFields)),
  decisions: x => Array.isArray(x) && x.every(row => fields(row, decisionFields) &&
    (row.action !== null || row.reason === null))
};
const v2Fields = {
  ...baseFields,
  schema_version: x => x === 2,
  model_cost_usd: x => x === null || (finite(x) && x >= 0),
  executions: x => Array.isArray(x) && x.every(row => fields(row, executionFields))
};

function validLink(fill, decisions) {
  if (fill.decision_index === null) return true;
  // IDs stay on the bridge. Verify the cross-checks possible in a redacted report.
  const entry = decisions[fill.decision_index];
  return entry !== undefined && fill.security_type === 'STK' && entry.kind === 'news' &&
    (entry.action === 'opened' || entry.action === 'called') && entry.symbol === fill.symbol &&
    (entry.direction === null || entry.direction === (fill.side === 'BUY' ? 'up' : 'down')) &&
    Date.parse(entry.timestamp) <= Date.parse(fill.timestamp);
}

function validReport(doc) {
  const v2 = doc?.schema_version === 2;
  if (!fields(doc, v2 ? v2Fields : baseFields)) return false;
  const captured = Date.parse(doc.captured_at);
  if (ny.format(captured) !== doc.trading_day) return false;
  // The bridge truncates captured_at to seconds. Executions may retain microseconds.
  const inWindow = row => {
    const instant = Date.parse(row.timestamp);
    return ny.format(instant) === doc.trading_day && instant < captured + 1000;
  };
  return doc.decisions.every(inWindow) &&
    (!v2 || doc.executions.every(fill => inWindow(fill) && validLink(fill, doc.decisions)));
}

function respond(res, status, data) {
  res.statusCode = status;
  res.end(JSON.stringify(data));
}

async function readDay(storage, day, token) {
  const result = await storage.get(path(day), { access: 'private', useCache: false, token });
  if (!result) return null;
  if (result.statusCode !== 200 || result.blob.size > MAX_BYTES || !result.blob.etag) {
    throw new Error('Invalid stored data');
  }
  const doc = await new Response(result.stream).json();
  if (!validReport(doc) || doc.trading_day !== day) throw new Error('Invalid stored report');
  return { doc, etag: result.blob.etag };
}

async function recentDays(storage, token) {
  const days = new Set();
  let cursor;
  do {
    const page = await storage.list({ prefix: 'paper/', cursor, token });
    for (const { pathname } of page.blobs) {
      const match = /^paper\/(\d{4}-\d{2}-\d{2})\.json$/.exec(pathname);
      if (match && isDay(match[1])) days.add(match[1]);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return Array.from(days).sort().reverse().slice(0, 31);
}

async function upload(req, res, storage, token, secret) {
  const bearer = req.headers.authorization;
  if (typeof bearer !== 'string' || !timingSafeEqual(digest(bearer), digest('Bearer ' + secret))) {
    return respond(res, 401, { error: 'unauthorized' });
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
    return respond(res, 415, { error: 'json_required' });
  }
  if (Number(req.headers['content-length']) > MAX_BYTES) return respond(res, 413, { error: 'too_large' });

  let doc;
  try {
    const body = req.body;
    doc = Buffer.isBuffer(body) || typeof body === 'string' ? JSON.parse(body.toString()) : body;
  } catch {
    return respond(res, 400, { error: 'invalid_json' });
  }
  if (!validReport(doc)) return respond(res, 400, { error: 'invalid_report' });
  const captured = Date.parse(doc.captured_at);
  const age = Date.now() - captured;
  if (age > 15 * 60000 || age < -2 * 60000) return respond(res, 400, { error: 'invalid_capture_time' });
  const payload = JSON.stringify(doc);
  if (Buffer.byteLength(payload) > MAX_BYTES) return respond(res, 413, { error: 'too_large' });

  // Prevent a delayed upload or concurrent writer from rolling back a newer snapshot.
  const day = doc.trading_day;
  const previous = await readDay(storage, day, token);
  if (previous && Date.parse(previous.doc.captured_at) > captured) {
    return respond(res, 409, { error: 'newer_report_exists' });
  }
  await storage.put(path(day), payload, {
    token, access: 'private', contentType: 'application/json', addRandomSuffix: false,
    allowOverwrite: Boolean(previous), ...(previous ? { ifMatch: previous.etag } : {})
  });
  return respond(res, 201, { trading_day: day });
}

export function createReportHandler(storage) {
  return async function report(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const token = process.env.BLOB_READ_WRITE_TOKEN?.trim();
    const secret = process.env.PAPER_UPLOAD_TOKEN?.trim();
    const configured = Boolean(token && secret);
    try {
      if (req.method === 'POST') {
        if (!configured) return respond(res, 503, { error: 'not_configured' });
        return await upload(req, res, storage, token, secret);
      }
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET, POST');
        return respond(res, 405, { error: 'method_not_allowed' });
      }
      if (!await sessionEmail(req)) return respond(res, 401, { error: 'unauthorized' });
      const requested = new URL(req.url, 'https://localhost').searchParams.getAll('day');
      if (requested.length > 1 || (requested.length && !isDay(requested[0]))) {
        return respond(res, 400, { error: 'invalid_day' });
      }
      const days = token ? await recentDays(storage, token) : [];
      const day = requested[0] ?? days[0];
      const result = token && day ? await readDay(storage, day, token) : null;
      return respond(res, 200, { days, report: result?.doc ?? null, configured });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) return respond(res, 409, { error: 'report_changed' });
      return respond(res, 503, { error: 'report_unavailable' });
    }
  };
}

export default createReportHandler({ get, list, put });
