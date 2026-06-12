import 'dotenv/config';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outputDir = path.join(rootDir, 'output');
const tmpResultsPath = path.join(outputDir, 'tmp-legal-eval-results.json');
const finalResultsPath = path.join(outputDir, 'legal-golden-eval-results.json');
const invalidResultsPath = path.join(outputDir, 'legal-golden-eval-invalid-results.json');
const sourceNotesPath = path.join(__dirname, 'legal-benchmark-sources.json');
const goldenRunnerPath = path.join(__dirname, 'legal-golden-eval.mjs');

const DEFAULT_PORT = 4177;
const DEFAULT_LIVE_ENV = {
    LEGAL_BEDESTEN_REQUEST_THROTTLE_MS: '3200',
    LEGAL_CONTENT_RERANK_CANDIDATES: '15',
    LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT: '10',
    LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT: '5',
    LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS: '32000',
    LEGAL_GOLDEN_EVAL_RETRY_BASE_DELAY_MS: '15000',
};

const LONGTEXT_LIVE_ENV = {
    ...DEFAULT_LIVE_ENV,
    LEGAL_BEDESTEN_REQUEST_THROTTLE_MS: '8000',
    LEGAL_BEDESTEN_429_COOLDOWN_MS: '45000',
    LEGAL_BEDESTEN_429_MAX_COOLDOWN_MS: '120000',
    LEGAL_CONTENT_RERANK_CANDIDATES: '8',
    LEGAL_SIMPLE_CONTENT_DOC_CONCURRENCY: '1',
    LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT: '6',
    LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT: '2',
    LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS: '90000',
    LEGAL_GOLDEN_EVAL_RETRY_BASE_DELAY_MS: '30000',
    LEGAL_SEARCH_GLOBAL_TIMEOUT_MS: '420000',
    YARGI_GLOBAL_CONCURRENCY: '1',
    YARGI_DOC_FETCH_CONCURRENCY: '1',
};

const isLongTextDataset = (env = process.env) => String(env.LEGAL_GOLDEN_EVAL_DATASET || '')
    .toLowerCase()
    .includes('longtext');

const resolveLiveEnv = (env = process.env) => (isLongTextDataset(env) ? LONGTEXT_LIVE_ENV : DEFAULT_LIVE_ENV);

const isDirectRun = () => {
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
    return entry === __filename;
};

const safeRatio = (value, total) => total > 0 ? value / total : 0;
const percent = (value) => `${(Number(value || 0) * 100).toFixed(1)}%`;

const parseArgs = (argv = process.argv.slice(2)) => {
    const args = {
        port: DEFAULT_PORT,
        run: true,
        open: false,
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--no-run') args.run = false;
        if (arg === '--open') args.open = true;
        if (arg === '--port') {
            args.port = Number(argv[index + 1] || DEFAULT_PORT) || DEFAULT_PORT;
            index += 1;
        }
        if (arg.startsWith('--port=')) {
            args.port = Number(arg.slice('--port='.length)) || DEFAULT_PORT;
        }
    }

    return args;
};

export const parseGoldenEvalLine = (line = '') => {
    const text = String(line || '').trim();
    let match = text.match(/^\[golden-eval\]\s+(\d+)\/(\d+)\s+([^\s]+)\s+start$/);
    if (match) {
        return {
            type: 'case_start',
            index: Number(match[1]),
            total: Number(match[2]),
            id: match[3],
            raw: text,
        };
    }

    match = text.match(/^\[golden-eval\]\s+([^\s]+)\s+done\s+status=([^\s]+)\s+results=(\d+)\s+must=(\d+)%\s+retries=(\d+)$/);
    if (match) {
        return {
            type: 'case_done',
            id: match[1],
            status: match[2],
            resultCount: Number(match[3]),
            mustHitPercent: Number(match[4]),
            retries: Number(match[5]),
            raw: text,
        };
    }

    match = text.match(/^\[golden-eval\]\s+([^\s]+)\s+retry=(\d+).*delay=(\d+)ms/);
    if (match) {
        return {
            type: 'case_retry',
            id: match[1],
            retries: Number(match[2]),
            delayMs: Number(match[3]),
            raw: text,
        };
    }

    return text ? { type: 'log', raw: text } : null;
};

