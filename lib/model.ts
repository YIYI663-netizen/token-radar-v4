// Ledger Radar model v4 (token-radar-01): every figure is fitted from the sealed
// snapshot at run time. The 758 protocols are accounted in three lanes: 198 pre-token
// products ranked, 244 launched peers (the evidence), 316 set aside as not-a-product
// (wrapped/staked/bridged/exchange/versioned rows, the watchlist rule's own exclusions).
// Rank key is expected value:
//   value_if_launched = exp(Huber size curve in log TVL [+ terms that pass two
//                       held-out tests])
//   peer_odds         = L2 logistic fit of "already carries a token" on the 442 product
//                       peers, bagged over bootstrap refits, Platt-calibrated on OOF
//   implied (EV)      = value_if_launched x peer_odds
// Validation is computed, not asserted: repeated 5-fold out-of-fold (6 repeats) and
// walk-forward (by listed_at) for both models. Every extra value term is kept only if
// it improves median |log error| on BOTH held-out tests; dropped terms are reported as
// dropped. Rank ranges come from bootstrap refits of both models. Farm economics are
// pro-rata with stated assumptions. No watchlist flag is used as a feature: watchlist
// membership is known pre-token status, so it would leak the label.

export interface SnapshotProtocol {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
export interface Snapshot {
  as_of: string; source: string; floor_usd: number;
  protocols: SnapshotProtocol[]; watchlist: string[];
}
export const MODEL_VERSION = 'ledger-2';
export const BOOTSTRAP_REFITS = 160;
export const ODDS_BAGS = 25;
export const OOF_REPEATS = 6;

// ---- deterministic RNG (mulberry32) so every run reproduces byte-identical output
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(xs: T[], rand: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}
const median = (xs: number[]): number => {
  const s = xs.slice().sort((x, y) => x - y); const n = s.length;
  return n === 0 ? 0 : n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
};
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

// ---- lanes: the watchlist rule's exclusions, applied to the whole snapshot
const SET_ASIDE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (p.category !== null && SET_ASIDE_CATEGORIES.has(p.category)) return `category ${p.category}`;
  if (VERSION_SUFFIX.test(p.name)) return 'versioned row of a launched protocol';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked product';
  if (EXCHANGE_PREFIXES.some((e) => p.name.startsWith(e))) return 'exchange product';
  return null;
}
export const hasToken = (p: SnapshotProtocol): boolean => p.gecko_id !== null || p.symbol !== null;

export function ageDays(p: SnapshotProtocol, asOf: string): number | null {
  if (!p.listed_at) return null;
  const ms = Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${p.listed_at}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86400000)) : null;
}
// change_7d in the snapshot is a fraction (0.05 = +5%), not a percent.
const growth = (p: SnapshotProtocol) => clamp(p.change_7d ?? 0, -0.6, 1.5);

// ---- Huber size curve: log mcap = a + b * log TVL, IRLS with MAD scale
export interface SizeCurve { a: number; b: number; peers: number }
export function fitSizeCurve(peers: SnapshotProtocol[]): SizeCurve {
  const xs = peers.map((p) => Math.log(p.tvl_usd));
  const ys = peers.map((p) => Math.log(p.mcap_usd!));
  const wls = (w: number[]): [number, number] => {
    const sw = w.reduce((s, x) => s + x, 0);
    const mx = xs.reduce((s, x, i) => s + w[i]! * x, 0) / sw;
    const my = ys.reduce((s, y, i) => s + w[i]! * y, 0) / sw;
    const b = xs.reduce((s, x, i) => s + w[i]! * (x - mx) * (ys[i]! - my), 0) /
      xs.reduce((s, x, i) => s + w[i]! * (x - mx) ** 2, 0);
    return [my - b * mx, b];
  };
  let [a, b] = wls(xs.map(() => 1));
  for (let it = 0; it < 60; it++) {
    const res = ys.map((y, i) => y - (a + b * xs[i]!));
    const mad = median(res.map((r) => Math.abs(r - median(res)))) * 1.4826 || 1e-9;
    const c = 1.345 * mad;
    [a, b] = wls(res.map((r) => (Math.abs(r) <= c ? 1 : c / Math.abs(r))));
  }
  return { a, b, peers: peers.length };
}

// Category offsets: shrunk median residual, only where at least 4 peers stand behind it.
export function categoryOffsets(peers: SnapshotProtocol[], curve: SizeCurve): Map<string, { offset: number; n: number }> {
  const byCat = new Map<string, number[]>();
  for (const p of peers) {
    const key = p.category ?? 'Uncategorized';
    const r = Math.log(p.mcap_usd!) - (curve.a + curve.b * Math.log(p.tvl_usd));
    byCat.set(key, [...(byCat.get(key) ?? []), r]);
  }
  const out = new Map<string, { offset: number; n: number }>();
  for (const [cat, rs] of byCat) {
    if (rs.length >= 4) out.set(cat, { offset: median(rs) * (rs.length / (rs.length + 6)), n: rs.length });
  }
  return out;
}

