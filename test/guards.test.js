const { expect } = require("chai");
const { ethers } = require("hardhat");
const G = require("../scripts/guards");

const A = "0x00000000000000000000000000000000000000A1";
const B = "0x00000000000000000000000000000000000000B2";
const DEPLOYER = "0x00000000000000000000000000000000000000D0";
const bucket = (key, type, wallet) => ({ key, type, wallet, amount: "1" });

describe("배포 전 안전 검사 (scripts/guards.js)", function () {
  const saved = {};
  beforeEach(function () {
    for (const k of ["MAINNET_STRICT", "SL_MAINNET_CONFIG", "TGE_TIMESTAMP", "VESTING_OWNER", "TIMELOCK_PROPOSERS"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(function () {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("direct 버킷 둘이 같은 지갑이면 잡아낸다 (대소문자 무시)", function () {
    const cfg = { buckets: [bucket("PRESALE", "direct", A), bucket("LIQUIDITY", "direct", A.toLowerCase()), bucket("TEAM", "vesting", A)] };
    const dup = G.duplicateDirectWallets(cfg, DEPLOYER);
    expect(dup).to.have.lengthOf(1);
    expect(dup[0].keys).to.deep.equal(["PRESALE", "LIQUIDITY"]);
  });

  it("지갑이 서로 다르거나, 비었거나, 배포자 주소면 중복으로 보지 않는다", function () {
    expect(G.duplicateDirectWallets({ buckets: [bucket("PRESALE", "direct", A), bucket("LIQUIDITY", "direct", B)] }, DEPLOYER)).to.have.lengthOf(0);
    expect(G.duplicateDirectWallets({ buckets: [bucket("PRESALE", "direct", ""), bucket("LIQUIDITY", "direct", "")] }, DEPLOYER)).to.have.lengthOf(0);
    expect(G.duplicateDirectWallets({ buckets: [bucket("PRESALE", "direct", DEPLOYER), bucket("LIQUIDITY", "direct", DEPLOYER)] }, DEPLOYER)).to.have.lengthOf(0);
  });

  it("vesting 버킷끼리 수혜 지갑이 같은 것은 허용한다", function () {
    expect(G.duplicateDirectWallets({ buckets: [bucket("TEAM", "vesting", A), bucket("ADVISORS", "vesting", A)] }, DEPLOYER)).to.have.lengthOf(0);
  });

  it("메인넷 chainId 판별과 엄격 모드 스위치", function () {
    for (const id of [56, 204, 43114]) expect(G.isMainnet(id)).to.equal(true);
    for (const id of [97, 5611, 43113, 31337]) expect(G.isMainnet(id)).to.equal(false);
    expect(G.strictMode(43113)).to.equal(false);
    process.env.MAINNET_STRICT = "1";
    expect(G.strictMode(43113)).to.equal(true);
    expect(G.strictMode(43114)).to.equal(true);
  });

  it("엄격 모드: 빈 지갑·EOA 지갑·TGE/타임락 미지정을 모두 사유로 낸다", async function () {
    const [eoa] = await ethers.getSigners();
    const cfg = { buckets: [bucket("TEAM", "vesting", ""), bucket("LIQUIDITY", "direct", eoa.address), bucket("PROTOCOLRES", "burn", "")] };
    const problems = await G.strictProblems({ ethers, cfg });
    expect(problems.join("\n")).to.match(/TEAM: wallet 이 비어 있음/);
    expect(problems.join("\n")).to.match(/LIQUIDITY: .*EOA/);
    expect(problems.join("\n")).to.match(/TGE_TIMESTAMP 미지정/);
    expect(problems.join("\n")).to.match(/VESTING_OWNER 미지정/);
    expect(problems.join("\n")).to.not.match(/PROTOCOLRES/); // 소각 버킷은 지갑이 필요 없다
  });

  it("엄격 모드: 컨트랙트 지갑 + TGE + 타임락이 모두 있으면 사유가 없다", async function () {
    const Mock = await ethers.getContractFactory("MockUSDT"); // 코드가 있는 주소의 대역
    const w1 = await (await Mock.deploy()).getAddress();
    const w2 = await (await Mock.deploy()).getAddress();
    process.env.TGE_TIMESTAMP = "1893456000";
    process.env.VESTING_OWNER = w2;
    const cfg = { buckets: [bucket("TEAM", "vesting", w1), bucket("LIQUIDITY", "direct", w2)] };
    expect(await G.strictProblems({ ethers, cfg })).to.deep.equal([]);
  });

  it("타임락: 기본 모드에서는 배포자 단독 구성도 막지 않는다 (솔로 리허설)", async function () {
    const [d] = await ethers.getSigners();
    const problems = await G.timelockProblems({ ethers, deployerAddress: d.address, delay: 60n, proposers: [d.address], executors: [d.address] });
    expect(problems).to.deep.equal([]);
  });

  it("타임락 엄격 모드: proposer 미지정·배포자·EOA·48시간 미만 지연을 사유로 낸다", async function () {
    const [d, eoa] = await ethers.getSigners();
    process.env.MAINNET_STRICT = "1";
    const text = (await G.timelockProblems({ ethers, deployerAddress: d.address, delay: 3600n, proposers: [d.address], executors: [eoa.address] })).join("\n");
    expect(text).to.match(/TIMELOCK_PROPOSERS 미지정/);
    expect(text).to.match(/TIMELOCK_DELAY 3600초/);
    expect(text).to.match(/proposer .* 가 배포자 주소/);
    expect(text).to.match(/executor .*EOA/);
  });

  it("타임락 엄격 모드: 컨트랙트 지갑 proposer + 48시간 지연이면 통과 (executor 0 주소 허용)", async function () {
    const [d] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("MockUSDT");
    const safe = await (await Mock.deploy()).getAddress();
    process.env.MAINNET_STRICT = "1";
    process.env.TIMELOCK_PROPOSERS = safe;
    expect(await G.timelockProblems({ ethers, deployerAddress: d.address, delay: 172800n, proposers: [safe], executors: [safe] })).to.deep.equal([]);
    expect(await G.timelockProblems({ ethers, deployerAddress: d.address, delay: 172800n, proposers: [safe], executors: [ethers.ZeroAddress] })).to.deep.equal([]);
  });

  it("로컬 체인 + 기본 설정(지갑 비움)은 배포를 막지 않는다", async function () {
    const [d] = await ethers.getSigners();
    const cfg = { buckets: [bucket("TEAM", "vesting", ""), bucket("LIQUIDITY", "direct", "")] };
    expect(await G.deployProblems({ ethers, cfg, deployerAddress: d.address })).to.deep.equal([]);
  });
});
