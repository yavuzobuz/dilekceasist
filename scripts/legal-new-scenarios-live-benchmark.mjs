import 'dotenv/config';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';

const LIVE_SAFE_ENV_DEFAULTS = {
    LEGAL_BEDESTEN_REQUEST_THROTTLE_MS: '3200',
    LEGAL_BEDESTEN_429_COOLDOWN_MS: '20000',
    LEGAL_BEDESTEN_429_MAX_COOLDOWN_MS: '90000',
    LEGAL_CONTENT_RERANK_CANDIDATES: '10',
    LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT: '6',
    LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT: '2',
    LEGAL_SEARCH_GLOBAL_TIMEOUT_MS: '180000',
    YARGI_GLOBAL_CONCURRENCY: '1',
    YARGI_DOC_FETCH_CONCURRENCY: '1',
};

for (const [key, value] of Object.entries(LIVE_SAFE_ENV_DEFAULTS)) {
    if (!process.env[key]) process.env[key] = value;
}

const { default: handler } = await import('../backend/legal/search-decisions.js');

const rootDir = process.cwd();
const datasetPath = path.join(rootDir, 'scripts', 'legal-new-scenarios-live-set.json');
const outputDir = path.join(rootDir, 'output');
const resultsPath = path.join(outputDir, 'legal-new-scenarios-live-benchmark.json');
const reportPath = path.join(outputDir, 'legal-new-scenarios-live-benchmark.md');

const normalizeText = (value = '') =>
    String(value || '')
        .toLocaleLowerCase('tr-TR')
        .replace(/ı/g, 'i')
        .replace(/İ/g, 'i')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const stringifyLogArg = (value) => {
    if (typeof value === 'string') return value;
    return inspect(value, { depth: 3, breakLength: Infinity, compact: true });
};

const invokeSearchHandler = (body) => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = 'POST';
    req.body = body;
    req.headers = {};

    const capturedLogs = [];
    const methods = ['log', 'warn', 'error'];
    const originalConsole = Object.fromEntries(methods.map((method) => [method, console[method]]));
    const restoreConsole = () => {
        methods.forEach((method) => {
            console[method] = originalConsole[method];
        });
    };

    methods.forEach((method) => {
        console[method] = (...args) => {
            capturedLogs.push(args.map(stringifyLogArg).join(' '));
            originalConsole[method].apply(console, args);
        };
    });

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (key, value) => {
        res.headers[key] = value;
    };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (payload) => {
        restoreConsole();
        resolve({ statusCode: res.statusCode, payload, capturedLogs });
    };

    Promise.resolve(handler(req, res)).catch((error) => {
        restoreConsole();
        reject(error);
    });
});

const getScenarioText = (scenario) => String(scenario.rawText || scenario.query || '').trim();

const collectResultText = (result = {}) => [
    result.title,
    result.daire,
    result.birimAdi,
    result.summaryText,
    result.ozet,
    result.snippet,
    ...(Array.isArray(result.contentMatchedSubstantive) ? result.contentMatchedSubstantive : []),
    ...(Array.isArray(result.contentMatchedFactPattern) ? result.contentMatchedFactPattern : []),
    ...(Array.isArray(result.contentMatchedQueryCore) ? result.contentMatchedQueryCore : []),
    ...(Array.isArray(result.contentMatchedPhrases) ? result.contentMatchedPhrases : []),
    ...(Array.isArray(result.matchedSupportConcepts) ? result.matchedSupportConcepts : []),
].filter(Boolean).join(' ');