// Extra value terms, each a single coefficient fitted on residuals. Kept only if both
// held-out tests improve; the dashboard reports the verdict either way.
export interface ValueTerm { name: string; feature: (p: SnapshotProtocol, asOf: string) => number }
export const VALUE_TERMS: ValueTerm[] = [
  { name: 'category offset (shrunk)', feature: () => 0 }, // handled via offsets map, tested separately
  { name: 'quadratic size', feature: (p) => (Math.log(p.tvl_usd) - 19) ** 2 / 10 },
  { name: '7d TVL growth', feature: (p) => growth(p) },
  { name: 'log age (no token yet)', feature: (p, asOf) => Math.log1p(ageDays(p, asOf) ?? 400) / 7 },
  { name: 'chain count', feature: (p) => Math.min(p.chains.length, 12) / 6 },
  { name: 'listing cohort trend', feature: (p) => (p.listed_at ? Number(p.listed_at.slice(0, 4)) - 2022 : 1) },
  { name: 'on Ethereum', feature: (p) => (p.chains.includes('Ethereum') ? 1 : 0) },
];
function fitResidualCoef(peers: SnapshotProtocol[], curve: SizeCurve, offsets: Map<string, { offset: number }>,
  term: ValueTerm, asOf: string): number {
  let num = 0, den = 0;
  for (const p of peers) {
    const base = curve.a + curve.b * Math.log(p.tvl_usd) + (offsets.get(p.category ?? 'Uncategorized')?.offset ?? 0);
    const r = Math.log(p.mcap_usd!) - base; const x = term.feature(p, asOf);
    num += x * r; den += x * x;
  }
  return den > 0 ? clamp(num / (den + 2), -1, 1) : 0; // ridge-shrunk
}

interface ValueModel {
  curve: SizeCurve; offsets: Map<string, { offset: number; n: number }>;
  coefs: Map<string, number>; useOffsets: boolean;
}
function predictLogValue(m: ValueModel, p: SnapshotProtocol, asOf: string): number {
  let v = m.curve.a + m.curve.b * Math.log(p.tvl_usd);
  if (m.useOffsets) v += m.offsets.get(p.category ?? 'Uncategorized')?.offset ?? 0;
  for (const term of VALUE_TERMS.slice(1)) {
    const c = m.coefs.get(term.name);
    if (c) v += c * term.feature(p, asOf);
  }
  return v;
}
function fitValue(peers: SnapshotProtocol[], asOf: string, kept: Set<string>): ValueModel {
  const curve = fitSizeCurve(peers);
  const offsets = categoryOffsets(peers, curve);
  const useOffsets = kept.has(VALUE_TERMS[0]!.name);
  const coefs = new Map<string, number>();
  for (const term of VALUE_TERMS.slice(1)) {
    if (kept.has(term.name)) coefs.set(term.name, fitResidualCoef(peers, curve, useOffsets ? offsets : new Map(), term, asOf));
  }
  return { curve, offsets, coefs, useOffsets };
}

// ---- peer odds: L2 logistic regression of has-token on the product universe.
// Features are fitted on the training slice only (category/chain/cohort launch rates
// are target encodings computed inside each fold), so held-out scores stay honest.
const NAME_WORDS = ['finance', 'protocol', 'labs', 'network', 'swap', 'pool', 'dao', 'chain', 'fi',
  'capital', 'markets', 'exchange', 'bridge', 'stake', 'yield', 'vault', 'index', 'pay', 'card',
  'bank', 'credit', 'lend', 'perp', 'option', 'synth', 'stable', 'btc', 'eth', 'sol', 'ai',
  'agent', 'game', 'social', 'nft', 'rwa', 'treasury', 'reserve', 'money', 'fund', 'asset',
  'global', 'hyper', 'liquid', 'prime', 'core', 'flow', 'point', 'earn'];
const CHAIN_FLAGS = ['Ethereum', 'Solana', 'BSC', 'Arbitrum', 'Base', 'Polygon', 'Avalanche',
  'Tron', 'Bitcoin', 'Hyperliquid L1', 'Sui', 'Aptos', 'Near', 'Optimism', 'Linea', 'Scroll',
  'zkSync Era', 'Mantle', 'Berachain', 'Sonic'];