const isExternalSourceCase = (result = {}) => {
    const explicitScope = String(result?.sourceScope || result?.expected?.sourceScope || '').trim().toLowerCase();
    if (explicitScope === 'external' || explicitScope === 'aym') return true;
    const domain = String(result?.expected?.domain || '').trim().toLowerCase();
    return domain === 'anayasa';
};

const hasUsableResults = (result = {}) =>
    Boolean(result?.checks?.hasResults) || Number(result?.resultCount || 0) > 0;

const isInfraPartial = (result = {}) => {
    const recoveredFromRateLimit = Boolean(result?.checks?.rateLimited) && hasUsableResults(result) && !result?.checks?.bedestenTimeout;
    if (recoveredFromRateLimit) return false;

    return result?.partialKind === 'rate_limited'
        || result?.partialKind === 'dependency_timeout'
        || Boolean(result?.checks?.rateLimited)
        || Boolean(result?.checks?.bedestenTimeout);
};

const summarizeResults = (results = []) => {
    const total = results.length;
    const pass = results.filter((item) => item.status === 'pass').length;
    const partial = results.filter((item) => item.status === 'partial').length;
    const qualityPartial = results.filter((item) => item.status === 'partial' && !isInfraPartial(item)).length;
    const infraPartial = results.filter((item) => item.status === 'partial' && isInfraPartial(item)).length;
    const fail = results.filter((item) => item.status === 'fail').length;
    const usable = pass + qualityPartial;
    const evaluated = results.filter((item) => !isInfraPartial(item));
    const evaluatedTotal = evaluated.length;
    const domainPass = evaluated.filter((item) => item?.checks?.domainPass).length;
    const birimPass = evaluated.filter((item) => item?.checks?.birimPass).length;
    const zero = evaluated.filter((item) => !item?.checks?.hasResults).length;
    const avgMust = evaluatedTotal > 0
        ? evaluated.reduce((sum, item) => sum + Number(item?.mustHitRate || 0), 0) / evaluatedTotal
        : 0;

    return {
        total,
        pass,
        partial,
        fail,
        passCount: pass,
        partialCount: partial,
        qualityPartialCount: qualityPartial,
        infraPartialCount: infraPartial,
        failCount: fail,
        usable,
        evaluatedTotal,
        usableRate: safeRatio(usable, total),
        passRate: safeRatio(pass, total),
        domainAccuracy: safeRatio(domainPass, evaluatedTotal),
        birimAccuracy: safeRatio(birimPass, evaluatedTotal),
        zeroResultRate: safeRatio(zero, evaluatedTotal),
        avgMustHitRate: avgMust,
    };
};

export const buildLiveSnapshot = ({
    generatedAt = new Date().toISOString(),
    results = [],
    processState = 'idle',
    runStatus = 'ok',
    artifactKind = 'final',
} = {}) => {
    const bedestenResults = results.filter((item) => !isExternalSourceCase(item));
    const externalResults = results.filter((item) => isExternalSourceCase(item));

    return {
        generatedAt,
        processState,
        runStatus,
        artifactKind,
        all: summarizeResults(results),
        bedesten: summarizeResults(bedestenResults),
        external: summarizeResults(externalResults),
        results,
        labels: {
            bedesten: 'Yargitay/Danistay/BAM Bedesten kapsami',
            external: 'AYM ve harici kaynak kapsami',
        },
    };
};

const loadJsonIfExists = async (filePath, fallback) => {
    if (!existsSync(filePath)) return fallback;
    try {
        return JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
        return fallback;
    }
};

const loadSourceNotes = async () => loadJsonIfExists(sourceNotesPath, []);

const getPayloadTime = (payload = null) => {
    const time = Date.parse(String(payload?.generatedAt || ''));
    return Number.isFinite(time) ? time : 0;
};

const hasBenchmarkResults = (payload = null) =>
    Boolean(payload && Array.isArray(payload.results));