const scoreScenario = ({ scenario, payload, statusCode, durationMs, errorMessage = '' }) => {
    const results = Array.isArray(payload?.results) ? payload.results : [];
    const diagnostics = payload?.retrievalDiagnostics || payload?.diagnostics || {};
    const top5 = results.slice(0, 5);
    const top5Text = normalizeText(top5.map(collectResultText).join(' '));
    const top5FamilyText = normalizeText(top5.map((item) => [item.title, item.daire, item.birimAdi].join(' ')).join(' '));

    const detectedDomain = String(diagnostics.primaryDomain || '').trim() || null;
    const selectedBirimAdi = String(diagnostics.selectedBirimAdi || diagnostics.firstSuccessfulBirimAdi || '').trim() || null;
    const mustConcepts = Array.isArray(scenario.mustConcepts) ? scenario.mustConcepts : [];
    const forbiddenConcepts = Array.isArray(scenario.forbiddenConcepts) ? scenario.forbiddenConcepts : [];
    const mustHits = mustConcepts.filter((concept) => top5Text.includes(normalizeText(concept)));
    const forbiddenHits = forbiddenConcepts.filter((concept) => {
        const normalized = normalizeText(concept);
        return top5Text.includes(normalized) || top5FamilyText.includes(normalized);
    });

    const domainPass = detectedDomain === scenario.expected?.domain;
    const birimPass = scenario.expected?.birim ? selectedBirimAdi === scenario.expected.birim : true;
    const familyPass = scenario.expected?.family ? top5FamilyText.includes(normalizeText(scenario.expected.family)) : true;
    const mustHitRate = mustConcepts.length ? mustHits.length / mustConcepts.length : 1;
    const forbiddenLeak = forbiddenHits.length > 0;
    const hasResults = results.length > 0;
    const status = hasResults && domainPass && birimPass && mustHitRate >= (2 / 3) && !forbiddenLeak
        ? 'pass'
        : (hasResults ? 'partial' : 'fail');

    return {
        id: scenario.id,
        query: scenario.query,
        expected: scenario.expected,
        status,
        statusCode,
        durationMs,
        resultCount: results.length,
        detectedDomain,
        selectedBirimAdi,
        mustConcepts,
        mustHits,
        missingMustConcepts: mustConcepts.filter((concept) => !mustHits.includes(concept)),
        mustHitRate,
        forbiddenConcepts,
        forbiddenHits,
        checks: {
            domainPass,
            birimPass,
            familyPass,
            forbiddenLeak,
            hasResults,
        },
        diagnostics: {
            backendMode: diagnostics.backendMode || null,
            upstream: diagnostics.upstream || null,
            sourceCoverageStatus: diagnostics.sourceCoverageStatus || null,
            zeroResultReason: diagnostics.zeroResultReason || null,
            fallbackReason: diagnostics.fallbackReason || null,
        },
        errorMessage: errorMessage || null,
        topResults: top5.map((result) => ({
            title: result.title || null,
            documentId: result.documentId || result.id || null,
            daire: result.daire || result.birimAdi || null,
            sourceUrl: result.sourceUrl || result.documentUrl || null,
            summaryPreview: String(result.summaryText || result.ozet || result.snippet || '').slice(0, 260) || null,
        })),
    };
};

const buildReport = ({ generatedAt, summary, results }) => [
    '# New Scenario Live Benchmark',
    '',
    `- Generated at: ${generatedAt}`,
    `- Total: ${summary.total}`,
    `- Pass: ${summary.pass}`,
    `- Partial: ${summary.partial}`,
    `- Fail: ${summary.fail}`,
    `- Pass rate: ${(summary.passRate * 100).toFixed(0)}%`,
    `- Usable rate: ${(summary.usableRate * 100).toFixed(0)}%`,
    '',
    ...results.flatMap((item) => [
        `## ${item.id}`,
        `- Status: ${item.status}`,
        `- Expected: ${item.expected?.domain || 'n/a'} / ${item.expected?.birim || 'n/a'} / ${item.expected?.family || 'n/a'}`,
        `- Got: ${item.detectedDomain || 'n/a'} / ${item.selectedBirimAdi || 'n/a'}`,
        `- Results: ${item.resultCount}`,
        `- Must hits: ${item.mustHits.length}/${item.mustConcepts.length}`,
        `- Missing: ${item.missingMustConcepts.length ? item.missingMustConcepts.join(', ') : 'none'}`,
        `- Forbidden hits: ${item.forbiddenHits.length ? item.forbiddenHits.join(', ') : 'none'}`,
        `- Top documents: ${item.topResults.map((result) => result.documentId).filter(Boolean).join(', ') || 'none'}`,
        '',
    ]),
].join('\n');

const run = async () => {
    const dataset = JSON.parse(await readFile(datasetPath, 'utf8'));
    const results = [];

    for (const scenario of dataset) {
        const startedAt = Date.now();
        try {
            const { statusCode, payload } = await invokeSearchHandler({
                rawQuery: getScenarioText(scenario),
                source: scenario.source || 'all',
                mode: 'pro',
                provider: 'auto',
                filters: {},
                legalSearchPacket: null,
            });
            results.push(scoreScenario({
                scenario,
                payload,
                statusCode,
                durationMs: Date.now() - startedAt,
            }));
        } catch (error) {
            results.push(scoreScenario({
                scenario,
                payload: { results: [], diagnostics: {} },
                statusCode: 500,
                durationMs: Date.now() - startedAt,
                errorMessage: String(error?.message || error),
            }));
        }
    }

    const summary = {
        total: results.length,
        pass: results.filter((item) => item.status === 'pass').length,
        partial: results.filter((item) => item.status === 'partial').length,
        fail: results.filter((item) => item.status === 'fail').length,
    };
    summary.passRate = summary.total ? summary.pass / summary.total : 0;
    summary.usableRate = summary.total ? (summary.pass + summary.partial) / summary.total : 0;

    const generatedAt = new Date().toISOString();
    await mkdir(outputDir, { recursive: true });
    await writeFile(resultsPath, JSON.stringify({ generatedAt, summary, results }, null, 2), 'utf8');
    await writeFile(reportPath, buildReport({ generatedAt, summary, results }), 'utf8');

    console.log(JSON.stringify({ generatedAt, resultsPath, reportPath, summary }, null, 2));
};

await run();