export interface OddsModel {
  bags: { w: number[]; mu: number[]; sd: number[] }[];
  names: string[];
  encode: (p: SnapshotProtocol) => number[];
  platt: { a: number; b: number } | null;
}
function makeEncoder(train: SnapshotProtocol[], asOf: string, floorUsd: number):
  { names: string[]; encode: (p: SnapshotProtocol) => number[] } {
  const base = train.filter(hasToken).length / train.length;
  const tally = new Map<string, [number, number]>();
  const byCatTvl = new Map<string, number[]>();
  const chainTally = new Map<string, [number, number]>();
  const cohortTally = new Map<string, [number, number]>();
  for (const p of train) {
    const t = tally.get(p.category ?? 'Uncategorized') ?? [0, 0];
    t[1]++; if (hasToken(p)) t[0]++; tally.set(p.category ?? 'Uncategorized', t);
    byCatTvl.set(p.category ?? 'Uncategorized',
      [...(byCatTvl.get(p.category ?? 'Uncategorized') ?? []), Math.log10(p.tvl_usd)]);
    for (const c of p.chains) {
      const ct = chainTally.get(c) ?? [0, 0];
      ct[1]++; if (hasToken(p)) ct[0]++; chainTally.set(c, ct);
    }
    if (p.listed_at) {
      const y = p.listed_at.slice(0, 4);
      const ct = cohortTally.get(y) ?? [0, 0];
      ct[1]++; if (hasToken(p)) ct[0]++; cohortTally.set(y, ct);
    }
  }
  const catRate = new Map([...tally].map(([k, [pos, n]]) => [k, (pos + base * 6) / (n + 6)]));
  const catMed = new Map([...byCatTvl].map(([k, v]) => [k, median(v)]));
  const catMax = new Map([...byCatTvl].map(([k, v]) => [k, Math.max(...v)]));
  const chainRate = new Map([...chainTally].map(([k, [pos, n]]) => [k, (pos + base * 8) / (n + 8)]));
  const cohortRate = new Map([...cohortTally].map(([k, [pos, n]]) => [k, (pos + base * 8) / (n + 8)]));
  const allTvl = train.map((p) => Math.log10(p.tvl_usd)).sort((a, b) => a - b);
  const bigCats = [...tally].filter(([, v]) => v[1] >= 8).map(([k]) => k).sort();
  const names = ['intercept', 'log TVL', 'log age', 'chain count', '7d growth', 'category launch rate',
    'log TVL squared', 'category rate x log TVL', 'log age x log TVL', 'no listing date',
    'TVL percentile', 'TVL vs category median', 'TVL vs category max', 'name length',
    'on Ethereum', 'single chain', 'growth x log TVL', 'log age squared',
    'category rate x log age', 'log chain count', 'above $50M floor', 'mean chain launch rate',
    'max chain launch rate', 'cohort launch rate', 'listing year', '|7d growth|', 'growing 7d',
    ...NAME_WORDS.map((w) => `name has "${w}"`),
    ...bigCats.map((c) => `category ${c}`),
    ...CHAIN_FLAGS.map((c) => `on ${c}`)];
  const encode = (p: SnapshotProtocol): number[] => {
    const lt = Math.log10(p.tvl_usd);
    const la = Math.log1p(ageDays(p, asOf) ?? 400);
    const cr = catRate.get(p.category ?? 'Uncategorized') ?? base;
    const ch = growth(p);
    let lo = 0, hi = allTvl.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (allTvl[mid]! < lt) lo = mid + 1; else hi = mid; }
    const f = [1, lt, la, Math.min(p.chains.length, 12), ch, cr, lt * lt / 10, cr * lt,
      la * lt / 10, p.listed_at ? 0 : 1, lo / allTvl.length,
      lt - (catMed.get(p.category ?? 'Uncategorized') ?? lt),
      lt - (catMax.get(p.category ?? 'Uncategorized') ?? lt),
      p.name.length / 10, p.chains.includes('Ethereum') ? 1 : 0, p.chains.length === 1 ? 1 : 0,
      ch * lt, la * la / 50, cr * la / 10, Math.log1p(p.chains.length),
      p.tvl_usd >= floorUsd ? 1 : 0,
      p.chains.length ? mean(p.chains.map((c) => chainRate.get(c) ?? base)) : base,
      p.chains.length ? Math.max(...p.chains.map((c) => chainRate.get(c) ?? base)) : base,
      p.listed_at ? (cohortRate.get(p.listed_at.slice(0, 4)) ?? base) : base,
      p.listed_at ? Number(p.listed_at.slice(0, 4)) - 2020 : 2,
      Math.abs(ch), ch > 0 ? 1 : 0];
    const name = p.name.toLowerCase(), slug = p.slug.toLowerCase();
    for (const w of NAME_WORDS) f.push(name.includes(w) || slug.includes(w) ? 1 : 0);
    for (const c of bigCats) f.push(p.category === c ? 1 : 0);
    for (const c of CHAIN_FLAGS) f.push(p.chains.includes(c) ? 1 : 0);
    return f;
  };
  return { names, encode };
}