const selectBenchmarkPayload = ({ finalPayload = null, invalidPayload = null } = {}) => {
    const validFinal = hasBenchmarkResults(finalPayload);
    const validInvalid = hasBenchmarkResults(invalidPayload);
    if (validInvalid && (!validFinal || getPayloadTime(invalidPayload) >= getPayloadTime(finalPayload))) {
        return {
            artifactKind: 'invalid',
            payload: invalidPayload,
        };
    }
    if (validFinal) {
        return {
            artifactKind: 'final',
            payload: finalPayload,
        };
    }
    return {
        artifactKind: 'none',
        payload: null,
    };
};

const loadSnapshot = async (processState = 'idle') => {
    if (processState === 'running') {
        const tmpResults = await loadJsonIfExists(tmpResultsPath, []);
        return buildLiveSnapshot({
            generatedAt: new Date().toISOString(),
            results: Array.isArray(tmpResults) ? tmpResults : [],
            processState,
            runStatus: 'running',
            artifactKind: 'tmp',
        });
    }

    const finalPayload = await loadJsonIfExists(finalResultsPath, null);
    const invalidPayload = await loadJsonIfExists(invalidResultsPath, null);
    const selectedPayload = selectBenchmarkPayload({ finalPayload, invalidPayload });
    if (selectedPayload.payload?.results) {
        return buildLiveSnapshot({
            generatedAt: selectedPayload.payload.generatedAt || new Date().toISOString(),
            results: selectedPayload.payload.results,
            processState,
            runStatus: selectedPayload.payload.summary?.runStatus || selectedPayload.payload.summary?.runHealth?.status || 'ok',
            artifactKind: selectedPayload.artifactKind,
        });
    }

    const tmpResults = await loadJsonIfExists(tmpResultsPath, []);
    return buildLiveSnapshot({
        generatedAt: new Date().toISOString(),
        results: Array.isArray(tmpResults) ? tmpResults : [],
        processState,
        runStatus: 'unknown',
        artifactKind: 'tmp',
    });
};

const escapeHtml = (value = '') =>
    String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

