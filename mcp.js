#!/usr/bin/env node
// Swap Guard MCP server (stdio). No dependencies.
// Add to Claude Desktop, Cursor or any MCP client:
//   { "mcpServers": { "swap-guard": { "command": "node", "args": ["/path/to/swapguard/mcp.js"],
//     "env": { "COINGECKO_API_KEY": "optional" } } } }
// Tools:
//   check_swap    - compare a Jupiter quote with Coingecko's market price; go / warn / block
//   token_safety  - Coingecko price, liquidity and mint/freeze/honeypot flags for one token

import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkSwap, coingeckoBase, makeGetJson } from "./src/check.js";
import { resolveMint, parseTokens, parseInfo, usd } from "./src/guard.js";

export const TOOLS = [
  {
    name: "check_swap",
    description:
      "Call this before signing any Solana swap. Gets Jupiter's quote for the swap and compares it with Coingecko's on-chain market price for both tokens, plus the output token's DEX liquidity and safety flags. Returns verdict 'go', 'warn' or 'block' with the numbers behind it. Do not sign the swap when the verdict is 'block'.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Token to sell: a Solana mint address, or SOL, USDC, USDT, JUP, BONK, WIF, JITOSOL, MSOL, PYUSD" },
        to: { type: "string", description: "Token to buy: a Solana mint address or one of the same symbols" },
        amount: { type: "number", description: "How much of the 'from' token to sell, in whole tokens (for example 2.5 SOL)" },
        slippageBps: { type: "number", description: "Slippage for the Jupiter quote in basis points. Default 50." },
        warnBps: { type: "number", description: "Warn when the quote is this many basis points worse than market. Default 100 (1%)." },
        blockBps: { type: "number", description: "Block when the quote is this many basis points worse than market. Default 300 (3%)." },
      },
      required: ["from", "to", "amount"],
    },
  },
  {
    name: "token_safety",
    description:
      "Coingecko on-chain facts about one Solana token before an agent buys it: price, DEX liquidity, 24h volume, market cap, and whether its creator can still mint or freeze, or it is flagged as a honeypot.",
    inputSchema: {
      type: "object",
      properties: { token: { type: "string", description: "Solana mint address or a common symbol" } },
      required: ["token"],
    },
  },
];

export function makeServer({ getJson, cg } = {}) {
  const base = cg ?? coingeckoBase({ apiKey: process.env.COINGECKO_API_KEY, plan: process.env.COINGECKO_PLAN });
  const get = getJson ?? makeGetJson(globalThis.fetch, (u) => (u.startsWith(base.base) ? base.headers : { accept: "application/json" }));

  async function callTool(name, args = {}) {
    if (name === "check_swap") {
      const policy = {};
      if (args.warnBps != null) policy.warnBps = Number(args.warnBps);
      if (args.blockBps != null) policy.blockBps = Number(args.blockBps);
      const r = await checkSwap({ from: args.from, to: args.to, amount: args.amount, slippageBps: args.slippageBps, policy }, { getJson: get, cg: base });
      return r;
    }
    if (name === "token_safety") {
      const mint = resolveMint(args.token);
      const [t, i] = await Promise.all([
        get(`${base.base}networks/solana/tokens/multi/${mint}`),
        get(`${base.base}networks/solana/tokens/${mint}/info`).catch(() => null),
      ]);
      const tok = parseTokens(t).get(mint);
      if (!tok) throw new Error(`Coingecko has no on-chain data for ${mint} on Solana.`);
      const safety = parseInfo(i);
      const flags = [];
      if (safety?.honeypot) flags.push("flagged as a honeypot");
      if (safety?.freezeAuthority) flags.push("creator can freeze balances");
      if (safety?.mintAuthority) flags.push("creator can mint more");
      return {
        ...tok,
        safety,
        summary: `${tok.symbol}: ${usd(tok.priceUsd)}, ${usd(tok.liqUsd)} DEX liquidity on Solana, ${usd(tok.volume24hUsd)} traded in 24h. ${flags.length ? "Watch out: " + flags.join(", ") + "." : "No mint, freeze or honeypot flags."}`,
        source: `${base.base}networks/solana/tokens/${mint}`,
      };
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  /** One JSON-RPC message in, one out (or null for notifications). */
  async function handle(msg) {
    const { id, method, params } = msg ?? {};
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const error = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    if (id === undefined) return null; // notification
    try {
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "swap-guard", version: "1.0.0" },
            instructions: "Call check_swap before every Solana swap. Never sign when the verdict is 'block'.",
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          try {
            const out = await callTool(params?.name, params?.arguments);
            const text = out.summary ? `${out.summary}\n\n${JSON.stringify(out, null, 2)}` : JSON.stringify(out, null, 2);
            return reply({ content: [{ type: "text", text }], structuredContent: out, isError: false });
          } catch (e) {
            return reply({ content: [{ type: "text", text: `Swap Guard could not finish the check: ${e.message}` }], isError: true });
          }
        }
        default:
          return error(-32601, `Method not found: ${method}`);
      }
    } catch (e) {
      return error(-32603, e.message);
    }
  }

  return { handle, callTool };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = makeServer();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const out = await server.handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}
