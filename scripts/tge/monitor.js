/**
 * 모니터링 봇 최소판 — 풀 가격·±2% 심도·대량 이동(공급의 ALERT_BPS 이상 단일 전송)·타임락 작업을 주기적으로 기록/알림.
 *
 *   INTERVAL_MS=30000 ALERT_BPS=50 npx hardhat run scripts/tge/monitor.js --network <net>
 *
 *   - TG_BOT_TOKEN / TG_CHAT_ID 가 있으면 텔레그램으로도 보낸다(없으면 콘솔만).
 *   - RUN_SECONDS 를 주면 그 시간 뒤 종료(테스트용). 기본은 Ctrl+C 까지.
 *   - 로그: deployments/<network>.monitor.log (JSON lines)
 *   - 타임락 감시: deployments/<network>.timelock.json 의 주소(또는 TIMELOCK_ADDR)에서 나오는 이벤트를 전부 알린다.
 *     새 작업 예약(CallScheduled)·실행·취소·지연 변경·역할 변경. 예약 대상이 LP 페어나 SL 토큰이면 ⚠️ 로 표시한다.
 *     LP 락은 "48시간 지연의 새 전송 예약"으로 조기 인출이 가능하므로, 이 알림이 48시간 대기의 실질적인 방어선이다.
 */
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const path = require("path");
const L = require("./lib");

function outGivenIn(amtIn, rIn, rOut, feeBps) {
  const inWithFee = amtIn * BigInt(10000 - feeBps);
  return (inWithFee * rOut) / (rIn * 10000n + inWithFee);
}
function depthFor(rIn, rOut, feeBps, ratio) {
  let lo = 0n, hi = rIn;
  const p0 = Number(rIn) / Number(rOut);
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2n;
    const out = outGivenIn(mid, rIn, rOut, feeBps);
    const p1 = Number(rIn + mid) / Number(rOut - out);
    if (p1 / p0 < ratio) lo = mid; else hi = mid;
  }
  return hi;
}

async function notify(text) {
  console.log("🔔", text);
  const { TG_BOT_TOKEN, TG_CHAT_ID } = process.env;
  if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: TG_CHAT_ID, text }),
    });
  } catch (e) {
    console.log("   (텔레그램 전송 실패:", e.message, ")");
  }
}

const TIMELOCK_EVENTS = [
  "event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)",
  "event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)",
  "event CallSalt(bytes32 indexed id, bytes32 salt)",
  "event Cancelled(bytes32 indexed id)",
  "event MinDelayChange(uint256 oldDuration, uint256 newDuration)",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
];
const CALL_SIGS = [
  "function transfer(address to, uint256 amount)",
  "function approve(address spender, uint256 amount)",
  "function updateBeneficiary(bytes32 id, address newBeneficiary)",
  "function amendSchedule(bytes32 id, uint64 start, uint64 cliffSeconds, uint64 durationSeconds, uint16 tgeBps)",
  "function createSchedule(bytes32 id, address beneficiary, uint256 total, uint64 start, uint64 cliffSeconds, uint64 durationSeconds, uint16 tgeBps)",
  "function sweep(address t, address to)",
  "function transferOwnership(address newOwner)",
  "function updateDelay(uint256 newDelay)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
];
const callIface = new ethers.Interface(CALL_SIGS);
/** 예약된 호출을 사람이 읽을 수 있게: "transfer(0x..., 1000)" — 모르는 함수면 selector 만 */
function describeCall(data) {
  try {
    const p = callIface.parseTransaction({ data });
    if (p) return `${p.name}(${p.args.map((a) => a.toString()).join(", ")})`;
  } catch {}
  return `selector ${String(data).slice(0, 10)}`;
}

