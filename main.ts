// Ledger Radar entry point (token-radar-01, Node 22, standard library only).
// Reads the sealed snapshot (/input/snapshot.json or --input), fits the model in
// lib/model.ts from the snapshot itself, writes /output/board.json, the dashboard
// data beside the page, copies dashboard/ and screenshots/, and writes
// /output/dossier.json with the vendored make.fun library from the files just
// written, so the scorer's rebuild matches byte for byte.
// Local run: mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`ledger radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`ledger radar: board refused by gate shape: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3 || shots.length > 4) {
  process.stderr.write(`ledger radar: screenshots/ holds ${shots.length} images, need 3 or 4\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`ledger radar: bad screenshot name ${name}\n`);
    process.exit(1);
  }
}

writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }),
);

const v = radar.validation;
process.stdout.write(
  `ledger radar: ${radar.accounting.total} accounted = ${radar.accounting.ranked} ranked + ` +
  `${radar.accounting.launched_peers} launched peers + ${radar.accounting.set_aside} set aside; ` +
  `watchlist ${radar.accounting.watchlist_covered}/${radar.accounting.watchlist_total}\n` +
  `ledger radar: size curve slope ${radar.curve.b.toFixed(3)} on ${radar.curve.peers} mcap peers; ` +
  `value OOF median ratio ${v.value_oof_median_ratio.toFixed(2)}, WF pred/actual ${v.value_wf_median_ratio.toFixed(2)} ` +
  `(actual/pred x${v.value_wf_median_actual_over_pred.toFixed(2)}); ` +
  `odds OOF AUC ${v.odds_oof_auc.toFixed(3)} Brier ${v.odds_oof_brier.toFixed(3)}, ` +
  `WF AUC ${v.odds_wf_auc.toFixed(3)} Brier ${v.odds_wf_brier.toFixed(3)}, calibrated=${v.odds_calibrated}\n` +
  `ledger radar: terms kept: ${v.terms.filter((t) => t.kept).map((t) => t.name).join(', ') || 'none'}\n` +
  `ledger radar: wrote board.json, data.js, dashboard/ (${dashFiles.length}), screenshots/ (${shots.length}), dossier.json in ${out}\n`,
);
