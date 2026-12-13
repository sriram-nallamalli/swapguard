#!/usr/bin/env node
// Swap Guard from the command line:
//   node cli.js 2 SOL BONK
//   node cli.js 500 USDC <mint address> --block 200
// Exit code 0 = go, 1 = warn, 2 = block, 3 = error. Handy in scripts and agent loops.

import { checkSwap, coingeckoBase } from "./src/check.js";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args.splice(i, 2)[1]) : undefined;
};
const warnBps = flag("--warn");
const blockBps = flag("--block");
const json = args.includes("--json") && args.splice(args.indexOf("--json"), 1);
const [amount, from, to] = args;

if (!amount || !from || !to) {
  console.error("Usage: node cli.js <amount> <from> <to> [--warn bps] [--block bps] [--json]");
  process.exit(3);
}

try {
  const policy = {};
  if (warnBps != null) policy.warnBps = warnBps;
  if (blockBps != null) policy.blockBps = blockBps;
  const r = await checkSwap(
    { from, to, amount, policy },
    { cg: coingeckoBase({ apiKey: process.env.COINGECKO_API_KEY, plan: process.env.COINGECKO_PLAN }) },
  );
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(r.summary);
    for (const x of r.reasons) console.log(`  [${x.level}] ${x.text}`);
    if (r.numbers.route?.length) console.log(`  Route: ${r.numbers.route.join(" > ")}`);
  }
  process.exit({ go: 0, warn: 1, block: 2 }[r.verdict]);
} catch (e) {
  console.error(`Swap Guard could not finish the check: ${e.message}`);
  process.exit(3);
}
