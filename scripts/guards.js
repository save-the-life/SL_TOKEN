/**
 * 배포 전 안전 검사 (preflight.js · deploy-resumable.js · deploy.js 공용)
 *
 * 1) 메인넷 체인은 hardhat.mainnet.config.js 로 실행했을 때만 허용한다.
 * 2) direct 버킷 둘 이상이 같은 지갑을 쓰면 거부한다.
 *    deploy-resumable.js 는 "지갑 잔고 >= 버킷 수량이면 이미 보냄"으로 판단하므로, 같은 지갑을 두 버킷이 쓰면
 *    뒤 버킷이 앞 버킷 잔고만큼 덜 전송된다(예: PRESALE 2,000만 + LIQUIDITY 1.6억 → 1.6억만 도착).
 * 3) 엄격 모드(메인넷 체인이거나 MAINNET_STRICT=1): 아래가 하나라도 해당하면 거부한다.
 *    - 버킷 지갑이 비어 있음 / 주소 형식 오류 / 컨트랙트 지갑(Safe)이 아님
 *    - TGE_TIMESTAMP 미지정
 *    - VESTING_OWNER(타임락) 미지정 / 주소 형식 오류 / 코드 없음
 *    MAINNET_STRICT=1 은 테스트넷·포크에서 메인넷과 같은 조건으로 리허설할 때 쓴다.
 * 4) 타임락 배포(deploy-timelock.js): 엄격 모드에서는 TIMELOCK_PROPOSERS 미지정(기본값 = 배포자 단독),
 *    배포자·EOA 가 proposer/executor 인 구성, 48시간 미만 지연을 거부한다.
 */
const MAINNET_CHAIN_IDS = [56, 204, 43114]; // BSC · opBNB · Avalanche C-Chain

const isMainnet = (chainId) => MAINNET_CHAIN_IDS.includes(Number(chainId));
const strictMode = (chainId) => isMainnet(chainId) || process.env.MAINNET_STRICT === "1";
/** hardhat.mainnet.config.js 가 로드되면 이 값을 "1" 로 둔다. */
const mainnetConfigLoaded = () => process.env.SL_MAINNET_CONFIG === "1";

/**
 * 같은 지갑을 쓰는 direct 버킷 묶음을 찾는다.
 * 지갑이 비었거나 배포자 주소인 버킷은 전송 없이 배포자가 보유하므로 대상에서 뺀다.
 * @returns {{ wallet: string, keys: string[] }[]}
 */
function duplicateDirectWallets(cfg, deployerAddress) {
  const self = (deployerAddress || "").toLowerCase();
  const byWallet = new Map();
  for (const b of cfg.buckets) {
    if (b.type !== "direct" || !b.wallet) continue;
    const w = b.wallet.toLowerCase();
    if (w === self) continue;
    if (!byWallet.has(w)) byWallet.set(w, []);
    byWallet.get(w).push(b.key);
  }
  return [...byWallet.entries()].filter(([, keys]) => keys.length > 1).map(([wallet, keys]) => ({ wallet, keys }));
}

/** 엄격 모드에서 배포를 막아야 하는 사유 목록 (없으면 빈 배열) */
async function strictProblems({ ethers, cfg }) {
  const out = [];
  for (const b of cfg.buckets) {
    if (b.type === "burn") continue;
    if (!b.wallet) out.push(`${b.key}: wallet 이 비어 있음 (배포자에게 배정됨)`);
    else if (!ethers.isAddress(b.wallet)) out.push(`${b.key}: 주소 형식 오류 ${b.wallet}`);
    else if ((await ethers.provider.getCode(b.wallet)) === "0x") out.push(`${b.key}: ${b.wallet} 는 EOA(코드 없음) — 컨트랙트 지갑(Safe) 필수`);
  }
  if (!process.env.TGE_TIMESTAMP) out.push("TGE_TIMESTAMP 미지정 (배포 시각+1h 기본값은 엄격 모드에서 금지)");
  const owner = process.env.VESTING_OWNER;
  if (!owner) out.push("VESTING_OWNER 미지정 (SLVesting 소유권이 배포자에게 남음)");
  else if (!ethers.isAddress(owner)) out.push("VESTING_OWNER 주소 형식 오류");
  else if ((await ethers.provider.getCode(owner)) === "0x") out.push(`VESTING_OWNER ${owner} 에 코드 없음 (타임락 주소인지 확인)`);
  return out;
}

