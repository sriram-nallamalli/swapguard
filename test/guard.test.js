import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveMint, parseTokens, parseInfo, parseQuote, toRawAmount, judge, summary, SOL, USDC, KNOWN } from "../src/guard.js";

const fx = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));

const tok = (o) => ({ symbol: "X", decimals: 6, priceUsd: 1, liqUsd: 50_000_000, ...o });
const q = (inAmount, outAmount, extra = {}) => ({ inAmount, outAmount, minOut: null, priceImpactPct: 0.001, hops: 1, venues: ["Orca"], ...extra });

test("resolveMint takes symbols in any case and plain addresses", () => {
  assert.equal(resolveMint("sol"), SOL);
  assert.equal(resolveMint(" USDC "), USDC);
  assert.equal(resolveMint("8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump"), "8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump");
  assert.throws(() => resolveMint("DOGECOIN"), /Unknown token/);
  assert.throws(() => resolveMint("0x1234"), /Unknown token/);
});

test("known mints are well-formed base58 and distinct", () => {
  const vals = Object.entries(KNOWN).filter(([k]) => k !== "WSOL").map(([, v]) => v);
  for (const v of vals) assert.match(v, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.equal(new Set(vals).size, vals.length);
});

test("parseTokens reads Coingecko's tokens/multi", () => {
  const m = parseTokens(fx("cg-multi-tokens.json"));
  const t = m.get("6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN");
  assert.equal(t.symbol, "TRUMP");
  assert.equal(t.decimals, 6);
  assert.ok(Math.abs(t.priceUsd - 0.7318805702) < 1e-9);
  assert.ok(t.liqUsd > 4_000_000);
});

test("parseInfo turns yes/no into booleans", () => {
  assert.deepEqual(parseInfo({ data: { attributes: { mint_authority: "no", freeze_authority: "yes", is_honeypot: "no", gt_score: "71.5" } } }), {
    mintAuthority: false, freezeAuthority: true, honeypot: false, gtScore: 71.5,
  });
  assert.equal(parseInfo(null), null);
});

test("parseQuote reads Jupiter's quote in token units", () => {
  const p = parseQuote(fx("jupiter-quote.json"), 6, 6);
  assert.equal(p.inAmount, 2000);
  assert.equal(p.outAmount, 1461.23);
  assert.equal(p.minOut, 1446.6177);
  assert.deepEqual(p.venues, ["Meteora DLMM"]);
  assert.equal(parseQuote({ error: "no route" }, 6, 6), null);
});

test("toRawAmount is exact, without float drift", () => {
  assert.equal(toRawAmount("2.5", 9), "2500000000");
  assert.equal(toRawAmount(0.1, 6), "100000");
  assert.equal(toRawAmount("1.123456789", 6), "1123456");
  assert.equal(toRawAmount(1e-7, 9), "100");
  assert.throws(() => toRawAmount(0, 6), /above 0/);
  assert.throws(() => toRawAmount("0.0000001", 6), /smallest unit/);
});

test("a fair quote is a go", () => {
  const r = judge({ quote: q(10, 1500), inTok: tok({ symbol: "SOL", priceUsd: 150 }), outTok: tok({ symbol: "USDC", priceUsd: 1 }), outInfo: { mintAuthority: false, freezeAuthority: false, honeypot: false } });
  assert.equal(r.verdict, "go");
  assert.equal(r.numbers.gapPct, 0);
});

test("1.5% worse than market warns, 4% worse blocks", () => {
  const inTok = tok({ symbol: "SOL", priceUsd: 150 });
  const outTok = tok({ symbol: "USDC" });
  assert.equal(judge({ quote: q(10, 1477.5), inTok, outTok }).verdict, "warn");
  const b = judge({ quote: q(10, 1440), inTok, outTok });
  assert.equal(b.verdict, "block");
  assert.match(b.reasons[0].text, /4\.00% worse than market/);
});

test("policy limits change the line", () => {
  const inTok = tok({ symbol: "SOL", priceUsd: 150 });
  const outTok = tok({ symbol: "USDC" });
  assert.equal(judge({ quote: q(10, 1477.5), inTok, outTok, policy: { warnBps: 200 } }).verdict, "go");
  assert.equal(judge({ quote: q(10, 1477.5), inTok, outTok, policy: { blockBps: 100 } }).verdict, "block");
});

test("a quote far better than market is a warning about stale prices", () => {
  const r = judge({ quote: q(10, 1700), inTok: tok({ symbol: "SOL", priceUsd: 150 }), outTok: tok({ symbol: "USDC" }) });
  assert.equal(r.verdict, "warn");
  assert.match(r.reasons[0].text, /stale/);
});

test("no route or no price blocks", () => {
  assert.equal(judge({ quote: null, inTok: tok(), outTok: tok() }).verdict, "block");
  const r = judge({ quote: q(1, 1), inTok: tok(), outTok: tok({ symbol: "NEWCOIN", priceUsd: null }) });
  assert.equal(r.verdict, "block");
  assert.match(r.reasons[0].text, /no on-chain price for NEWCOIN/);
});

test("Jupiter's own price impact over the limit blocks", () => {
  const r = judge({ quote: q(10, 1500, { priceImpactPct: 0.05 }), inTok: tok({ priceUsd: 150 }), outTok: tok() });
  assert.equal(r.verdict, "block");
  assert.ok(r.reasons.some((x) => /5\.00% price impact/.test(x.text)));
});

test("thin liquidity blocks, a big share of liquidity warns", () => {
  const inTok = tok({ symbol: "USDC" });
  assert.equal(judge({ quote: q(100, 100), inTok, outTok: tok({ symbol: "TINY", liqUsd: 5000 }) }).verdict, "block");
  const r = judge({ quote: q(5000, 5000), inTok, outTok: tok({ symbol: "MID", liqUsd: 100_000 }) });
  assert.equal(r.verdict, "warn");
  assert.ok(r.reasons.some((x) => /5\.0% of MID/.test(x.text)));
});

test("honeypot and freeze authority block, mint authority warns", () => {
  const base = { quote: q(1, 1), inTok: tok({ symbol: "USDC" }), outTok: tok({ symbol: "MEME" }) };
  assert.equal(judge({ ...base, outInfo: { honeypot: true } }).verdict, "block");
  assert.equal(judge({ ...base, outInfo: { freezeAuthority: true } }).verdict, "block");
  assert.equal(judge({ ...base, outInfo: { freezeAuthority: true }, policy: { blockFreezable: false } }).verdict, "warn");
  assert.equal(judge({ ...base, outInfo: { mintAuthority: true } }).verdict, "warn");
});

test("summary leads with the verdict and lists the problems", () => {
  const inTok = tok({ symbol: "SOL", priceUsd: 150 });
  const outTok = tok({ symbol: "USDC" });
  const s = summary(judge({ quote: q(10, 1440), inTok, outTok }), inTok, outTok);
  assert.match(s, /^Do not swap: SOL to USDC\. Quote vs market: -4\.00%\./);
  const ok = summary(judge({ quote: q(10, 1500), inTok, outTok }), inTok, outTok);
  assert.equal(ok, "OK to swap: SOL to USDC. Quote vs market: +0.00%.");
});

test("USDC's issuer freeze and mint authority are expected, not a block (seen live)", () => {
  const usdc = tok({ address: USDC, symbol: "USDC", priceUsd: 1 });
  const r = judge({ quote: q(10, 1500), inTok: tok({ symbol: "SOL", priceUsd: 150 }), outTok: usdc, outInfo: { mintAuthority: true, freezeAuthority: true, honeypot: false } });
  assert.equal(r.verdict, "go");
  assert.match(r.reasons.at(-1).text, /normal for a regulated stablecoin/);
});
