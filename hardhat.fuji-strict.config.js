/**
 * Fuji 엄격 모드(여러 지갑) 리허설 전용 설정
 *
 *   MAINNET_STRICT=1 npx hardhat --config hardhat.fuji-strict.config.js run <script> --network avalancheFujiStrict
 *
 * hardhat.config.js 와 같은 설정에 네트워크 이름만 하나 더한다(avalancheFujiStrict).
 * 스크립트가 deployments/<네트워크 이름>.* 로 기록하므로, 1차 리허설 기록(avalancheFuji.*)을 덮어쓰지 않는다.
 *
 * 버킷 지갑은 config/allocations.js 를 고치지 않고 deployments/avalancheFujiStrict.wallets.json 에서 읽어 채운다.
 * (메인넷에서는 allocations.js 에 실제 Safe 주소를 직접 적는다. 이 파일은 테스트넷 리허설용이다.)
 */
const fs = require("fs");
const path = require("path");
const base = require("./hardhat.config");

const walletsFile = path.join(__dirname, "deployments", "avalancheFujiStrict.wallets.json");
if (fs.existsSync(walletsFile)) {
  const { safes } = JSON.parse(fs.readFileSync(walletsFile, "utf8"));
  const cfg = require("./config/allocations");
  for (const b of cfg.buckets) {
    if (b.type !== "burn" && safes[b.key]) b.wallet = safes[b.key];
  }
}

module.exports = {
  ...base,
  networks: {
    ...base.networks,
    avalancheFujiStrict: { ...base.networks.avalancheFuji },
  },
};