const MIN_TIMELOCK_DELAY = 172800n; // 48시간 (감사 High 1 대응 전제)

/**
 * 타임락 배포를 막아야 하는 사유.
 * executor 의 address(0) 은 OpenZeppelin 의 "누구나 실행 가능" 설정이라 허용한다(지연은 그대로 적용된다).
 */
async function timelockProblems({ ethers, deployerAddress, delay, proposers, executors }) {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const out = [];
  if (isMainnet(chainId) && !mainnetConfigLoaded()) {
    out.push(`메인넷 chainId ${chainId} 감지 — 이 설정 파일로는 메인넷에 배포하지 않는다 (--config hardhat.mainnet.config.js 사용)`);
  }
  if (!strictMode(chainId)) return out;
  if (!process.env.TIMELOCK_PROPOSERS) out.push("TIMELOCK_PROPOSERS 미지정 (기본값은 배포자 단독 — 멀티시그 주소를 지정할 것)");
  if (BigInt(delay) < MIN_TIMELOCK_DELAY) out.push(`TIMELOCK_DELAY ${delay}초 — 48시간(${MIN_TIMELOCK_DELAY}초) 이상이어야 함`);
  const self = (deployerAddress || "").toLowerCase();
  const seen = new Set();
  for (const [role, list] of [["proposer", proposers], ["executor", executors]]) {
    for (const a of list) {
      const key = `${role}:${a.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (role === "executor" && a === ethers.ZeroAddress) continue;
      if (a.toLowerCase() === self) out.push(`${role} ${a} 가 배포자 주소 — 멀티시그 주소를 지정할 것`);
      else if ((await ethers.provider.getCode(a)) === "0x") out.push(`${role} ${a} 는 EOA(코드 없음) — 컨트랙트 지갑(Safe) 필수`);
    }
  }
  return out;
}

/** 배포를 막아야 하는 모든 사유 (메인넷 설정 · 지갑 중복 · 엄격 모드) */
async function deployProblems({ ethers, cfg, deployerAddress }) {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const out = [];
  if (isMainnet(chainId) && !mainnetConfigLoaded()) {
    out.push(`메인넷 chainId ${chainId} 감지 — 이 설정 파일로는 메인넷에 배포하지 않는다 (--config hardhat.mainnet.config.js 사용)`);
  }
  for (const d of duplicateDirectWallets(cfg, deployerAddress)) {
    out.push(`direct 버킷 ${d.keys.join(", ")} 이 같은 지갑 ${d.wallet} 을 사용 — 버킷마다 다른 지갑을 지정할 것`);
  }
  if (strictMode(chainId)) out.push(...(await strictProblems({ ethers, cfg })));
  return out;
}

const refuse = (problems) => {
  if (problems.length) {
    throw new Error("배포를 시작하지 않았습니다. 아래를 해결한 뒤 다시 실행하세요.\n" + problems.map((p) => `  - ${p}`).join("\n"));
  }
};

/** 사유가 있으면 목록을 담아 throw — 배포 스크립트가 첫 트랜잭션 전에 호출한다. */
async function assertDeployAllowed(args) {
  refuse(await deployProblems(args));
}

/** 타임락 배포용 — deploy-timelock.js 가 배포 전에 호출한다. */
async function assertTimelockAllowed(args) {
  refuse(await timelockProblems(args));
}

module.exports = {
  MAINNET_CHAIN_IDS,
  isMainnet,
  strictMode,
  mainnetConfigLoaded,
  duplicateDirectWallets,
  strictProblems,
  deployProblems,
  assertDeployAllowed,
  MIN_TIMELOCK_DELAY,
  timelockProblems,
  assertTimelockAllowed,
};
