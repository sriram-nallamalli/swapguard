// Swap Guard: the pure part. Takes a Jupiter quote and Coingecko on-chain data
// and decides whether an agent should go ahead with a swap. No network here,
// so every rule is tested with fixtures.

export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Common symbols an agent may pass instead of a mint address. */
export const KNOWN = {
  SOL,
  WSOL: SOL,
  USDC,
  USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
  JITOSOL: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
  MSOL: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
  PYUSD: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
};

/**
 * Tokens whose issuer keeps mint or freeze authority on purpose: regulated stablecoins
 * (Circle, Tether, Paxos) and liquid staking tokens. For these the flags are expected,
 * so Swap Guard notes them instead of blocking.
 */
export const ISSUER_CONTROLLED = new Set([USDC, KNOWN.USDT, KNOWN.PYUSD, KNOWN.JITOSOL, KNOWN.MSOL]);

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (x) => {
  const n = Number(x);
  return x == null || x === "" || !Number.isFinite(n) ? null : n;
};

/** A mint address from a symbol or an address. Throws on anything else. */
export function resolveMint(s) {
  const t = String(s ?? "").trim();
  if (KNOWN[t.toUpperCase()]) return KNOWN[t.toUpperCase()];
  if (B58.test(t)) return t;
  throw new Error(`Unknown token "${t}". Pass a Solana mint address or one of: ${Object.keys(KNOWN).join(", ")}.`);
}

/** Policy defaults. Basis points: 100 = 1%. */
export const DEFAULT_POLICY = {
  warnBps: 100, // quote worse than market by 1% or more: warn
  blockBps: 300, // 3% or more: block
  maxShareOfLiquidity: 0.02, // trade bigger than 2% of the output token's DEX liquidity: warn
  minLiquidityUsd: 10000, // output token with less DEX liquidity than this: block
  blockFreezable: true, // output token whose balances can be frozen: block
};

/** Coingecko /onchain/networks/solana/tokens/multi/{addresses} -> Map(mint -> token). */
export function parseTokens(json) {
  const out = new Map();
  for (const t of json?.data ?? []) {
    const a = t.attributes ?? {};
    if (!a.address) continue;
    out.set(a.address, {
      address: a.address,
      symbol: a.symbol ?? "?",
      name: a.name ?? "Unknown",
      decimals: num(a.decimals),
      priceUsd: num(a.price_usd),
      liqUsd: num(a.total_reserve_in_usd),
      volume24hUsd: num(a.volume_usd?.h24),
      mcapUsd: num(a.market_cap_usd),
      fdvUsd: num(a.fdv_usd),
    });
  }
  return out;
}

/** Coingecko /onchain/networks/solana/tokens/{address}/info -> safety flags. */
export function parseInfo(json) {
  const a = json?.data?.attributes;
  if (!a) return null;
  const flag = (v) => (v === "yes" || v === true ? true : v === "no" || v === false ? false : null);
  return {
    mintAuthority: flag(a.mint_authority),
    freezeAuthority: flag(a.freeze_authority),
    honeypot: flag(a.is_honeypot),
    gtScore: num(a.gt_score),
  };
}

/** Jupiter /swap/v1/quote -> amounts in token units. */
export function parseQuote(json, inDecimals, outDecimals) {
  if (!json || json.outAmount == null || json.inAmount == null) return null;
  const route = Array.isArray(json.routePlan) ? json.routePlan : [];
  return {
    inAmount: Number(json.inAmount) / 10 ** inDecimals,
    outAmount: Number(json.outAmount) / 10 ** outDecimals,
    minOut: json.otherAmountThreshold != null ? Number(json.otherAmountThreshold) / 10 ** outDecimals : null,
    slippageBps: num(json.slippageBps),
    priceImpactPct: num(json.priceImpactPct), // a fraction: 0.0009 = 0.09%
    hops: route.length,
    venues: [...new Set(route.map((r) => r?.swapInfo?.label).filter(Boolean))],
  };
}

/** Token units -> the integer string Jupiter wants. */
export function toRawAmount(amount, decimals) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw new Error("Amount must be a number above 0.");
  if (!Number.isInteger(decimals) || decimals < 0) throw new Error("Unknown token decimals.");
  const s = /e/i.test(String(amount)) ? n.toFixed(decimals) : String(amount).trim();
  const [w, f = ""] = s.split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  const raw = BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
  if (raw === 0n) throw new Error("Amount is smaller than the token's smallest unit.");
  return raw.toString();
}

