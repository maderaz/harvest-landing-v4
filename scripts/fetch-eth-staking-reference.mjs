#!/usr/bin/env node
// ETH staking reference rate for /eth: Lido stETH APR, read on-chain.
//
// Each run reads two values from the latest Ethereum state, a plain eth_call
// that every public RPC serves:
//
//   stETH.getPooledEthByShares(1e27)            ETH per share, after Lido's fee
//   AccountingOracle.getLastProcessingRefSlot() reference slot of the last
//                                               oracle report
//
// and keeps the reading in data/eth-staking-reference.json. When a later run
// sees a newer reference slot, the change in ETH per share between the two
// readings, annualised over the time between their reference slots, is the
// APR stETH holders received over that interval: Lido's documented APR
// formula, with timeElapsed taken from the slots as Lido does. The mean of the
// last 7 intervals is the figure /eth quotes.
//
// Writes only when a new report landed, so the workflow's commit guard stays
// quiet otherwise. An APR outside a sane band leaves the file untouched and
// exits non-zero.
//
//   node scripts/fetch-eth-staking-reference.mjs

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const OUT = join(process.cwd(), "data", "eth-staking-reference.json");

const STETH = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84";
const ACCOUNTING_ORACLE = "0x852deD011285fe67063a08005c71a85690503Cee";
// getPooledEthByShares(uint256), getLastProcessingRefSlot()
const SEL_POOLED_ETH_BY_SHARES = "0x7a28fb88";
const SEL_LAST_REF_SLOT = "0x3584d59c";
// Beacon chain genesis; a slot is 12 seconds.
const BEACON_GENESIS = 1606824023;

const RPCS = (process.env.RPC_ETHEREUM ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .concat([
    "https://ethereum-rpc.publicnode.com",
    "https://eth.drpc.org",
    "https://1rpc.io/eth",
    "https://eth.merkle.io",
    "https://rpc.mevblocker.io",
  ]);

const SECONDS_PER_YEAR = 365n * 24n * 3600n;
const WINDOW = 7;
const E27 = 10n ** 27n;

async function rpc(method, params) {
  const errors = [];
  for (const url of RPCS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status}, not JSON`);
      }
      if (j.error) throw new Error(j.error.message);
      if (typeof j.result !== "string") throw new Error("no result");
      return j.result;
    } catch (e) {
      errors.push(`${url}: ${e.message}`);
    }
  }
  throw new Error(`${method} failed on every RPC:\n  ${errors.join("\n  ")}`);
}

const call = async (to, data, blockTag) => {
  const out = await rpc("eth_call", [{ to, data }, blockTag]);
  if (!/^0x[0-9a-f]{64}/i.test(out)) throw new Error(`eth_call ${to} returned ${out}`);
  return BigInt(out.slice(0, 66));
};

// Read both values at one block, a few behind the tip, so they describe the
// same state and a reorg at the tip cannot split them.
const tip = parseInt(await rpc("eth_blockNumber", []), 16);
const block = tip - 3;
const tag = "0x" + block.toString(16);
const shareArg = E27.toString(16).padStart(64, "0");
const [rate, refSlot] = await Promise.all([
  call(STETH, SEL_POOLED_ETH_BY_SHARES + shareArg, tag),
  call(ACCOUNTING_ORACLE, SEL_LAST_REF_SLOT, tag),
]);
const reportTimestamp = BEACON_GENESIS + Number(refSlot) * 12;
const reading = { block, refSlot: Number(refSlot), reportTimestamp, ethPerShareE27: rate.toString() };

const iso = (s) => new Date(s * 1000).toISOString();
const round = (n) => Math.round(n * 10_000) / 10_000;
const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf-8")) : {};
const last = prev.lastReading;

if (last && reading.refSlot <= last.refSlot) {
  console.log(`[staking] no new Lido report since ${iso(last.reportTimestamp)}; unchanged.`);
  process.exit(0);
}

const reports = Array.isArray(prev.reports) ? [...prev.reports] : [];
if (last) {
  const prevRate = BigInt(last.ethPerShareE27);
  const timeElapsed = reading.reportTimestamp - last.reportTimestamp;
  // percent, 6 decimals
  const scaled = (SECONDS_PER_YEAR * (rate - prevRate) * 100_000_000n) / (prevRate * BigInt(timeElapsed));
  const apr = Number(scaled) / 1e6;
  if (!(apr > -5 && apr < 20)) {
    console.error(`[staking] ${apr}% APR between slots ${last.refSlot} and ${reading.refSlot} is outside the sane band; not writing.`);
    process.exit(1);
  }
  reports.push({
    reportTimestamp: reading.reportTimestamp,
    block,
    apr: round(apr),
    timeElapsed,
    reportIso: iso(reading.reportTimestamp),
  });
}

const window = reports.slice(-WINDOW);
const out = {
  name: "Lido stETH APR",
  source: "Lido stETH share rate and AccountingOracle reference slot, read from Ethereum mainnet state",
  contract: STETH,
  method:
    "Change in pooled ETH per stETH share between consecutive oracle reports, annualised over the time between their reference slots (Lido's documented APR formula). Net of Lido's fee.",
  aprAverage: window.length ? round(window.reduce((s, r) => s + r.apr, 0) / window.length) : prev.aprAverage,
  aprLatest: window.length ? window[window.length - 1].apr : prev.aprLatest,
  reportCount: window.length,
  fromIso: window.length ? window[0].reportIso ?? iso(window[0].reportTimestamp) : prev.fromIso,
  asOfIso: window.length ? window[window.length - 1].reportIso ?? iso(window[window.length - 1].reportTimestamp) : prev.asOfIso,
  reports: window,
  lastReading: reading,
};

writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
console.log(
  last
    ? `[staking] stETH APR ${out.aprAverage}% (mean of ${out.reportCount} reports to ${out.asOfIso}), latest ${out.aprLatest}%`
    : `[staking] first state reading stored at slot ${reading.refSlot} (${iso(reading.reportTimestamp)}); APR updates from the next report.`,
);