function fitLogistic(X: number[][], y: number[], l2 = 8): { w: number[]; mu: number[]; sd: number[] } {
  const d = X[0]!.length;
  const mu = new Array(d).fill(0), sd = new Array(d).fill(1);
  for (let j = 1; j < d; j++) {
    mu[j] = mean(X.map((r) => r[j]!));
    sd[j] = Math.sqrt(mean(X.map((r) => (r[j]! - mu[j]) ** 2))) || 1;
  }
  const Xs = X.map((r) => r.map((x, j) => (x - mu[j]) / sd[j]));
  const w = new Array(d).fill(0);
  for (let it = 0; it < 300; it++) {
    const g = new Array(d).fill(0);
    for (let i = 0; i < Xs.length; i++) {
      let z = 0; const row = Xs[i]!;
      for (let j = 0; j < d; j++) z += row[j]! * w[j]!;
      const pr = 1 / (1 + Math.exp(-clamp(z, -30, 30)));
      const e = pr - y[i]!;
      for (let j = 0; j < d; j++) g[j] += e * row[j]!;
    }
    for (let j = 0; j < d; j++) w[j] -= 0.8 * (g[j] / Xs.length + (j === 0 ? 0 : (l2 / Xs.length) * w[j]!));
  }
  return { w, mu, sd };
}
const bagScore = (bag: { w: number[]; mu: number[]; sd: number[] }, x: number[]): number => {
  let z = 0;
  for (let j = 0; j < bag.w.length; j++) z += ((x[j]! - bag.mu[j]) / bag.sd[j]) * bag.w[j]!;
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
};

export function fitOdds(universe: SnapshotProtocol[], asOf: string, floorUsd: number,
  bags = 1, seed = 20261117): OddsModel {
  const { names, encode } = makeEncoder(universe, asOf, floorUsd);
  const X = universe.map(encode);
  const y = universe.map((p) => (hasToken(p) ? 1 : 0));
  const fitted: OddsModel['bags'] = [];
  if (bags <= 1) {
    fitted.push(fitLogistic(X, y));
  } else {
    const rand = rng(seed);
    for (let b = 0; b < bags; b++) {
      const idx = universe.map(() => Math.floor(rand() * universe.length));
      fitted.push(fitLogistic(idx.map((i) => X[i]!), idx.map((i) => y[i]!)));
    }
  }
  return { bags: fitted, names, encode, platt: null };
}
export function peerOdds(model: OddsModel, p: SnapshotProtocol): number {
  const x = model.encode(p);
  let pr = mean(model.bags.map((bag) => bagScore(bag, x)));
  if (model.platt) {
    const logit = Math.log(clamp(pr, 1e-6, 1 - 1e-6) / (1 - clamp(pr, 1e-6, 1 - 1e-6)));
    pr = 1 / (1 + Math.exp(-clamp(model.platt.a + model.platt.b * logit, -30, 30)));
  }
  return clamp(pr, 0.01, 0.97);
}
// Top standardized contributions of the first bag, for the detail view's "why".
export function oddsDrivers(model: OddsModel, p: SnapshotProtocol): { name: string; contribution: number }[] {
  const x = model.encode(p);
  const bag = model.bags[0]!;
  return model.names
    .map((name, j) => ({ name, contribution: ((x[j]! - bag.mu[j]) / bag.sd[j]) * bag.w[j]! }))
    .filter((d) => d.name !== 'intercept' && Math.abs(d.contribution) > 0.05)
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, 4)
    .map((d) => ({ name: d.name, contribution: Math.round(d.contribution * 100) / 100 }));
}

// ---- validation: AUC / Brier / median log error, out-of-fold and walk-forward
function auc(scores: number[], labels: number[]): number {
  const pos = scores.filter((_, i) => labels[i] === 1);
  const neg = scores.filter((_, i) => labels[i] === 0);
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}
const brier = (scores: number[], labels: number[]) =>
  scores.reduce((s, x, i) => s + (x - labels[i]!) ** 2, 0) / scores.length;

export interface TermVerdict { name: string; kept: boolean; oof_delta: number; wf_delta: number; coef: number }
export interface Validation {
  value_oof_median_ratio: number; value_oof_median_log_err: number;
  value_wf_median_ratio: number; value_wf_median_actual_over_pred: number;
  value_wf_median_log_err: number; value_wf_test_n: number;
  odds_oof_auc: number; odds_oof_brier: number;
  odds_wf_auc: number; odds_wf_brier: number; odds_wf_test_n: number;
  odds_calibrated: boolean;
  calibration_bins: { lo: number; hi: number; predicted: number; observed: number; n: number }[];
  terms: TermVerdict[];
}

