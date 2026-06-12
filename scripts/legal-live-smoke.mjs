import 'dotenv/config';
import process from 'node:process';
import { EventEmitter } from 'node:events';

const DEFAULT_QUERIES = [
  'kiraci kira odemiyor, temerrut nedeniyle tahliye istiyorum',
  'TCK 188 uyusturucu madde ticareti, ele gecirme',
];

const LIVE_SMOKE_ENV_DEFAULTS = {
  LEGAL_BEDESTEN_REQUEST_THROTTLE_MS: '8000',
  LEGAL_BEDESTEN_429_COOLDOWN_MS: '45000',
  LEGAL_BEDESTEN_429_MAX_COOLDOWN_MS: '120000',
  LEGAL_CONTENT_RERANK_CANDIDATES: '5',
  LEGAL_SIMPLE_CONTENT_DOC_CONCURRENCY: '1',
  LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT: '4',
  LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT: '2',
  LEGAL_SEARCH_GLOBAL_TIMEOUT_MS: '180000',
  YARGI_GLOBAL_CONCURRENCY: '1',
  YARGI_DOC_FETCH_CONCURRENCY: '1',
  YARGI_429_BACKOFF_BASE_MS: '5000',
  YARGI_429_BACKOFF_MAX_MS: '60000',
};

const SMOKE_TIMEOUT_MS = Math.max(
  15000,
  Math.min(300000, Number(process.env.LEGAL_LIVE_SMOKE_TIMEOUT_MS || 90000))
);

