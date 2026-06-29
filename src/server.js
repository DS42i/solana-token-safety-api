// src/server.js
import express from "express";
import { basicReport, proReport } from "./solana.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json());

const PORT = process.env.PORT || 3000;
const PROXY_SECRET = process.env.RAPIDAPI_PROXY_SECRET || "";

// --- RapidAPI gate --------------------------------------------------------
// RapidAPI forwards every billed request with this secret header. Anything
// without it is a direct hit bypassing billing -> reject (unless health check).
// In local dev (no secret set) the gate is skipped so you can test.
function rapidApiGate(req, res, next) {
  if (!PROXY_SECRET) return next(); // local/dev mode
  const got = req.header("X-RapidAPI-Proxy-Secret");
  if (got && got === PROXY_SECRET) return next();
  return res.status(403).json({ error: "forbidden", message: "Requests must go through RapidAPI." });
}

// Plan detection: RapidAPI sends the subscriber's plan name. Default to basic.
function planOf(req) {
  const plan = (req.header("X-RapidAPI-Subscription") || "BASIC").toUpperCase();
  return plan;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function validMint(m) {
  return typeof m === "string" && BASE58.test(m);
}

// --- Routes ---------------------------------------------------------------
app.get("/health", (_req, res) => res.json({ ok: true, service: "solana-token-safety", ts: Date.now() }));

// Basic tier: raw structural signals (cheap / free tier funnel).
app.get("/v1/token/:mint/basic", rapidApiGate, async (req, res) => {
  const { mint } = req.params;
  if (!validMint(mint)) return res.status(400).json({ error: "invalid_mint", message: "Provide a valid base58 SPL mint address." });
  try {
    res.json(await basicReport(mint));
  } catch (e) {
    handleErr(res, e);
  }
});

// Pro tier: enriched verdict + liquidity + risk score (paid).
app.get("/v1/token/:mint/safety", rapidApiGate, async (req, res) => {
  const { mint } = req.params;
  if (!validMint(mint)) return res.status(400).json({ error: "invalid_mint", message: "Provide a valid base58 SPL mint address." });

  const plan = planOf(req);
  // Gate the enriched verdict behind paid plans. RapidAPI also enforces
  // quotas/plan access on its side; this is a second guard.
  if (plan === "BASIC") {
    return res.status(402).json({
      error: "upgrade_required",
      message: "The full safety verdict is a PRO feature. Subscribe to PRO on RapidAPI, or use /basic.",
    });
  }
  try {
    res.json(await proReport(mint));
  } catch (e) {
    handleErr(res, e);
  }
});

function handleErr(res, e) {
  if (e.code === "MINT_NOT_FOUND") return res.status(404).json({ error: "mint_not_found", message: "No mint account at that address." });
  if (e.code === "NOT_A_MINT") return res.status(422).json({ error: "not_a_mint", message: "Address exists but is not an SPL token mint." });
  console.error(e);
  return res.status(502).json({ error: "upstream_error", message: "Could not read on-chain data right now." });
}

app.listen(PORT, () => console.log(`solana-token-safety-api listening on :${PORT}`));