function valueHeldOut(peers: SnapshotProtocol[], asOf: string, kept: Set<string>, mode: 'oof' | 'wf'):
  { errs: number[]; ratios: number[] } {
  const errs: number[] = [], ratios: number[] = [];
  const collect = (m: ValueModel, ps: SnapshotProtocol[]) => {
    for (const p of ps) {
      const pred = predictLogValue(m, p, asOf);
      errs.push(Math.abs(Math.log(p.mcap_usd!) - pred));
      ratios.push(Math.exp(pred) / p.mcap_usd!);
    }
  };
  if (mode === 'wf') {
    const dated = peers.filter((p) => p.listed_at).sort((x, y) => x.listed_at!.localeCompare(y.listed_at!));
    const k = Math.floor(dated.length * 0.6);
    collect(fitValue(dated.slice(0, k), asOf, kept), dated.slice(k));
  } else {
    for (let rep = 0; rep < OOF_REPEATS; rep++) {
      const idx = shuffled(peers.map((_, i) => i), rng(20261114 + rep * 31));
      for (let f = 0; f < 5; f++) {
        const test = new Set(idx.filter((_, i) => i % 5 === f));
        collect(fitValue(peers.filter((_, i) => !test.has(i)), asOf, kept),
          peers.filter((_, i) => test.has(i)));
      }
    }
  }
  return { errs, ratios };
}

function oddsOofScores(universe: SnapshotProtocol[], asOf: string, floorUsd: number): number[][] {
  // One score vector per repeat; encoders refit inside each fold.
  const out: number[][] = [];
  for (let rep = 0; rep < OOF_REPEATS; rep++) {
    const idx = shuffled(universe.map((_, i) => i), rng(20261115 + rep * 97));
    const scores = new Array(universe.length).fill(0);
    for (let f = 0; f < 5; f++) {
      const test = new Set(idx.filter((_, i) => i % 5 === f));
      const m = fitOdds(universe.filter((_, i) => !test.has(i)), asOf, floorUsd);
      universe.forEach((p, i) => { if (test.has(i)) scores[i] = peerOdds(m, p); });
    }
    out.push(scores);
  }
  return out;
}
function fitPlatt(scores: number[], labels: number[]): { a: number; b: number } {
  let a = 0, b = 1;
  const logits = scores.map((s) => Math.log(clamp(s, 1e-6, 1 - 1e-6) / (1 - clamp(s, 1e-6, 1 - 1e-6))));
  for (let it = 0; it < 200; it++) {
    let ga = 0, gb = 0;
    for (let i = 0; i < scores.length; i++) {
      const pr = 1 / (1 + Math.exp(-clamp(a + b * logits[i]!, -30, 30)));
      ga += pr - labels[i]!; gb += (pr - labels[i]!) * logits[i]!;
    }
    a -= 0.5 * ga / scores.length; b -= 0.5 * gb / scores.length;
  }
  return { a, b };
}
const applyPlatt = (platt: { a: number; b: number }, scores: number[]) => scores.map((s) => {
  const logit = Math.log(clamp(s, 1e-6, 1 - 1e-6) / (1 - clamp(s, 1e-6, 1 - 1e-6)));
  return clamp(1 / (1 + Math.exp(-clamp(platt.a + platt.b * logit, -30, 30))), 0.01, 0.97);
});