async function main() {
  const dex = await L.resolveDex();
  const tokenAddr = L.tokenAddress();
  const provider = ethers.provider;
  const token = new ethers.Contract(tokenAddr, L.ERC20_ABI, provider);
  const usdt = new ethers.Contract(dex.usdt, L.ERC20_ABI, provider);
  const usdtDec = Number(await usdt.decimals());
  const interval = Number(process.env.INTERVAL_MS || 30000);
  const alertBps = BigInt(process.env.ALERT_BPS || 50);
  const runSecs = Number(process.env.RUN_SECONDS || 0);
  const logFile = path.join(__dirname, "..", "..", "deployments", `${hre.network.name}.monitor.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });

  // 타임락 감시 대상과, 예약 대상이 무엇인지 알려 줄 이름표
  const tlAddr = process.env.TIMELOCK_ADDR || L.loadJson(L.files.timelock(), {}).timelock || "";
  const tlIface = new ethers.Interface(TIMELOCK_EVENTS);
  const dexFile = L.loadJson(L.files.dex(), {});
  const depFile = L.loadJson(L.files.deploy(), {});
  const labels = {};
  if (dexFile.pair) labels[dexFile.pair.toLowerCase()] = "LP 페어";
  labels[tokenAddr.toLowerCase()] = "SL 토큰";
  if (depFile.vesting) labels[depFile.vesting.toLowerCase()] = "SLVesting";
  if (tlAddr) labels[tlAddr.toLowerCase()] = "타임락 자신";
  const sensitive = new Set([dexFile.pair, tokenAddr].filter(Boolean).map((a) => a.toLowerCase()));

  const supply = await token.totalSupply();
  const threshold = (supply * alertBps) / 10000n;
  let lastBlock = await provider.getBlockNumber();
  let lastPrice = null;
  const started = Date.now();
  console.log(`MONITOR — ${dex.name}  token ${tokenAddr}  interval ${interval}ms  대량 이동 기준 ${L.fmt(threshold)} SL (${Number(alertBps) / 100}% of supply)`);
  console.log(tlAddr ? `  타임락 감시: ${tlAddr}` : "  타임락 감시: 꺼짐 (timelock.json 없음 — TIMELOCK_ADDR 로 지정 가능)");
  await notify(`[SL monitor] 시작 ${dex.name} token ${tokenAddr}`);

  const tick = async () => {
    const info = await L.pairInfo(dex, tokenAddr, provider);
    const now = new Date().toISOString();
    const rec = { t: now, block: await provider.getBlockNumber() };
    if (info.exists && info.rSL > 0n) {
      const price = L.priceOf(info.rSL, info.rUSDT, usdtDec);
      const up = depthFor(info.rUSDT, info.rSL, dex.feeBps, 1.02);
      const down = depthFor(info.rSL, info.rUSDT, dex.feeBps, 1.02);
      Object.assign(rec, { price, rSL: info.rSL.toString(), rUSDT: info.rUSDT.toString(), depthUpUsdt: up.toString(), depthDownSl: down.toString() });
      console.log(`${now}  price ${price.toPrecision(6)}  +2% ${L.fmt(up, usdtDec)} USDT  −2% ${L.fmt(down)} SL  reserves ${L.fmt(info.rSL)} SL / ${L.fmt(info.rUSDT, usdtDec)} USDT`);
      if (lastPrice !== null && Math.abs(price / lastPrice - 1) >= 0.05) {
        await notify(`[SL monitor] 가격 급변 ${lastPrice.toPrecision(6)} → ${price.toPrecision(6)} (${((price / lastPrice - 1) * 100).toFixed(1)}%)`);
      }
      lastPrice = price;
    } else {
      console.log(`${now}  페어 없음/빈 페어`);
    }
    // 대량 이동 — 공개 RPC 는 eth_getLogs 범위·횟수를 제한하므로 최대 50블록씩, 실패해도 봇은 죽지 않는다
    const cur = rec.block;
    if (cur > lastBlock) {
      const to = Math.min(cur, lastBlock + 50);
      try {
        const evs = await token.queryFilter(token.filters.Transfer(), lastBlock + 1, to);
        for (const ev of evs) {
          const v = ev.args.value;
          if (v >= threshold) {
            await notify(`[SL monitor] 대량 이동 ${L.fmt(v)} SL  ${ev.args.from} → ${ev.args.to}  tx ${ev.transactionHash}`);
            rec.alerts = (rec.alerts || []).concat(ev.transactionHash);
          }
        }
        if (tlAddr) {
          const tlLogs = await provider.getLogs({ address: tlAddr, fromBlock: lastBlock + 1, toBlock: to });
          for (const log of tlLogs) {
            let p = null;
            try {
              p = tlIface.parseLog(log);
            } catch {}
            if (!p || p.name === "CallSalt") continue;
            let text;
            if (p.name === "CallScheduled") {
              const t = p.args.target.toLowerCase();
              const hours = Number(p.args.delay) / 3600;
              text = `${sensitive.has(t) ? "⚠️ " : ""}타임락 새 예약: ${labels[t] || "대상"} ${p.args.target} ← ${describeCall(p.args.data)} · ${hours}시간 뒤 실행 가능 · op ${p.args.id}`;
            } else if (p.name === "CallExecuted") {
              const t = p.args.target.toLowerCase();
              text = `타임락 실행됨: ${labels[t] || "대상"} ${p.args.target} ← ${describeCall(p.args.data)} · op ${p.args.id}`;
            } else if (p.name === "Cancelled") {
              text = `타임락 예약 취소: op ${p.args.id}`;
            } else if (p.name === "MinDelayChange") {
              text = `⚠️ 타임락 최소 지연 변경: ${Number(p.args.oldDuration) / 3600}h → ${Number(p.args.newDuration) / 3600}h`;
            } else {
              text = `⚠️ 타임락 역할 변경(${p.name}): ${p.args.account} · role ${p.args.role}`;
            }
            await notify(`[SL monitor] ${text}  tx ${log.transactionHash}`);
            rec.timelock = (rec.timelock || []).concat({ event: p.name, tx: log.transactionHash });
          }
        }
        lastBlock = to;
      } catch (e) {
        rec.logError = (e.shortMessage || e.message || "").slice(0, 80);
        console.log(`   (getLogs ${lastBlock + 1}-${to} 실패: ${rec.logError} — 다음 주기에 재시도)`);
        if (cur - lastBlock > 500) lastBlock = cur - 50; // 너무 뒤처지면 최근 구간만 본다
      }
    }
    fs.appendFileSync(logFile, JSON.stringify(rec) + "\n");
  };

  try {
    await tick();
  } catch (e) {
    console.log("첫 tick 오류:", e.message);
  }
  await new Promise((resolve) => {
    const h = setInterval(async () => {
      try {
        await tick();
      } catch (e) {
        console.log("tick 오류:", e.message);
      }
      if (runSecs && Date.now() - started >= runSecs * 1000) {
        clearInterval(h);
        resolve();
      }
    }, interval);
  });
  console.log("종료 (RUN_SECONDS)");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
