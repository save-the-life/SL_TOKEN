/**
 * 포크 리허설 가스 집계 (읽기 전용)
 *
 *   FROM_BLOCK=<포크 시작 블록> npx hardhat run scripts/avalanche/gas-report.js --network localhost
 *
 * `hardhat node --fork <Fuji RPC>` 위에서 deploy-timelock.js → deploy-resumable.js 를 돌린 뒤 실행한다.
 * FROM_BLOCK 이후 블록의 모든 거래 가스를 합산하고, 실제 C-Chain 메인넷·Fuji 의 현재 base fee 로 비용을 환산한다.
 * (가스 "사용량"은 EVM 이 정하므로 체인이 달라도 같다. 달라지는 것은 가스 "단가"다.)
 */
const hre = require("hardhat");
const { ethers } = hre;

const PRICE_SOURCES = [
  { name: "Avalanche C-Chain 메인넷", url: process.env.AVAX_RPC || "https://api.avax.network/ext/bc/C/rpc", chainId: 43114, unit: "AVAX" },
  { name: "Avalanche Fuji", url: process.env.FUJI_RPC || "https://api.avax-test.network/ext/bc/C/rpc", chainId: 43113, unit: "AVAX" },
];

async function main() {
  const from = Number(process.env.FROM_BLOCK);
  if (!Number.isFinite(from)) throw new Error("FROM_BLOCK 을 지정하세요 (포크 시작 블록)");
  const latest = await ethers.provider.getBlockNumber();
  let total = 0n;
  let count = 0;
  const rows = [];
  for (let n = from + 1; n <= latest; n++) {
    const block = await ethers.provider.getBlock(n);
    for (const hash of block.transactions) {
      const r = await ethers.provider.getTransactionReceipt(hash);
      if (r.status !== 1) throw new Error(`실패한 거래: ${hash}`);
      total += r.gasUsed;
      count++;
      rows.push({ n: count, kind: r.contractAddress ? "배포" : "호출", gas: r.gasUsed });
    }
  }
  for (const r of rows) console.log(`  #${String(r.n).padStart(2)} ${r.kind}  ${r.gas.toString().padStart(9)} gas`);
  console.log(`\n거래 ${count}건 · 합계 ${total} gas`);

  for (const s of PRICE_SOURCES) {
    const p = new ethers.JsonRpcProvider(s.url, s.chainId, { staticNetwork: true });
    const block = await p.getBlock("latest");
    const base = block.baseFeePerGas ?? 0n;
    console.log(`  ${s.name}: base fee ${ethers.formatUnits(base, "gwei")} gwei → 약 ${ethers.formatEther(total * base)} ${s.unit} (base fee 2배 가정 시 ${ethers.formatEther(total * base * 2n)})`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