export function validate(peers: SnapshotProtocol[], universe: SnapshotProtocol[], asOf: string,
  floorUsd: number): { validation: Validation; kept: Set<string>; platt: { a: number; b: number } | null } {
  // Term selection: start from the bare size curve, add a term only if BOTH held-out
  // tests improve median |log error|. Sequential, in listed order, verdicts recorded.
  const kept = new Set<string>();
  let baseOof = median(valueHeldOut(peers, asOf, kept, 'oof').errs);
  let baseWf = median(valueHeldOut(peers, asOf, kept, 'wf').errs);
  const terms: TermVerdict[] = [];
  for (const term of VALUE_TERMS) {
    const trial = new Set([...kept, term.name]);
    const oof = median(valueHeldOut(peers, asOf, trial, 'oof').errs);
    const wf = median(valueHeldOut(peers, asOf, trial, 'wf').errs);
    const keep = oof < baseOof && wf < baseWf;
    terms.push({ name: term.name, kept: keep, oof_delta: oof - baseOof, wf_delta: wf - baseWf, coef: 0 });
    if (keep) { kept.add(term.name); baseOof = oof; baseWf = wf; }
  }
  const full = fitValue(peers, asOf, kept);
  for (const t of terms) t.coef = full.coefs.get(t.name) ?? 0;
  const valueOof = valueHeldOut(peers, asOf, kept, 'oof');
  const valueWf = valueHeldOut(peers, asOf, kept, 'wf');

  // Odds validation: repeated 5-fold OOF + walk-forward by listed_at (60/40).
  const labels = universe.map((p) => (hasToken(p) ? 1 : 0));
  const oofRuns = oddsOofScores(universe, asOf, floorUsd);
  const datedU = universe.filter((p) => p.listed_at).sort((x, y) => x.listed_at!.localeCompare(y.listed_at!));
  const ku = Math.floor(datedU.length * 0.6);
  const wfModel = fitOdds(datedU.slice(0, ku), asOf, floorUsd);
  const wfTest = datedU.slice(ku);
  const wfScoresRaw = wfTest.map((p) => peerOdds(wfModel, p));
  const wfLabels = wfTest.map((p) => (hasToken(p) ? 1 : 0));

  // Platt calibration fitted on the first OOF repeat; kept only if Brier improves on
  // the remaining repeats AND on walk-forward.
  const plattFit = fitPlatt(oofRuns[0]!, labels);
  const restRaw = oofRuns.slice(1).map((s) => brier(s, labels));
  const restCal = oofRuns.slice(1).map((s) => brier(applyPlatt(plattFit, s), labels));
  const calibrated = mean(restCal) < mean(restRaw) &&
    brier(applyPlatt(plattFit, wfScoresRaw), wfLabels) < brier(wfScoresRaw, wfLabels);
  const platt = calibrated ? plattFit : null;
  const oofFinal = oofRuns.map((s) => (platt ? applyPlatt(platt, s) : s));
  const wfScores = platt ? applyPlatt(platt, wfScoresRaw) : wfScoresRaw;

  // Calibration bins from the first OOF repeat (final scale).
  const bins: Validation['calibration_bins'] = [];
  for (let b = 0; b < 5; b++) {
    const lo = b / 5, hi = (b + 1) / 5;
    const idxs = oofFinal[0]!.map((s, i) => [s, i] as const).filter(([s]) => s >= lo && (b === 4 ? s <= hi : s < hi));
    if (idxs.length) {
      bins.push({
        lo, hi, n: idxs.length,
        predicted: Math.round(mean(idxs.map(([s]) => s)) * 1000) / 1000,
        observed: Math.round(mean(idxs.map(([, i]) => labels[i]!)) * 1000) / 1000,
      });
    }
  }

  const datedP = peers.filter((p) => p.listed_at);
  return {
    kept, platt,
    validation: {
      value_oof_median_ratio: median(valueOof.ratios),
      value_oof_median_log_err: baseOof,
      value_wf_median_ratio: median(valueWf.ratios),
      value_wf_median_actual_over_pred: median(valueWf.ratios.map((r) => 1 / r)),
      value_wf_median_log_err: baseWf,
      value_wf_test_n: datedP.length - Math.floor(datedP.length * 0.6),
      odds_oof_auc: mean(oofFinal.map((s) => auc(s, labels))),
      odds_oof_brier: mean(oofFinal.map((s) => brier(s, labels))),
      odds_wf_auc: auc(wfScores, wfLabels), odds_wf_brier: brier(wfScores, wfLabels),
      odds_wf_test_n: wfTest.length,
      odds_calibrated: calibrated,
      calibration_bins: bins,
      terms,
    },
  };
}

