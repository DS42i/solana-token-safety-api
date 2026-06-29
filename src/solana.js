// src/solana.js
// On-chain reads + deterministic safety scoring for an SPL token mint.
//
// Data sources:
//   1. Solana JSON-RPC (mint account: authorities, supply, decimals, program owner)
//   2. Solana JSON-RPC (getTokenLargestAccounts: holder concentration)
//   3. DexScreener public API (liquidity / price / pairs) - no API key required
//
// Scoring is rule-based and deterministic on purpose (reliable, no LLM cost,
// no fabricated numbers). Swap buildVerdict() for an LLM call later if you want.

import { Connection, PublicKey } from "@solana/web3.js";

const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const DEXSCREENER = "https://api.dexscreener.com/latest/dex/tokens/";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const DISCLAIMER =
  "Informational risk signals only. Not financial advice. Always do your own research before trading.";

// --- tiny in-memory cache (per process) ----------------------------------
const CACHE_TTL_MS = 60000;
const cache = new Map();
function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
  if (hit) cache.delete(key);
  return null;
}
function cacheSet(key, data) {
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
}

// --- timeout guard so a stuck RPC call can't hang the server -------------
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(label + " timed out")), ms)),
  ]);
}

function connection() {
  return new Connection(RPC_URL, "confirmed");
}

async function getMintFacts(mintStr) {
  const conn = connection();
  const mint = new PublicKey(mintStr);
  const info = await withTimeout(conn.getParsedAccountInfo(mint), 8000, "getAccountInfo");

  if (!info || !info.value) {
    const err = new Error("Mint account not found");
    err.code = "MINT_NOT_FOUND";
    throw err;
  }
  const owner = info.value.owner?.toBase58?.() || String(info.value.owner);
  const parsed = info.value.data?.parsed;
  if (!parsed || parsed.type !== "mint") {
    const err = new Error("Address is not an SPL token mint");
    err.code = "NOT_A_MINT";
    throw err;
  }
  const d = parsed.info;
  const isToken2022 = owner === TOKEN_2022_PROGRAM;
  const extensions = isToken2022 ? (d.extensions || []).map((e) => e.extension || e) : [];

  return {
    program: isToken2022 ? "token-2022" : owner === TOKEN_PROGRAM ? "spl-token" : "unknown",
    isToken2022,
    extensions,
    mintAuthority: d.mintAuthority || null,
    freezeAuthority: d.freezeAuthority || null,
    decimals: d.decimals,
    supplyRaw: d.supply,
    isInitialized: d.isInitialized,
  };
}

// Holder concentration relative to TRUE total supply (the fix).
async function getHolderConcentration(mintStr, supplyRaw) {
  const conn = connection();
  const mint = new PublicKey(mintStr);
  let largest;
  try {
    largest = await withTimeout(conn.getTokenLargestAccounts(mint), 8000, "getTokenLargestAccounts");
  } catch {
    return { topHolderPct: null, top5Pct: null, top10Pct: null, holdersSampled: 0, note: "holder data unavailable" };
  }
  const accounts = largest?.value || [];
  let total;
  try { total = BigInt(supplyRaw); } catch { total = 0n; }
  if (accounts.length === 0 || total <= 0n) {
    return { topHolderPct: null, top5Pct: null, top10Pct: null, holdersSampled: accounts.length };
  }
  const raws = accounts
    .map((a) => { try { return BigInt(a.amount?.amount ?? a.amount ?? "0"); } catch { return 0n; } })
    .sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));
  const pct = (sum) => Number((sum * 10000n) / total) / 100;
  const sumN = (n) => raws.slice(0, n).reduce((s, x) => s + x, 0n);
  return {
    topHolderPct: +pct(raws[0] || 0n).toFixed(2),
    top5Pct: +pct(sumN(5)).toFixed(2),
    top10Pct: +pct(sumN(10)).toFixed(2),
    holdersSampled: accounts.length,
    note: "Top holders may include DEX pools/burn addresses; treat as an upper bound.",
  };
}