if (typeof process.stdout?.setDefaultEncoding === 'function') {
  process.stdout.setDefaultEncoding('utf8');
}
if (typeof process.stderr?.setDefaultEncoding === 'function') {
  process.stderr.setDefaultEncoding('utf8');
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const echoOnly = flags.has('--echo-only');
const disableSkills = flags.has('--disable-skills');
const allowEmpty = flags.has('--allow-empty');
const modeArg = args.find((arg) => arg.startsWith('--mode='));
const requestedMode = String(modeArg?.slice('--mode='.length) || 'pro').trim().toLowerCase() === 'auto'
  ? 'auto'
  : 'pro';
const queries = args.filter((arg) => !arg.startsWith('--'));
const targets = queries.length > 0 ? queries : DEFAULT_QUERIES;

for (const [key, value] of Object.entries(LIVE_SMOKE_ENV_DEFAULTS)) {
  if (!process.env[key]) process.env[key] = value;
}

if (disableSkills) {
  process.env.LEGAL_DISABLE_DOMAIN_SKILLS = '1';
}

if (echoOnly) {
  targets.forEach((query) => console.log(query));
  process.exit(0);
}

const { default: handler } = await import('../backend/legal/search-decisions.js');

const createMockReq = (rawQuery) => {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = {};
  req.body = {
    rawQuery,
    source: 'all',
    mode: requestedMode,
  };
  return req;
};

const createMockRes = () => {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.payload = null;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.setHeader = (key, value) => {
    res.headers[String(key).toLowerCase()] = value;
    return res;
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.payload = payload;
    res.headersSent = true;
    res.writableEnded = true;
    return res;
  };
  res.end = () => {
    res.headersSent = true;
    res.writableEnded = true;
    return res;
  };
  return res;
};

const formatScore = (value) => (typeof value === 'number' ? value.toFixed(3) : 'YOK');

const getDiagnostics = (payload = {}) => payload?.retrievalDiagnostics || payload?.diagnostics || {};

const hasInfraFailure = (payload = {}) => {
  const diagnostics = getDiagnostics(payload);
  const combined = [
    payload?.error,
    payload?.message,
    diagnostics?.fallbackReason,
    diagnostics?.zeroResultReason,
    ...(Array.isArray(diagnostics?.retrievalAttemptErrors) ? diagnostics.retrievalAttemptErrors : []),
  ].filter(Boolean).join(' ').toLowerCase();
  return /429|rate limit|timeout|zaman asimi|global safety/.test(combined);
};

const printPayload = (query, payload = {}, statusCode = 200) => {
  const top3 = Array.isArray(payload?.results) ? payload.results.slice(0, 3) : [];
  const diagnostics = getDiagnostics(payload);

  console.log(`\n=== SORGU: ${query}`);
  console.log(`HTTP: ${statusCode}`);
  console.log(`Toplam: ${Array.isArray(payload?.results) ? payload.results.length : 0}`);
  if (payload?.error || payload?.message) {
    console.log(`Hata: ${payload?.error || payload?.message}`);
  }
  top3.forEach((item, index) => {
    console.log(
      `${index + 1}. ${item?.birimAdi || item?.daire || 'YOK'} | ${item?.esasNo || 'YOK'} | merged: ${formatScore(item?.contentMergedScore)}`
    );
  });
  const skillDisabledLabel = diagnostics?.domainSkillsDisabled === true || (disableSkills && diagnostics?.backendMode === 'timeout_safety')
    ? 'EVET'
    : 'HAYIR';
  console.log(`domainSkillsDisabled: ${skillDisabledLabel}`);
  console.log(`embeddingQuery: ${diagnostics?.embeddingQuery || 'YOK'}`);
  console.log(`agentDomain: ${diagnostics?.agentDomain || 'YOK'}`);
  console.log(`selectedQueryVariant: ${diagnostics?.selectedQueryVariant || 'YOK'}`);
  console.log(`totalCandidates: ${diagnostics?.totalCandidates ?? 'YOK'}`);
  console.log(`zeroResultReason: ${diagnostics?.zeroResultReason || 'YOK'}`);
  console.log(`rateLimitedAttemptCount: ${diagnostics?.rateLimitedAttemptCount ?? 'YOK'}`);
};

const runQuery = async (query) => {
  const req = createMockReq(query);
  const res = createMockRes();
  console.log(`\nLIVE_SMOKE_START: ${query}`);
  const handlerDone = handler(req, res).then(
    () => ({ timedOut: false }),
    (error) => ({ timedOut: false, error })
  );
  const timeout = new Promise((resolve) => {
    setTimeout(() => resolve({ timedOut: true }), SMOKE_TIMEOUT_MS);
  });
  const outcome = await Promise.race([handlerDone, timeout]);
  if (outcome?.error) {
    res.statusCode = Math.max(res.statusCode || 500, 500);
    res.payload = {
      error: outcome.error?.message || String(outcome.error),
      retrievalDiagnostics: getDiagnostics(res.payload),
      results: Array.isArray(res.payload?.results) ? res.payload.results : [],
    };
  }
  if (outcome?.timedOut) {
    res.statusCode = Math.max(res.statusCode || 500, 500);
    res.payload = {
      ...(res.payload || {}),
      error: `live_smoke_timeout_${SMOKE_TIMEOUT_MS}ms`,
      results: Array.isArray(res.payload?.results) ? res.payload.results : [],
      retrievalDiagnostics: getDiagnostics(res.payload),
    };
  }
  printPayload(query, res.payload, res.statusCode);

  const resultCount = Array.isArray(res.payload?.results) ? res.payload.results.length : 0;
  const failed = outcome?.timedOut || res.statusCode >= 400 || hasInfraFailure(res.payload) || (!allowEmpty && resultCount === 0);
  return {
    query,
    statusCode: res.statusCode,
    resultCount,
    failed,
    timedOut: Boolean(outcome?.timedOut),
  };
};

const outcomes = [];
for (const query of targets) {
  outcomes.push(await runQuery(query));
}

const failures = outcomes.filter((outcome) => outcome.failed);
if (failures.length > 0) {
  console.error(`\nLIVE_SMOKE_FAILED: ${failures.length}/${outcomes.length} sorgu gecemedi.`);
  failures.forEach((failure) => {
    console.error(`- ${failure.query} | HTTP ${failure.statusCode} | sonuc ${failure.resultCount} | timeout ${failure.timedOut ? 'EVET' : 'HAYIR'}`);
  });
  process.exit(1);
}