// ---- farm economics: pro-rata share of an assumed farmer allocation, T-bill hurdle
export const FARM = {
  airdrop_share_of_ev: 0.04,      // assumed share of expected value paid to farmers
  farm_pool_share_of_tvl: 0.02,   // assumed competing farm capital, share of TVL
  tbill_rate: 0.043,              // annual risk-free hurdle on deployed capital
  horizon_months: 6,              // assumed time to launch/claim
};
export interface FarmPlan {
  steps: string[]; capital_usd: number; gas_usd: number; hours: number;
  expected_reward_usd: number; carry_cost_usd: number; net_usd: number;
  net_per_hour: number; verdict: 'farm' | 'watch' | 'skip';
}
const money = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;
function farmPlan(p: SnapshotProtocol, ev: number, odds: number): FarmPlan {
  const capital = clamp(Math.round(p.tvl_usd * 0.00002 / 50) * 50, 250, 5000);
  const chain = p.chains[0] ?? 'its main chain';
  const gasPerTx = /ethereum/i.test(chain) ? 6 : 0.4;
  const txs = 14;
  const gas = Math.round(gasPerTx * txs * 100) / 100;
  const hours = 3.5;
  const pool = Math.max(p.tvl_usd * FARM.farm_pool_share_of_tvl, capital);
  const expected = ev * FARM.airdrop_share_of_ev * (capital / pool);
  const carry = capital * FARM.tbill_rate * (FARM.horizon_months / 12);
  const net = expected - gas - carry;
  const netPerHour = net / hours;
  const cat = (p.category ?? 'protocol').toLowerCase();
  const action = /dex|amm|swap/.test(cat) ? 'provide liquidity in its deepest pool and route weekly swaps through it'
    : /lend|credit|cdp/.test(cat) ? 'supply a stablecoin, borrow against it, and keep the position open'
    : /deriv|option|synthetic|perpetual/.test(cat) ? 'open small hedged positions weekly and keep margin posted'
    : /yield|farm|aggregator|curator|allocator/.test(cat) ? 'deposit into its flagship vault and let it compound untouched'
    : /rwa|stable/.test(cat) ? 'hold its issued asset and use its mint/redeem path monthly'
    : 'use its core product weekly with real size, not dust transactions';
  const steps = [
    `Deploy ${money(capital)} on ${chain}: ${action}. Budget ${money(gas)} gas for ~${txs} transactions over the season.`,
    `Stay active 12+ weeks: one genuine session a week (~15 min, ${hours} h total), vary amounts and timing, never wash-trade.`,
    `Hold through snapshots: keep the position open at least ${FARM.horizon_months} months; carry cost at the ${(FARM.tbill_rate * 100).toFixed(1)}% T-bill hurdle is ${money(carry)}.`,
    `Track eligibility: follow the protocol's official channels, bind the same wallet to any points/quest program it announces.`,
    `Exit rule: if TVL falls 40% from ${money(p.tvl_usd)} or odds drop below 15%, unwind and redeploy; claim promptly at launch.`,
    `Math: EV ${money(ev)} x ${(FARM.airdrop_share_of_ev * 100).toFixed(0)}% farmer share x pro-rata ${money(capital)}/${money(pool)} pool = ${money(expected)} expected, net ${money(net)} (${money(netPerHour)}/h).`,
  ];
  return {
    steps, capital_usd: capital, gas_usd: gas, hours,
    expected_reward_usd: Math.round(expected), carry_cost_usd: Math.round(carry),
    net_usd: Math.round(net), net_per_hour: Math.round(netPerHour * 100) / 100,
    verdict: netPerHour >= 25 && odds >= 0.25 ? 'farm' : netPerHour > 0 ? 'watch' : 'skip',
  };
}

// ---- board assembly
export interface BoardRow {
  rank: number; slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; listed_at: string | null; age_days: number | null;
  watchlist: boolean; token_status: 'pre-token';
  value_if_launched_usd: number; peer_odds: number; implied_value_usd: number;
  rank_p10: number; rank_p90: number; category_offset: number; category_peers: number;
  odds_drivers: { name: string; contribution: number }[];
  farm: FarmPlan; farm_steps: string[];
}
export interface RadarData {
  version: string; as_of: string; source: string;
  accounting: { total: number; ranked: number; launched_peers: number; set_aside: number;
    set_aside_reasons: Record<string, number>; watchlist_total: number; watchlist_covered: number;
    mcap_peers: number; product_universe: number };
  curve: SizeCurve; validation: Validation; farm_assumptions: typeof FARM;
  bootstrap_refits: number; odds_bags: number; oof_repeats: number; rows: BoardRow[];
  peer_scatter: { log10_tvl: number; log10_mcap: number; category: string | null }[];
  launched_sample: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number | null }[];
  set_aside_sample: { slug: string; name: string; reason: string }[];
}