const pct = (x, d = 2) => `${(x * 100).toFixed(d)}%`;
export const usd = (x) =>
  x == null ? "n/a" : x >= 1 ? `$${x.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : `$${x.toPrecision(3)}`;

/**
 * The decision: { verdict: "go" | "warn" | "block", reasons: [{level, text}], numbers }.
 * "block" means the agent should not sign this swap. Every reason names the number behind it.
 */
export function judge({ quote, inTok, outTok, outInfo, policy = {} }) {
  const p = { ...DEFAULT_POLICY, ...policy };
  const reasons = [];
  let level = 0; // 0 go, 1 warn, 2 block
  const raise = (l, text) => {
    reasons.push({ level: ["ok", "warn", "block"][l], text });
    level = Math.max(level, l);
  };

  if (!quote) {
    raise(2, "Jupiter returned no route for this swap, so there is nothing safe to sign.");
    return { verdict: "block", reasons, numbers: {} };
  }
  if (inTok?.priceUsd == null || outTok?.priceUsd == null) {
    const which = [
      inTok?.priceUsd == null && (inTok?.symbol ?? "the input token"),
      outTok?.priceUsd == null && (outTok?.symbol ?? "the output token"),
    ].filter(Boolean).join(" and ");
    raise(2, `Coingecko has no on-chain price for ${which}, so the quote can't be checked against the market.`);
    return { verdict: "block", reasons, numbers: { quotedOut: quote.outAmount } };
  }

  const inUsd = quote.inAmount * inTok.priceUsd;
  const outUsd = quote.outAmount * outTok.priceUsd;
  const gap = inUsd > 0 ? (inUsd - outUsd) / inUsd : 0; // share of value lost versus market
  const numbers = {
    inUsd,
    outUsd,
    gapPct: gap * 100,
    fairOut: inUsd / outTok.priceUsd,
    quotedOut: quote.outAmount,
    minOut: quote.minOut,
    jupiterImpactPct: quote.priceImpactPct != null ? quote.priceImpactPct * 100 : null,
    outLiquidityUsd: outTok.liqUsd,
    shareOfLiquidity: outTok.liqUsd ? inUsd / outTok.liqUsd : null,
    route: quote.venues,
    hops: quote.hops,
    inPriceUsd: inTok.priceUsd,
    outPriceUsd: outTok.priceUsd,
  };

  const gapText = `The quote gives ${usd(outUsd)} of ${outTok.symbol} for ${usd(inUsd)} of ${inTok.symbol} at Coingecko prices`;
  if (gap * 10000 >= p.blockBps) raise(2, `${gapText}: ${pct(gap)} worse than market, over the ${pct(p.blockBps / 10000, 1)} limit.`);
  else if (gap * 10000 >= p.warnBps) raise(1, `${gapText}: ${pct(gap)} worse than market, over the ${pct(p.warnBps / 10000, 1)} warning line.`);
  else if (gap <= -0.05) raise(1, `${gapText}: ${pct(-gap)} better than market. A gap that large usually means one of the prices is stale, so check before trusting it.`);
  else raise(0, `${gapText}: within ${pct(Math.abs(gap))} of market.`);

  if (quote.priceImpactPct != null && quote.priceImpactPct * 10000 >= p.blockBps)
    raise(2, `Jupiter itself reports ${pct(quote.priceImpactPct)} price impact at this size.`);

  if (outTok.liqUsd != null) {
    const share = inUsd / outTok.liqUsd;
    if (outTok.liqUsd < p.minLiquidityUsd) raise(2, `${outTok.symbol} has only ${usd(outTok.liqUsd)} of DEX liquidity on Solana, too thin to sell back later.`);
    else if (share > p.maxShareOfLiquidity) raise(1, `This trade is ${pct(share, 1)} of ${outTok.symbol}'s ${usd(outTok.liqUsd)} DEX liquidity, so selling it back will move the price.`);
  }

  if (outInfo && ISSUER_CONTROLLED.has(outTok.address) && (outInfo.freezeAuthority || outInfo.mintAuthority)) {
    if (outInfo.honeypot) raise(2, `Coingecko flags ${outTok.symbol} as a honeypot: it can be bought but not sold.`);
    raise(0, `${outTok.symbol}'s issuer can mint or freeze, which is normal for a regulated stablecoin or staking token.`);
  } else if (outInfo) {
    if (outInfo.honeypot) raise(2, `Coingecko flags ${outTok.symbol} as a honeypot: it can be bought but not sold.`);
    if (outInfo.freezeAuthority) raise(p.blockFreezable ? 2 : 1, `${outTok.symbol}'s creator can still freeze balances, so tokens received could be locked.`);
    if (outInfo.mintAuthority) raise(1, `${outTok.symbol}'s creator can still mint more, which can dilute the price.`);
  }

  return { verdict: ["go", "warn", "block"][level], reasons, numbers };
}

/** One short paragraph an agent can show a person. */
export function summary(result, inTok, outTok) {
  const head = { go: "OK to swap", warn: "Swap with care", block: "Do not swap" }[result.verdict];
  const n = result.numbers ?? {};
  const nums = n.gapPct != null ? ` Quote vs market: ${n.gapPct > 0 ? "-" : "+"}${Math.abs(n.gapPct).toFixed(2)}%.` : "";
  const issues = result.reasons.filter((r) => r.level !== "ok").map((r) => r.text);
  return `${head}: ${inTok?.symbol ?? "?"} to ${outTok?.symbol ?? "?"}.${nums}${issues.length ? " " + issues.join(" ") : ""}`;
}
