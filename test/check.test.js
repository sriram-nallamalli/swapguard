import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSwap, coingeckoBase, urls } from "../src/check.js";
import { makeServer, TOOLS } from "../mcp.js";
import { SOL, USDC } from "../src/guard.js";

const MEME = "8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump";

function tokensJson(list) {
  return { data: list.map(([address, symbol, decimals, price, liq]) => ({ attributes: { address, symbol, decimals, price_usd: String(price), total_reserve_in_usd: String(liq) } })) };
}

/** A fake network: answers by URL, records every call. */
function fakeNet({ outPerIn = 150, info = { mint_authority: "no", freeze_authority: "no", is_honeypot: "no" }, quoteStatus = 200 } = {}) {
  const calls = [];
  const getJson = async (url) => {
    calls.push(url);
    if (url.includes("/tokens/multi/")) {
      return tokensJson([[SOL, "SOL", 9, 150, 900_000_000], [USDC, "USDC", 6, 1, 2_000_000_000], [MEME, "WOJAK", 6, 0.0008651, 206_750]].filter(([a]) => url.includes(a)));
    }
    if (url.includes("/info")) return { data: { attributes: info } };
    if (url.includes("lite-api.jup.ag")) {
      if (quoteStatus === 400) throw new Error("lite-api.jup.ag answered 400.");
      const u = new URL(url);
      const inAmount = u.searchParams.get("amount");
      const out = Math.round((Number(inAmount) / 1e9) * outPerIn * 1e6);
      return { inAmount, outAmount: String(out), otherAmountThreshold: String(Math.floor(out * 0.995)), slippageBps: 50, priceImpactPct: "0.0002", routePlan: [{ swapInfo: { label: "Orca" } }, { swapInfo: { label: "Raydium CLMM" } }] };
    }
    throw new Error(`unexpected ${url}`);
  };
  return { getJson, calls };
}

test("keyless goes to GeckoTerminal, a key goes to the Pro API in a header", () => {
  assert.equal(coingeckoBase().base, "https://api.geckoterminal.com/api/v2/");
  const pro = coingeckoBase({ apiKey: "k" });
  assert.equal(pro.base, "https://pro-api.coingecko.com/api/v3/onchain/");
  assert.equal(pro.headers["x-cg-pro-api-key"], "k");
  const demo = coingeckoBase({ apiKey: "k", plan: "demo" });
  assert.equal(demo.base, "https://api.coingecko.com/api/v3/onchain/");
  assert.equal(demo.headers["x-cg-demo-api-key"], "k");
  const u = urls({ inMint: SOL, outMint: USDC, rawAmount: "1000" }, pro);
  assert.ok(![u.tokens, u.info, u.quote].some((x) => x.includes("api-key") || x.includes("=k")));
  assert.match(u.quote, /amount=1000&slippageBps=50&swapMode=ExactIn/);
});

test("checkSwap: fair SOL to USDC is a go, using three reads", async () => {
  const net = fakeNet();
  const r = await checkSwap({ from: "SOL", to: "USDC", amount: 2 }, net);
  assert.equal(r.verdict, "go");
  assert.equal(net.calls.length, 3);
  assert.match(net.calls.find((c) => c.includes("jup")), /amount=2000000000/);
  assert.equal(r.numbers.inUsd, 300);
  assert.deepEqual(r.numbers.route, ["Orca", "Raydium CLMM"]);
  assert.match(r.summary, /^OK to swap: SOL to USDC/);
  assert.ok(r.sources.jupiterQuote.startsWith("https://lite-api.jup.ag/"));
});

test("checkSwap: a quote 5% under market is blocked", async () => {
  const r = await checkSwap({ from: "SOL", to: "USDC", amount: 1 }, fakeNet({ outPerIn: 142.5 }));
  assert.equal(r.verdict, "block");
  assert.ok(Math.abs(r.numbers.gapPct - 5) < 0.01);
});

test("checkSwap: no Jupiter route blocks instead of throwing", async () => {
  const r = await checkSwap({ from: "SOL", to: "USDC", amount: 1 }, fakeNet({ quoteStatus: 400 }));
  assert.equal(r.verdict, "block");
  assert.match(r.reasons[0].text, /no route/);
});

test("checkSwap: freezable output token blocks", async () => {
  const r = await checkSwap({ from: "USDC", to: MEME, amount: 10 }, {
    getJson: async (url) => {
      if (url.includes("/multi/")) return tokensJson([[USDC, "USDC", 6, 1, 2e9], [MEME, "WOJAK", 6, 0.001, 206_750]]);
      if (url.includes("/info")) return { data: { attributes: { freeze_authority: "yes" } } };
      return { inAmount: "10000000", outAmount: "10000000000", routePlan: [] };
    },
  });
  assert.equal(r.verdict, "block");
  assert.ok(r.reasons.some((x) => /freeze/.test(x.text)));
});

test("checkSwap: same token or unknown token is an error", async () => {
  await assert.rejects(checkSwap({ from: "SOL", to: "SOL", amount: 1 }, fakeNet()), /same/);
  await assert.rejects(checkSwap({ from: "SOL", to: "NOPE", amount: 1 }, fakeNet()), /Unknown token/);
});

test("MCP: initialize, tools/list and a check_swap call", async () => {
  const s = makeServer({ ...fakeNet(), cg: coingeckoBase() });
  const init = await s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.result.serverInfo.name, "swap-guard");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["check_swap", "token_safety"]);
  assert.deepEqual(TOOLS[0].inputSchema.required, ["from", "to", "amount"]);
  const call = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_swap", arguments: { from: "SOL", to: "USDC", amount: 1, blockBps: 50 } } });
  assert.equal(call.result.isError, false);
  assert.equal(call.result.structuredContent.verdict, "go");
  assert.match(call.result.content[0].text, /^OK to swap/);
});

test("MCP: token_safety, tool errors and unknown methods", async () => {
  const s = makeServer({ ...fakeNet({ info: { mint_authority: "yes", freeze_authority: "no", is_honeypot: "no" } }), cg: coingeckoBase() });
  const t = await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "token_safety", arguments: { token: MEME } } });
  assert.match(t.result.content[0].text, /WOJAK: .* creator can mint more/);
  const bad = await s.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "check_swap", arguments: { from: "SOL", to: "SOL", amount: 1 } } });
  assert.equal(bad.result.isError, true);
  const nope = await s.handle({ jsonrpc: "2.0", id: 6, method: "resources/list" });
  assert.equal(nope.error.code, -32601);
});