export const buildDashboardHtml = ({ sourceNotes = [] } = {}) => {
    const sourceRows = sourceNotes.map((source) => `
        <tr>
            <td>${escapeHtml(source.name)}</td>
            <td>${escapeHtml(source.scope)}</td>
            <td>${escapeHtml(source.coverage || '')}</td>
            <td><a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">kaynak</a></td>
        </tr>
    `).join('');

    return `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Canli Emsal Benchmark</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, Segoe UI, Arial, sans-serif; background: #0d1117; color: #e6edf3; }
    body { margin: 0; }
    main { max-width: 1280px; margin: 0 auto; padding: 24px; }
    header { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 24px; letter-spacing: 0; }
    .muted { color: #8b949e; font-size: 13px; }
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .card { border: 1px solid #30363d; border-radius: 8px; background: #161b22; padding: 14px; }
    .card strong { display: block; font-size: 22px; margin-top: 8px; }
    .good { color: #7ee787; }
    .warn { color: #f2cc60; }
    .bad { color: #ff7b72; }
    section { margin-top: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; border-bottom: 1px solid #30363d; padding: 8px; vertical-align: top; }
    th { color: #8b949e; font-weight: 600; }
    pre { height: 180px; overflow: auto; background: #010409; border: 1px solid #30363d; border-radius: 8px; padding: 12px; white-space: pre-wrap; }
    button { border: 1px solid #30363d; background: #238636; color: white; border-radius: 6px; padding: 8px 12px; cursor: pointer; }
    a { color: #58a6ff; }
    @media (max-width: 900px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } header { display: block; } }
  </style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Canli Emsal Benchmark</h1>
      <div class="muted">Bedesten kapsami AYM'den ayridir. AYM norm/bireysel kararlar icin ayri kaynak gerekir.</div>
    </div>
    <button onclick="refreshSnapshot()">Yenile</button>
  </header>

  <section class="grid">
    <div class="card"><span>Bedesten kapsami</span><strong id="bedestenUsable">-</strong><div class="muted" id="bedestenDetail">-</div></div>
    <div class="card"><span>Alan dogrulugu</span><strong id="domainAccuracy">-</strong><div class="muted">Bedesten</div></div>
    <div class="card"><span>Daire dogrulugu</span><strong id="birimAccuracy">-</strong><div class="muted">Bedesten</div></div>
    <div class="card"><span>Sonucsuz</span><strong id="zeroRate">-</strong><div class="muted">Bedesten</div></div>
  </section>

  <section class="grid">
    <div class="card"><span>Tum senaryolar</span><strong id="allUsable">-</strong><div class="muted" id="allDetail">-</div></div>
    <div class="card"><span>AYM/harici</span><strong id="externalUsable">-</strong><div class="muted" id="externalDetail">-</div></div>
    <div class="card"><span>Must kavram</span><strong id="mustHit">-</strong><div class="muted">Bedesten ortalama</div></div>
    <div class="card"><span>Durum</span><strong id="processState">-</strong><div class="muted" id="generatedAt">-</div></div>
  </section>

  <section class="card">
    <h2>Senaryolar</h2>
    <table>
      <thead><tr><th>ID</th><th>Test metni</th><th>Kapsam</th><th>Durum</th><th>Sonuc</th><th>Must</th><th>Alan/Daire</th></tr></thead>
      <tbody id="cases"></tbody>
    </table>
  </section>

  <section class="card">
    <h2>Canli log</h2>
    <pre id="log"></pre>
  </section>

  <section class="card">
    <h2>Benchmark kaynak notlari</h2>
    <table>
      <thead><tr><th>Kaynak</th><th>Tur</th><th>Kapsam</th><th>Link</th></tr></thead>
      <tbody>${sourceRows}</tbody>
    </table>
  </section>
</main>
<script>
const fmt = (n) => Number.isFinite(Number(n)) ? (Number(n) * 100).toFixed(1) + '%' : '-';
const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tone = (el, value, warnAt = 0.8) => {
  el.className = value >= warnAt ? 'good' : (value >= 0.6 ? 'warn' : 'bad');
};
function detail(bucket) {
  return (bucket.pass || 0) + ' pass / ' + (bucket.qualityPartialCount || 0) + ' quality partial / ' + (bucket.infraPartialCount || 0) + ' infra partial / ' + (bucket.fail || 0) + ' fail';
}
function sourceScope(item) {
  return item.expected && item.expected.domain === 'anayasa' ? 'AYM/harici' : 'Bedesten';
}
function render(data) {
  const bedesten = data.bedesten || {};
  const all = data.all || {};
  const external = data.external || {};
  const bedestenUsable = document.getElementById('bedestenUsable');
  bedestenUsable.textContent = fmt(bedesten.usableRate);
  tone(bedestenUsable, bedesten.usableRate || 0, 0.9);
  document.getElementById('bedestenDetail').textContent = detail(bedesten);
  document.getElementById('allUsable').textContent = fmt(all.usableRate);
  document.getElementById('allDetail').textContent = detail(all);
  document.getElementById('externalUsable').textContent = fmt(external.usableRate);
  document.getElementById('externalDetail').textContent = detail(external);
  document.getElementById('domainAccuracy').textContent = fmt(bedesten.domainAccuracy);
  document.getElementById('birimAccuracy').textContent = fmt(bedesten.birimAccuracy);
  document.getElementById('zeroRate').textContent = fmt(bedesten.zeroResultRate);
  document.getElementById('mustHit').textContent = fmt(bedesten.avgMustHitRate);
  document.getElementById('processState').textContent = data.processState || '-';
  document.getElementById('generatedAt').textContent = data.generatedAt || '-';
  document.getElementById('cases').innerHTML = (data.results || []).map((item) => {
    const statusClass = item.status === 'pass' ? 'good' : (item.status === 'partial' ? 'warn' : 'bad');
    const checks = item.checks || {};
    const inputText = item.inputText || item.query || '';
    return '<tr><td>' + esc(item.id) + '</td><td><details><summary>' + esc((item.query || inputText || '').slice(0, 80)) + '</summary><div class="muted">' + esc(inputText) + '</div></details></td><td>' + sourceScope(item) + '</td><td class="' + statusClass + '">' + item.status + '</td><td>' + (item.resultCount || 0) + '</td><td>' + fmt(item.mustHitRate || 0) + '</td><td>' + (checks.domainPass ? 'alan ok' : 'alan yok') + ' / ' + (checks.birimPass ? 'daire ok' : 'daire yok') + '</td></tr>';
  }).join('');
}
async function refreshSnapshot() {
  const response = await fetch('/api/snapshot');
  render(await response.json());
}
refreshSnapshot();
setInterval(refreshSnapshot, 2500);
const log = document.getElementById('log');
const events = new EventSource('/events');
events.onmessage = (event) => {
  const payload = JSON.parse(event.data);
  if (payload.raw) {
    log.textContent += payload.raw + '\\n';
    log.scrollTop = log.scrollHeight;
  }
  refreshSnapshot();
};
</script>
</body>
</html>`;
};