async function getMarket(mintStr) {
  try {
    const res = await fetch(DEXSCREENER + mintStr, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { liquidityUsd: null, priceUsd: null, pairs: 0 };
    const data = await res.json();
    const pairs = data?.pairs || [];
    if (pairs.length === 0) return { liquidityUsd: null, priceUsd: null, pairs: 0 };
    const liquidityUsd = pairs.reduce((s, p) => s + (p.liquidity?.usd || 0), 0);
    const priceUsd = Number(pairs[0]?.priceUsd || 0) || null;
    return { liquidityUsd: +liquidityUsd.toFixed(2), priceUsd, pairs: pairs.length };
  } catch {
    return { liquidityUsd: null, priceUsd: null, pairs: 0 };
  }
}

function scoreToken({ mint, holders, market }) {
  const flags = [];
  let score = 100;
  if (mint.mintAuthority) {
    score -= 30;
    flags.push({ id: "mint_authority_active", severity: "high", detail: "Supply can still be inflated by the mint authority." });
  }
  if (mint.freezeAuthority) {
    score -= 20;
    flags.push({ id: "freeze_authority_active", severity: "medium", detail: "Token accounts can be frozen by the freeze authority." });
  }
  if (mint.isToken2022 && mint.extensions.length > 0) {
    score -= 15;
    flags.push({ id: "token2022_extensions", severity: "medium", detail: "Token-2022 with extensions (" + (mint.extensions.join(", ") || "present") + "). May include transfer fees or hooks - verify manually." });
  }
  if (holders.topHolderPct != null && holders.topHolderPct >= 50) {
    score -= 25;
    flags.push({ id: "top_holder_majority", severity: "high", detail: "Top holder controls ~" + holders.topHolderPct + "% of total supply." });
  } else if (holders.topHolderPct != null && holders.topHolderPct >= 25) {
    score -= 12;
    flags.push({ id: "top_holder_high", severity: "medium", detail: "Top holder controls ~" + holders.topHolderPct + "% of total supply." });
  }
  if (market.liquidityUsd != null && market.liquidityUsd < 5000 && market.pairs > 0) {
    score -= 15;
    flags.push({ id: "low_liquidity", severity: "medium", detail: "Pooled liquidity is only ~$" + market.liquidityUsd + "." });
  }
  if (market.pairs === 0) {
    score -= 10;
    flags.push({ id: "no_market", severity: "low", detail: "No active DEX pair found; token may be untraded or brand new." });
  }
  score = Math.max(0, Math.min(100, score));
  const rating = score >= 75 ? "low_risk" : score >= 45 ? "medium_risk" : "high_risk";
  return { score, rating, flags };
}

function buildVerdict({ score, rating, flags }) {
  const high = flags.filter((f) => f.severity === "high");
  if (rating === "high_risk") {
    return "HIGH RISK (score " + score + "/100). " + (high[0]?.detail || "Multiple risk signals present.") + " Treat with strong caution.";
  }
  if (rating === "medium_risk") {
    return "MEDIUM RISK (score " + score + "/100). Concerns: " + (flags.map((f) => f.id).join(", ") || "minor signals") + ".";
  }
  return "LOW RISK (score " + score + "/100). No major structural red flags detected.";
}

function authoritiesOf(mint) {
  return {
    mintAuthority: mint.mintAuthority,
    freezeAuthority: mint.freezeAuthority,
    mintRenounced: !mint.mintAuthority,
    freezeRenounced: !mint.freezeAuthority,
  };
}

export async function basicReport(mintStr) {
  const key = "basic:" + mintStr;
  const cached = cacheGet(key);
  if (cached) return cached;
  const mint = await getMintFacts(mintStr);
  const holders = await getHolderConcentration(mintStr, mint.supplyRaw);
  const out = {
    mint: mintStr,
    program: mint.program,
    authorities: authoritiesOf(mint),
    supply: { raw: mint.supplyRaw, decimals: mint.decimals },
    holders,
    tier: "basic",
    disclaimer: DISCLAIMER,
  };
  cacheSet(key, out);
  return out;
}

export async function proReport(mintStr) {
  const key = "pro:" + mintStr;
  const cached = cacheGet(key);
  if (cached) return cached;
  const mint = await getMintFacts(mintStr);
  const [holders, market] = await Promise.all([
    getHolderConcentration(mintStr, mint.supplyRaw),
    getMarket(mintStr),
  ]);
  const scored = scoreToken({ mint, holders, market });
  const out = {
    mint: mintStr,
    program: mint.program,
    token2022Extensions: mint.extensions,
    authorities: authoritiesOf(mint),
    supply: { raw: mint.supplyRaw, decimals: mint.decimals },
    holders,
    market,
    safety: { score: scored.score, rating: scored.rating, flags: scored.flags },
    verdict: buildVerdict(scored),
    tier: "pro",
    disclaimer: DISCLAIMER,
  };
  cacheSet(key, out);
  return out;
}
