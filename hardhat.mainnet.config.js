/**
 * 메인넷 전용 설정 — 이 파일을 --config 로 명시했을 때만 메인넷에 닿는다.
 *
 *   LEDGER_ADDRESS=0x<배포 지갑 주소> \
 *     npx hardhat --config hardhat.mainnet.config.js run scripts/preflight.js --network avalancheMainnet
 *
 * 원칙
 *   - 개인키를 받지 않는다. .env 의 PRIVATE_KEY 는 이 파일에서 쓰지 않는다.
 *   - 서명은 하드웨어 지갑(Ledger)으로만 한다. LEDGER_ADDRESS 가 있으면 @nomicfoundation/hardhat-ledger 를 불러온다
 *     (미설치면 설치 안내와 함께 멈춘다:  npm i -D @nomicfoundation/hardhat-ledger).
 *   - LEDGER_ADDRESS 가 없으면 서명자가 없는 읽기 전용이다 (scripts/verify.js 같은 조회만 가능).
 *   - 컴파일 설정은 hardhat.config.js 것을 그대로 쓴다. 바이트코드가 감사·리허설 때와 같아야 하기 때문이다.
 *   - 이 파일이 로드되면 SL_MAINNET_CONFIG=1 이 되고, scripts/guards.js 가 이를 보고 메인넷 체인을 허용한다.
 *     메인넷 체인에서는 엄격 모드가 항상 켜진다 (빈 지갑·EOA 지갑·TGE_TIMESTAMP/VESTING_OWNER 미지정이면 배포 거부).
 *
 * 체인은 아직 확정되지 않아 후보 둘을 모두 둔다. 확정되면 쓰지 않는 쪽을 지운다.
 */
const base = require("./hardhat.config.js"); // 플러그인(toolbox)·dotenv 로드 + solidity 설정 재사용

process.env.SL_MAINNET_CONFIG = "1";

const LEDGER_ADDRESS = (process.env.LEDGER_ADDRESS || "").trim();
const signer = {};
if (LEDGER_ADDRESS) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(LEDGER_ADDRESS)) throw new Error("LEDGER_ADDRESS 주소 형식 오류");
  try {
    require("@nomicfoundation/hardhat-ledger");
  } catch (e) {
    throw new Error("LEDGER_ADDRESS 가 지정됐지만 @nomicfoundation/hardhat-ledger 가 없습니다 — npm i -D @nomicfoundation/hardhat-ledger");
  }
  signer.ledgerAccounts = [LEDGER_ADDRESS];
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: base.solidity,
  networks: {
    // opBNB 메인넷 (백서 v2.4 공시 체인)
    opbnbMainnet: {
      url: process.env.OPBNB_MAINNET_RPC || "https://opbnb-mainnet-rpc.bnbchain.org",
      chainId: 204,
      accounts: [],
      ...signer,
    },
    // Avalanche C-Chain 메인넷 (2026-12 검토 중)
    avalancheMainnet: {
      url: process.env.AVAX_RPC || "https://api.avax.network/ext/bc/C/rpc",
      chainId: 43114,
      accounts: [],
      ...signer,
    },
  },
};