export function parseSnapshot(text: string): Snapshot {
  const s = JSON.parse(text) as Snapshot;
  if (!Array.isArray(s.protocols) || !Array.isArray(s.watchlist)) throw new Error('snapshot shape');
  return s;
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  const watch = new Set(snapshot.watchlist);
  const ranked: SnapshotProtocol[] = [], launched: SnapshotProtocol[] = [], aside: SnapshotProtocol[] = [];
  const reasons: Record<string, number> = {};
  for (const p of snapshot.protocols) {
    const reason = setAsideReason(p);
    if (reason !== null) { aside.push(p); reasons[reason] = (reasons[reason] ?? 0) + 1; }
    else if (hasToken(p)) launched.push(p);
    else ranked.push(p);
  }
  const universe = [...ranked, ...launched];
  const peers = launched.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);
  const { validation, kept, platt } = validate(peers, universe, asOf, snapshot.floor_usd);
  const valueModel = fitValue(peers, asOf, kept);
  const oddsModel = fitOdds(universe, asOf, snapshot.floor_usd, ODDS_BAGS);
  oddsModel.platt = platt;

  const evOf = (vm: ValueModel, om: OddsModel, p: SnapshotProtocol) =>
    Math.exp(predictLogValue(vm, p, asOf)) * peerOdds(om, p);

  // Bootstrap rank ranges: resample peers and universe, refit both models, re-rank.
  // Odds refits are single (unbagged) for speed; calibration carries over.
  const rand = rng(20261116);
  const rankSamples = new Map<string, number[]>(ranked.map((p) => [p.slug, []]));
  for (let r = 0; r < BOOTSTRAP_REFITS; r++) {
    const peerSample = peers.map(() => peers[Math.floor(rand() * peers.length)]!);
    const uniSample = universe.map(() => universe[Math.floor(rand() * universe.length)]!);
    const vm = fitValue(peerSample, asOf, kept);
    const om = fitOdds(uniSample, asOf, snapshot.floor_usd);
    om.platt = platt;
    const scored = ranked.map((p) => ({ slug: p.slug, ev: evOf(vm, om, p) }))
      .sort((x, y) => y.ev - x.ev);
    scored.forEach((s, i) => rankSamples.get(s.slug)!.push(i + 1));
  }
  const pct = (xs: number[], q: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;

  const rows: BoardRow[] = ranked.map((p) => {
    const value = Math.exp(predictLogValue(valueModel, p, asOf));
    const odds = peerOdds(oddsModel, p);
    const ev = value * odds;
    const farm = farmPlan(p, ev, odds);
    const off = valueModel.offsets.get(p.category ?? 'Uncategorized');
    return {
      rank: 0, slug: p.slug, name: p.name, category: p.category, chains: p.chains,
      tvl_usd: p.tvl_usd, change_7d: p.change_7d, listed_at: p.listed_at,
      age_days: ageDays(p, asOf), watchlist: watch.has(p.slug), token_status: 'pre-token' as const,
      value_if_launched_usd: Math.round(value), peer_odds: Math.round(odds * 1000) / 1000,
      implied_value_usd: Math.max(1, Math.round(ev)),
      rank_p10: pct(rankSamples.get(p.slug)!, 0.1), rank_p90: pct(rankSamples.get(p.slug)!, 0.9),
      category_offset: valueModel.useOffsets ? Math.round((off?.offset ?? 0) * 1000) / 1000 : 0,
      category_peers: off?.n ?? 0,
      odds_drivers: oddsDrivers(oddsModel, p),
      farm, farm_steps: farm.steps,
    };
  }).sort((x, y) => y.implied_value_usd - x.implied_value_usd || y.tvl_usd - x.tvl_usd);
  rows.forEach((r, i) => { r.rank = i + 1; });

  const radar: RadarData = {
    version: MODEL_VERSION, as_of: asOf, source: snapshot.source,
    accounting: {
      total: snapshot.protocols.length, ranked: ranked.length, launched_peers: launched.length,
      set_aside: aside.length, set_aside_reasons: reasons,
      watchlist_total: snapshot.watchlist.length,
      watchlist_covered: rows.filter((r) => r.watchlist).length,
      mcap_peers: peers.length, product_universe: universe.length,
    },
    curve: valueModel.curve, validation, farm_assumptions: FARM,
    bootstrap_refits: BOOTSTRAP_REFITS, odds_bags: ODDS_BAGS, oof_repeats: OOF_REPEATS, rows,
    peer_scatter: peers.map((p) => ({
      log10_tvl: Math.round(Math.log10(p.tvl_usd) * 1000) / 1000,
      log10_mcap: Math.round(Math.log10(p.mcap_usd!) * 1000) / 1000,
      category: p.category,
    })),
    launched_sample: launched.slice().sort((x, y) => (y.mcap_usd ?? 0) - (x.mcap_usd ?? 0)).slice(0, 24)
      .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd })),
    set_aside_sample: aside.slice(0, 24).map((p) => ({ slug: p.slug, name: p.name, reason: setAsideReason(p)! })),
  };
  return { board: rows, radar };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(snapshot.protocols.map((p) => p.slug));
  if (board.length < 100 || board.length > 4000) return `board rows ${board.length}`;
  const seen = new Set<string>();
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (!slugs.has(r.slug) || seen.has(r.slug)) return `slug ${r.slug}`;
    seen.add(r.slug);
    if (r.rank !== i + 1) return `rank ${r.slug}`;
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) return `value rises at ${r.slug}`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `farm steps ${r.slug}`;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return `farm step length ${r.slug}`;
  }
  for (const slug of snapshot.watchlist) if (!seen.has(slug)) return `watchlist missing ${slug}`;
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}
