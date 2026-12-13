// Swap Guard: fetches what judge() needs. Works in Node 20+ and in a browser.
// Three reads per check, all public and read-only:
//   1. Coingecko on-chain tokens/multi for both mints (price, decimals, liquidity)
//   2. Coingecko on-chain token info for the output mint (mint/freeze authority, honeypot)
//   3. Jupiter's quote for the swap
// Nothing is signed or sent.

import { resolveMint, parseTokens, parseInfo, parseQuote, toRawAmount, judge, summary } from "./guard.js";

const JUP = "https://lite-api.jup.ag/swap/v1/quote";

/**
 * Where Coingecko on-chain calls go. With a key: the Pro API (or Demo with plan "demo").
 * Without a key: GeckoTerminal's public API, which serves the same on-chain data with no key.
 */
export function coingeckoBase({ apiKey, plan } = {}) {
  if (!apiKey) return { base: "https://api.geckoterminal.com/api/v2/", headers: { accept: "application/json" } };
  const demo = String(plan ?? "pro").toLowerCase() === "demo";
  return {
    base: demo ? "https://api.coingecko.com/api/v3/onchain/" : "https://pro-api.coingecko.com/api/v3/onchain/",
    headers: { accept: "application/json", [demo ? "x-cg-demo-api-key" : "x-cg-pro-api-key"]: apiKey },
  };
}

export function urls({ inMint, outMint, rawAmount, slippageBps = 50 }, cg = coingeckoBase()) {
  const q = new URLSearchParams({
    inputMint: inMint,
    outputMint: outMint,
    amount: rawAmount ?? "0",
    slippageBps: String(slippageBps),
    swapMode: "ExactIn",
    restrictIntermediateTokens: "true",
  });
  return {
    tokens: `${cg.base}networks/solana/tokens/multi/${inMint},${outMint}`,
    info: `${cg.base}networks/solana/tokens/${outMint}/info`,
    quote: `${JUP}?${q}`,
  };
}

/** Default JSON getter: fetch with headers, throw on HTTP errors with a readable message. */
export function makeGetJson(fetchImpl = globalThis.fetch, headersFor = () => ({})) {
  return async (url) => {
    const r = await fetchImpl(url, { headers: headersFor(url) });
    if (!r.ok) {
      const host = new URL(url).host;
      throw new Error(r.status === 429 ? `${host} is rate limiting; try again in a minute.` : `${host} answered ${r.status}.`);
    }
    return r.json();
  };
}

/**
 * The whole check.
 * @param {{from: string, to: string, amount: number|string, slippageBps?: number, policy?: object}} req
 * @param {{getJson?: Function, cg?: object}} deps
 */
export async function checkSwap(req, deps = {}) {
  const cg = deps.cg ?? coingeckoBase();
  const getJson = deps.getJson ?? makeGetJson(globalThis.fetch, (u) => (u.startsWith(cg.base) ? cg.headers : { accept: "application/json" }));
  const inMint = resolveMint(req.from);
  const outMint = resolveMint(req.to);
  if (inMint === outMint) throw new Error("The input and output tokens are the same.");

  const u0 = urls({ inMint, outMint }, cg);
  const [tokensJson, infoJson] = await Promise.all([getJson(u0.tokens), getJson(u0.info).catch(() => null)]);
  const tokens = parseTokens(tokensJson);
  const inTok = tokens.get(inMint) ?? { address: inMint, symbol: short(inMint), priceUsd: null, decimals: null };
  const outTok = tokens.get(outMint) ?? { address: outMint, symbol: short(outMint), priceUsd: null, decimals: null };
  if (inTok.decimals == null || outTok.decimals == null)
    throw new Error(`Coingecko has no data for ${inTok.decimals == null ? inMint : outMint} on Solana.`);

  const rawAmount = toRawAmount(req.amount, inTok.decimals);
  const u = urls({ inMint, outMint, rawAmount, slippageBps: req.slippageBps ?? 50 }, cg);
  let quoteJson = null;
  try {
    quoteJson = await getJson(u.quote);
  } catch (e) {
    if (!/answered 400/.test(String(e.message))) throw e; // 400 = no route
  }
  const quote = parseQuote(quoteJson, inTok.decimals, outTok.decimals);
  const outInfo = parseInfo(infoJson);
  const result = judge({ quote, inTok, outTok, outInfo, policy: req.policy });

  return {
    verdict: result.verdict,
    summary: summary(result, inTok, outTok),
    reasons: result.reasons,
    numbers: result.numbers,
    input: { mint: inMint, symbol: inTok.symbol, amount: Number(req.amount) },
    output: { mint: outMint, symbol: outTok.symbol, safety: outInfo },
    sources: {
      coingeckoTokens: u.tokens,
      coingeckoInfo: u.info,
      jupiterQuote: u.quote,
    },
    checkedAt: new Date().toISOString(),
  };
}

const short = (m) => `${m.slice(0, 4)}…${m.slice(-4)}`;

