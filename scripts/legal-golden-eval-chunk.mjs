import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const datasetPath = path.join(rootDir, 'scripts', 'legal-golden-set.json');
const runnerPath = path.join(rootDir, 'scripts', 'legal-golden-eval.mjs');
const resultsPath = path.join(rootDir, 'output', 'legal-golden-eval-results.json');

const CHUNK_RANGES = [
    [0, 12],
    [12, 23],
    [23, 34],
];

const part = Number(process.argv[2] || 0);

if (!Number.isInteger(part) || part < 1 || part > CHUNK_RANGES.length) {
    console.error('Kullanim: node scripts/legal-golden-eval-chunk.mjs <1|2|3>');
    process.exit(1);
}

const dataset = JSON.parse(await readFile(datasetPath, 'utf8'));
const [start, end] = CHUNK_RANGES[part - 1];
const selected = dataset.slice(start, end);
const caseIds = selected.map((item) => item.id);

console.log(`[golden-eval-chunk] part=${part}/3 count=${caseIds.length}`);
console.log(`[golden-eval-chunk] ids=${caseIds.join(',')}`);

const child = spawn(process.execPath, [runnerPath], {
    cwd: rootDir,
    env: {
        ...process.env,
        LEGAL_GOLDEN_EVAL_CASE_IDS: caseIds.join(','),
        LEGAL_GOLDEN_EVAL_MAX_RETRIES: process.env.LEGAL_GOLDEN_EVAL_MAX_RETRIES || '0',
        LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS: process.env.LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS || '45000',
        LEGAL_SEARCH_GLOBAL_TIMEOUT_MS: process.env.LEGAL_SEARCH_GLOBAL_TIMEOUT_MS || '180000',
    },
    stdio: 'inherit',
});

const exitCode = await new Promise((resolve) => {
    child.on('exit', (code) => resolve(code ?? 1));
});

let payload = null;
try {
    payload = JSON.parse(await readFile(resultsPath, 'utf8'));
} catch {
    payload = null;
}

const summary = payload?.summary;
if (summary) {
    const pct = (value) => `${(Number(value || 0) * 100).toFixed(1)}%`;
    console.log('[golden-eval-chunk] summary');
    console.log(`part=${part}/3`);
    console.log(`total=${summary.total} evaluated=${summary.evaluatedTotal}`);
    console.log(`pass=${summary.passCount} partial=${summary.partialCount} fail=${summary.failCount}`);
    console.log(`avgMust=${pct(summary.avgMustHitRate)} zeroResult=${pct(summary.zeroResultRate)} runStatus=${summary.runStatus}`);
    const problemIds = (payload.results || [])
        .filter((item) => item.status !== 'pass')
        .map((item) => `${item.id}:${item.status}:${item.partialKind || 'n/a'}`);
    console.log(`problems=${problemIds.length ? problemIds.join(',') : 'none'}`);
}

process.exit(exitCode);
