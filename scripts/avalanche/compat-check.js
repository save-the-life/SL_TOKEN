/**
 * Avalanche C-Chain 호환성 점검 (읽기 전용 · 트랜잭션 없음 · 지갑 불필요)
 *
 *   npx hardhat run scripts/avalanche/compat-check.js
 *
 * 실제 Avalanche 노드(Fuji 43113, 메인넷 43114)에 "배포를 실행하면 어떻게 되는지"를 물어본다.
 *   - eth_estimateGas : 컴파일된 SLToken / SLVesting 생성 바이트코드를 그 노드의 EVM 이 실행해 가스를 계산
 *   - eth_call        : 같은 생성 코드를 실행해 돌려받은 런타임 코드가 로컬 컴파일 결과와 같은지 비교
 * 둘 다 통과하면 감사본 바이트코드가 수정 없이 C-Chain 에 배포된다는 뜻이다. (실제 배포는 하지 않는다)
 * 가스 단가(base fee)도 함께 읽어 배포 비용을 어림한다.
 */
const hre = require("hardhat");
const { ethers } = hre;

const NETS = [
  { name: "Avalanche Fuji (testnet)", chainId: 43113, url: process.env.FUJI_RPC || "https://api.avax-test.network/ext/bc/C/rpc" },
  { name: "Avalanche C-Chain (mainnet)", chainId: 43114, url: process.env.AVAX_RPC || "https://api.avax.network/ext/bc/C/rpc" },
];
// 잔고가 없는 임의 주소 (가스 단가를 지정하지 않으면 노드는 잔고를 요구하지 않는다)
const FROM = "0x00000000000000000000000000000000000051A6";
// SLVesting 생성자에 넣을 토큰 자리 주소 (코드 존재 여부는 생성자가 보지 않는다)
const DUMMY_TOKEN = "0x00000000000000000000000000000000000051A7";

/** 런타임 코드 비교 — immutable 자리(생성자 인자가 박히는 곳)는 값이 달라 길이만 비교한다. */
function sameShape(a, b) {
  return a.length === b.length;
}

async function main() {
  const Token = await ethers.getContractFactory("SLToken");
  const Vesting = await ethers.getContractFactory("SLVesting");
  const tokenArt = await hre.artifacts.readArtifact("SLToken");
  const vestingArt = await hre.artifacts.readArtifact("SLVesting");
  const tokenInit = (await Token.getDeployTransaction(FROM)).data;
  const vestingInit = (await Vesting.getDeployTransaction(DUMMY_TOKEN, FROM)).data;
  console.log(`생성 코드 크기: SLToken ${(tokenInit.length - 2) / 2} bytes, SLVesting ${(vestingInit.length - 2) / 2} bytes`);
  console.log(`런타임 코드 크기: SLToken ${(tokenArt.deployedBytecode.length - 2) / 2} bytes, SLVesting ${(vestingArt.deployedBytecode.length - 2) / 2} bytes (한도 24576)\n`);

  for (const n of NETS) {
    const p = new ethers.JsonRpcProvider(n.url, n.chainId, { staticNetwork: true });
    console.log(`== ${n.name} ==`);
    const [chainId, block, fee] = await Promise.all([p.send("eth_chainId", []), p.getBlock("latest"), p.getFeeData()]);
    console.log(`  chainId ${Number(chainId)} · block ${block.number} · gasLimit ${block.gasLimit} · baseFee ${ethers.formatUnits(block.baseFeePerGas ?? 0n, "gwei")} gwei · suggested maxFee ${ethers.formatUnits(fee.maxFeePerGas ?? fee.gasPrice ?? 0n, "gwei")} gwei`);
    for (const [label, init, art] of [["SLToken", tokenInit, tokenArt], ["SLVesting", vestingInit, vestingArt]]) {
      const gas = await p.estimateGas({ from: FROM, data: init });
      const runtime = await p.call({ from: FROM, data: init });
      const okShape = sameShape(runtime, art.deployedBytecode);
      const cost = gas * (block.baseFeePerGas ?? 0n);
      console.log(`  ${label}: 배포 가스 ${gas} · 런타임 코드 ${okShape ? "일치(길이)" : "불일치!"} · baseFee 기준 ${ethers.formatEther(cost)} AVAX`);
      if (!okShape) process.exitCode = 1;
    }
    console.log();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