const sendJson = (res, payload, statusCode = 200) => {
    res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(JSON.stringify(payload));
};

const startBenchmarkProcess = ({ broadcast }) => {
    const child = spawn(process.execPath, [goldenRunnerPath], {
        cwd: rootDir,
        env: { ...process.env, ...resolveLiveEnv(process.env) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onChunk = (chunk, stream) => {
        String(chunk || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .forEach((line) => broadcast(parseGoldenEvalLine(line) || { type: stream, raw: line }));
    };

    child.stdout.on('data', (chunk) => onChunk(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => onChunk(chunk, 'stderr'));
    child.on('exit', (code) => {
        broadcast({ type: 'process_exit', raw: `[benchmark] process exited code=${code}`, code });
    });

    return child;
};

export const startDashboardServer = async ({ port = DEFAULT_PORT, run = true } = {}) => {
    await mkdir(outputDir, { recursive: true });
    if (run) {
        await writeFile(tmpResultsPath, '[]\n', 'utf8');
    }
    const sourceNotes = await loadSourceNotes();
    const clients = new Set();
    const recentEvents = [];
    let processState = run ? 'running' : 'watching_existing_output';
    let child = null;

    const broadcast = (payload) => {
        recentEvents.push(payload);
        if (recentEvents.length > 200) recentEvents.shift();
        if (payload?.raw) console.log(payload.raw);
        const data = `data: ${JSON.stringify(payload)}\n\n`;
        for (const client of clients) {
            client.write(data);
        }
    };

    const server = createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        if (url.pathname === '/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(buildDashboardHtml({ sourceNotes }));
            return;
        }
        if (url.pathname === '/api/snapshot') {
            sendJson(res, await loadSnapshot(processState));
            return;
        }
        if (url.pathname === '/api/sources') {
            sendJson(res, sourceNotes);
            return;
        }
        if (url.pathname === '/events') {
            res.writeHead(200, {
                'content-type': 'text/event-stream',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
            });
            res.write('\n');
            clients.add(res);
            for (const event of recentEvents) {
                res.write(`data: ${JSON.stringify(event)}\n\n`);
            }
            req.on('close', () => clients.delete(res));
            return;
        }
        sendJson(res, { error: 'not_found' }, 404);
    });

    await new Promise((resolve) => server.listen(port, resolve));

    if (run) {
        child = startBenchmarkProcess({ broadcast });
        child.on('exit', () => {
            processState = 'exited';
        });
    }

    return {
        server,
        child,
        port,
        url: `http://localhost:${port}`,
        close: () => {
            if (child && !child.killed) child.kill();
            server.close();
        },
    };
};

if (isDirectRun()) {
    const args = parseArgs();
    const dashboard = await startDashboardServer(args);
    console.log(`Canli benchmark paneli: ${dashboard.url}`);
    console.log(args.run ? 'Golden benchmark baslatildi.' : 'Mevcut output izleniyor.');
}

export const __testables = {
    parseGoldenEvalLine,
    buildLiveSnapshot,
    buildDashboardHtml,
    parseArgs,
    DEFAULT_LIVE_ENV,
    LONGTEXT_LIVE_ENV,
    resolveLiveEnv,
    selectBenchmarkPayload,
};
