// The web page: the same checkSwap() the MCP server runs, straight from the
// browser with Coingecko's keyless on-chain API and Jupiter's keyless quote API.
import { checkSwap } from "./check.js";
import { KNOWN, usd } from "./guard.js";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The keyless Coingecko on-chain API allows a few calls a minute and its 429
// has no CORS header, so the browser sees a failed fetch. Retry those.
async function getJson(url) {
  const waits = [3000, 8000, 15000];
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { accept: "application/json" } });
      if (r.status === 400 && url.includes("jup.ag")) throw Object.assign(new Error(`${new URL(url).host} answered 400.`), { final: true });
      if (r.ok) return r.json();
      if (r.status !== 429 || i >= waits.length) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}.`), { final: true });
    } catch (e) {
      if (e.final || i >= waits.length) throw e;
    }
    status(`Waiting for the free data source (busy)… try ${i + 2} of ${waits.length + 1}`);
    await sleep(waits[i]);
  }
}

function status(text) {
  $("out").hidden = false;
  $("verdict").className = "verdict busy";
  $("verdict").textContent = text;
}

function el(tag, attrs = {}, kids = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === "text" ? (e.textContent = v) : e.setAttribute(k, v);
  for (const k of kids) e.append(k);
  return e;
}

const amt = (x) => (x == null ? "n/a" : x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : x.toPrecision(6).replace(/\.?0+$/, ""));

function render(r) {
  const head = { go: "Go", warn: "Warn", block: "Block" }[r.verdict];
  const v = $("verdict");
  v.className = `verdict ${r.verdict}`;
  v.replaceChildren(el("span", { class: "badge", text: head }), el("span", { text: r.summary.split(". ")[0] + "." }));

  $("reasons").replaceChildren(...r.reasons.map((x) => el("li", { class: x.level, text: x.text })));

  const n = r.numbers;
  const rows = [];
  if (n.inUsd != null) {
    rows.push(["You sell", `${amt(r.input.amount)} ${r.input.symbol} (${usd(n.inUsd)} at ${usd(n.inPriceUsd)})`]);
    rows.push(["Jupiter quote", `${amt(n.quotedOut)} ${r.output.symbol} (${usd(n.outUsd)})`]);
    rows.push(["Fair at market", `${amt(n.fairOut)} ${r.output.symbol} at ${usd(n.outPriceUsd)}`]);
    rows.push(["Quote vs market", `${n.gapPct > 0 ? "−" : "+"}${Math.abs(n.gapPct).toFixed(2)}%`]);
    if (n.jupiterImpactPct != null) rows.push(["Jupiter price impact", `${n.jupiterImpactPct.toFixed(2)}%`]);
    if (n.outLiquidityUsd != null) rows.push([`${r.output.symbol} DEX liquidity`, `${usd(n.outLiquidityUsd)} (this trade is ${(n.shareOfLiquidity * 100).toFixed(2)}%)`]);
    if (n.route?.length) rows.push(["Route", `${n.route.join(" › ")} (${n.hops} hop${n.hops === 1 ? "" : "s"})`]);
  }
  const s = r.output.safety;
  if (s) rows.push([`${r.output.symbol} flags`, [s.mintAuthority ? "can mint more" : "no mint authority", s.freezeAuthority ? "can freeze" : "no freeze authority", s.honeypot ? "honeypot" : "not a honeypot"].join(", ")]);
  $("nums").replaceChildren(...rows.map(([k, v]) => el("tr", {}, [el("th", { text: k }), el("td", { text: v })])));

  const t = new Date(r.checkedAt);
  $("sources").replaceChildren(
    `Checked ${t.toLocaleTimeString()} with `,
    el("a", { href: r.sources.coingeckoTokens, target: "_blank", rel: "noopener", text: "Coingecko prices" }), ", ",
    el("a", { href: r.sources.coingeckoInfo, target: "_blank", rel: "noopener", text: "Coingecko token info" }), " and ",
    el("a", { href: r.sources.jupiterQuote, target: "_blank", rel: "noopener", text: "Jupiter's quote" }), ".",
  );
}

async function run() {
  const btn = $("go");
  btn.disabled = true;
  $("reasons").replaceChildren();
  $("nums").replaceChildren();
  $("sources").replaceChildren();
  status("Checking Jupiter's quote against Coingecko…");
  try {
    const pct = (id) => Math.round(Number($(id).value) * 100);
    const r = await checkSwap(
      { from: $("from").value, to: $("to").value, amount: $("amount").value, policy: { warnBps: pct("warn"), blockBps: pct("block") } },
      { getJson },
    );
    render(r);
    history.replaceState(null, "", `?amount=${encodeURIComponent($("amount").value)}&from=${encodeURIComponent($("from").value)}&to=${encodeURIComponent($("to").value)}`);
  } catch (e) {
    $("verdict").className = "verdict error";
    $("verdict").textContent = `Couldn't finish the check: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

$("known").replaceChildren(...Object.keys(KNOWN).filter((k) => k !== "WSOL").map((k) => el("option", { value: k })));
$("go").addEventListener("click", run);
for (const id of ["amount", "from", "to"]) $(id).addEventListener("keydown", (e) => e.key === "Enter" && run());
for (const b of document.querySelectorAll("[data-p]")) {
  b.addEventListener("click", () => {
    const [a, f, t] = b.dataset.p.split(",");
    $("amount").value = a;
    $("from").value = f;
    $("to").value = t;
    run();
  });
}
const q = new URLSearchParams(location.search);
if (q.get("from") && q.get("to") && q.get("amount")) {
  $("amount").value = q.get("amount");
  $("from").value = q.get("from");
  $("to").value = q.get("to");
  run();
}
