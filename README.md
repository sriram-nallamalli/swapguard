# Swap Guard

**A price check an AI agent runs before it swaps on Solana.**

Trading agents call Jupiter, get a quote, and send it. Nobody asks whether the quote is any good. On Solana's long tail it often isn't: a thin pool, a stale route or a token whose creator can still freeze your balance can cost an agent far more than the slippage setting suggests.

Swap Guard takes a planned swap, compares Jupiter's quote with Coingecko's on-chain market price, checks the output token's DEX liquidity and safety flags, and answers with one word:

- **go:** the quote is within 1% of market and nothing else looks wrong.
- **warn:** the quote is 1–3% worse than market, the trade is over 2% of the token's liquidity, the token can still be minted, or the quote looks too good (stale prices).
- **block:** the quote is 3% or more worse than market, there is no route, liquidity is under $10,000, the token is flagged as a honeypot, or its creator can freeze holders' tokens.

Each answer comes with plain reasons and the numbers behind them, so the agent (or the person watching it) can see why.

Track: **AI Agents** (Long Tail hackathon by Coingecko API and Superteam). It builds the track's own idea, a price check for agent trades. Built from 13 Dec 2026.

Live page: https://sriram-nallamalli.github.io/swapguard/
Demo video (69 seconds): https://sriram-nallamalli.github.io/swapguard/docs/demo.mp4

## Three ways to use it

### 1. As an MCP server (Claude, Cursor, any MCP client)

```json
{
  "mcpServers": {
    "swap-guard": {
      "command": "node",
      "args": ["/path/to/swapguard/mcp.js"],
      "env": { "COINGECKO_API_KEY": "optional" }
    }
  }
}
```

Tools:

| Tool | What it does |
| --- | --- |
| `check_swap` | `{from, to, amount, slippageBps?, warnBps?, blockBps?}` → verdict, summary, reasons, numbers, sources |
| `token_safety` | `{token}` → price, liquidity, 24h volume, market cap, mint and freeze authority, honeypot flag |

The agent calls `check_swap` before every swap and only sends the transaction on `go`. On `warn` it can shrink the order or ask its owner.

### 2. From the command line

```bash
node cli.js 2 SOL USDC
node cli.js 25000 USDC BONK --block 200
node cli.js 500 USDC <mint address> --json
```

Exit code 0 means go, 1 warn, 2 block, 3 error, so a shell script or agent loop can branch on it.

### 3. In the browser

Open the live page, type an amount and two tokens, or press one of the examples. The page calls Coingecko and Jupiter straight from your browser; no key and no server.

Live checks on 13 Dec 2026:

| Swap | Verdict | Why |
| --- | --- | --- |
| 2 SOL to USDC | go | Quote within 0.2% of market, USDC has $293M of DEX liquidity |
| $25,000 USDC to Bonk | warn | Quote 1.29% below market on a 4-hop route through $1.26M of liquidity |
| $20,000 USDC to WOJAK | block | Quote 17.6% below market, Jupiter reports 18% price impact, trade is 9.4% of liquidity |

![Go: 2 SOL to USDC](docs/screenshot-go.png)
![Warn: $25,000 into Bonk](docs/screenshot-warn.png)
![Block: $20,000 into WOJAK](docs/screenshot-block.png)

## How Coingecko API is used

Two Coingecko on-chain calls per check:

| Endpoint | What Swap Guard takes from it |
| --- | --- |
| `GET /onchain/networks/solana/tokens/multi/{in},{out}` | USD price of both tokens (the market price to compare the quote with), `total_reserve_in_usd` (the output token's DEX liquidity), 24h volume, market cap and FDV |
| `GET /onchain/networks/solana/tokens/{out}/info` | `mint_authority`, `freeze_authority`, `is_honeypot` and GT score of the token being bought |

With `COINGECKO_API_KEY` set, calls go to the Coingecko API (`pro-api.coingecko.com`, or `api.coingecko.com` with `COINGECKO_PLAN=demo`) with the key in a header. Without a key they go to GeckoTerminal's free public API, which serves the same Coingecko on-chain data at a lower rate limit. The browser page always uses the free path, so no key is ever exposed.

"Data by CoinGecko" is shown under each result and in the footer.

## How Solana is used

- **Routing:** Jupiter's Swap API v1 `/quote` (`lite-api.jup.ag`) for the exact amount, `ExactIn`, with intermediate tokens restricted to liquid ones. Quote only: Swap Guard never signs or sends anything.
- **Tokens:** any SPL or Token-2022 mint address, plus short names for SOL, USDC, USDT, JUP, BONK, WIF, JitoSOL, mSOL and PYUSD.
- **Token safety:** mint and freeze authority are Solana token-program settings; a token whose freeze authority is still set can have holders' balances frozen.

## The check

```
input value  = amount × Coingecko price of input token
output value = Jupiter outAmount × Coingecko price of output token
gap          = (input value − output value) / input value
share        = input value / output token's DEX liquidity
```

| Condition | Result |
| --- | --- |
| No Jupiter route, or no Coingecko price | block |
| gap ≥ 3%, or Jupiter's own price impact ≥ 3% | block |
| Output token liquidity < $10,000 | block |
| Honeypot flag, or freeze authority set (except USDC, USDT, PYUSD, JitoSOL and mSOL, whose issuers keep it on purpose) | block |
| gap ≥ 1% | warn |
| gap ≤ −5% (quote far better than market, so one price is stale) | warn |
| share > 2% of liquidity | warn |
| Mint authority set (same exceptions) | warn |

Every threshold can be changed per call (`warnBps`, `blockBps`) or in `DEFAULT_POLICY` in `src/guard.js`.

## Run it

Needs Node 20 or later. No dependencies.

```bash
git clone https://github.com/sriram-nallamalli/swapguard
cd swapguard
cp .env.example .env     # optional: add a Coingecko key
npm test                 # 24 tests, offline, using recorded API responses
node cli.js 2 SOL USDC   # live check
npx serve .              # or any static server, then open http://localhost:3000
```

## Files

| Path | What it is |
| --- | --- |
| `src/guard.js` | The rules: parsing Coingecko and Jupiter responses and deciding go, warn or block. No network. |
| `src/check.js` | Builds the three requests and runs a check. Network access is injected, so tests run offline. |
| `mcp.js` | MCP server over stdio (JSON-RPC 2.0). |
| `cli.js` | Command line. |
| `index.html`, `src/app.js`, `styles.css` | The web page. |
| `test/` | Node's built-in test runner, with recorded API responses. |

## Limits

- Coingecko's on-chain price is itself a pool price, so for a token with one thin pool the market price and the quote can be wrong together. The liquidity check is there to catch that case.
- The check is a snapshot. Agents should run it right before sending, not minutes earlier.
- Swap Guard says whether a quote is fair. It does not say whether a token is a good buy.

## License

MIT
