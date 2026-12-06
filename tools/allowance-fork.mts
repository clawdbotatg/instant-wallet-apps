// Allowance on a fork: two real Safes 1.5. The giver turns Safe's AllowanceModule on and gives the other 50 USDC a
// week and 0.01 ETH a day. The other takes within it, can't take more, can again after the period, can't once the
// allowance is taken away or the module is off. Nobody else can take.
//   anvil --fork-url <base rpc> --port 8547 --base-fee 0 --gas-price 0   then   RPC=http://127.0.0.1:8547 npx tsx tools/allowance-fork.mts
//   (Ethereum: fork mainnet, CHAIN=1)
import { concat, createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, encodePacked, http, keccak256, pad, parseAbi, parseEther, parseUnits, size, toHex, zeroAddress, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, mainnet } from "viem/chains";
import { NETS, abi as coin } from "../src/ladder/cow";
import { ETH, MODULE, PERIODS, abi, allowanceOf, endCalls, giveCalls, takeCalls } from "../src/allowance/module";
import type { Call } from "../src/tx";

const RPC = process.env.RPC || "http://127.0.0.1:8547";
const chainId = Number(process.env.CHAIN || 8453);
const chain = chainId === 1 ? mainnet : base;
const n = NETS[chainId];
const SAFE_L2 = "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e", FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", MSCO = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const COMPAT = "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4";
const owner = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"); // anvil's first test key
const thief: Address = "0x0000000000000000000000000000000000050170";
const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const as = (account: Address) => createWalletClient({ chain, account, transport: http(RPC) });
let fails = 0;
const ok = (c: boolean, m: string) => (console.log(`${c ? "PASS" : "FAIL"} ${m}`), c || fails++);
const free = { chain, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n } as const;
const safeAbi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function multiSend(bytes transactions) payable",
  "function enableModule(address module)",
  "function disableModule(address prevModule, address module)",
]);
for (const a of [owner.address, thief]) await test.impersonateAccount({ address: a });
const init = encodeFunctionData({ abi: safeAbi, functionName: "setup", args: [[owner.address], 1n, zeroAddress, "0x", COMPAT, zeroAddress, 0n, zeroAddress] });
const make = async (salt: bigint) => {
  const { result } = await pub.simulateContract({ account: owner.address, address: FACTORY, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_L2, init, salt] });
  await pub.waitForTransactionReceipt({ hash: await as(owner.address).writeContract({ address: FACTORY, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_L2, init, salt], ...free }) });
  return result;
};
const giver = await make(BigInt(Date.now())), kid = await make(BigInt(Date.now()) + 1n);
await test.setBalance({ address: giver, value: parseEther("1") });
await test.setStorageAt({ address: n.usdc, index: keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [giver, 9n])), value: pad(toHex(parseUnits("500", 6))) });

/** A wallet runs calls as ONE transaction, the way Instant Wallet does. Returns false when it would fail. */
const run = async (safe: Address, calls: Call[]) => {
  const packed = concat(calls.map(c => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, c.value ?? 0n, BigInt(size(c.data)), c.data])));
  const args = [MSCO, 0n, encodeFunctionData({ abi: safeAbi, functionName: "multiSend", args: [packed] }), 1, 0n, 0n, 0n, zeroAddress, zeroAddress, concat([pad(owner.address), pad("0x"), "0x01"])] as const;
  try {
    await pub.simulateContract({ account: owner.address, address: safe, abi: safeAbi, functionName: "execTransaction", args });
  } catch {
    return false;
  }
  const r = await pub.waitForTransactionReceipt({ hash: await as(owner.address).writeContract({ address: safe, abi: safeAbi, functionName: "execTransaction", args, gas: 3_000_000n, ...free }) });
  return r.status === "success";
};
const usdc = (a: Address) => pub.readContract({ address: n.usdc, abi: coin, functionName: "balanceOf", args: [a] });
const now = async () => Number((await pub.getBlock()).timestamp);
const left = async (token: Address) => allowanceOf(token, await pub.readContract({ address: MODULE, abi, functionName: "getTokenAllowance", args: [giver, kid, token] }), await now());
const U = (x: string) => parseUnits(x, 6);

// ---- nothing works before the module is on and the allowance given
ok(!(await run(kid, takeCalls(giver, n.usdc, U("1"), kid))), "before anything: the other wallet can't take");
ok(await run(giver, [{ to: giver, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [MODULE] }) }]), "the giver turns the module on (its own change)");
ok(await pub.readContract({ address: giver, abi, functionName: "isModuleEnabled", args: [MODULE] }), "the module is on");
ok(!(await run(kid, takeCalls(giver, n.usdc, U("1"), kid))), "module on, no allowance: still can't take");

// ---- 50 USDC a week, 0.01 ETH a day
const g = giveCalls(kid, n.usdc, U("50"), PERIODS.Week, false);
ok(g.length === 2, "one batch: name the wallet, set its allowance");
ok(await run(giver, [...g, ...giveCalls(kid, ETH, parseEther("0.01"), PERIODS.Day, true)]), "given: 50 USDC a week and 0.01 ETH a day");
const [delegates] = await pub.readContract({ address: MODULE, abi, functionName: "getDelegates", args: [giver, 0, 20] });
const tokens = await pub.readContract({ address: MODULE, abi, functionName: "getTokens", args: [giver, kid] });
ok(delegates.length === 1 && delegates[0] === kid && tokens.length === 2, "the module lists the wallet and its two coins");
let a = await left(n.usdc);
ok(a.amount === U("50") && a.left === U("50") && a.everyMin === PERIODS.Week, "it reads back: 50 a week, 50 left");

ok(await run(kid, takeCalls(giver, n.usdc, U("20"), kid)), "the other wallet takes 20");
ok((await usdc(kid)) === U("20") && (await usdc(giver)) === U("480") && (await left(n.usdc)).left === U("30"), "+20 there, -20 here, 30 left");
ok(!(await run(kid, takeCalls(giver, n.usdc, U("31"), kid))), "it can't take 31");
ok(await run(kid, takeCalls(giver, n.usdc, U("30"), kid)), "it takes the last 30");
ok(!(await run(kid, takeCalls(giver, n.usdc, U("1"), kid))), "nothing left this week");
const e0 = await pub.getBalance({ address: kid });
ok((await run(kid, takeCalls(giver, ETH, parseEther("0.01"), kid))) && (await pub.getBalance({ address: kid })) - e0 === parseEther("0.01"), "it takes its 0.01 ETH");
ok(!(await run(kid, takeCalls(giver, ETH, 1n, kid))), "no more ETH today");
// someone else: for themselves, or naming the real one
const steal = async (delegate: Address) => {
  try {
    await pub.simulateContract({ account: thief, address: MODULE, abi, functionName: "executeAllowanceTransfer", args: [giver, ETH, thief, 1n, zeroAddress, 0n, delegate, "0x"] });
    return true;
  } catch {
    return false;
  }
};
ok(!(await steal(thief)) && !(await steal(kid)), "nobody else can take, not even naming the wallet that may");

// ---- the periods roll over
await test.increaseTime({ seconds: 86400 + 60 });
await test.mine({ blocks: 1 });
ok((await left(ETH)).left === parseEther("0.01") && (await left(n.usdc)).left === 0n, "a day later: the ETH is back, the USDC is not");
ok(await run(kid, takeCalls(giver, ETH, parseEther("0.01"), kid)), "it takes the day's ETH");
await test.increaseTime({ seconds: 7 * 86400 });
await test.mine({ blocks: 1 });
ok((await left(n.usdc)).left === U("50") && (await run(kid, takeCalls(giver, n.usdc, U("50"), kid))), "a week later: 50 USDC again, taken");

// ---- a change, then the end
ok(await run(giver, giveCalls(kid, n.usdc, U("80"), PERIODS.Month, true)), "the giver changes it to 80 a month (one call: the wallet is known)");
a = await left(n.usdc);
ok(a.amount === U("80") && a.everyMin === PERIODS.Month && a.left === U("30"), "80 a month; the 50 just taken still counts: 30 left");
ok(await run(giver, endCalls(kid, n.usdc)), "the giver takes the USDC allowance away");
ok(!(await run(kid, takeCalls(giver, n.usdc, U("1"), kid))), "the other wallet can't take USDC");
ok(await run(giver, [{ to: giver, data: encodeFunctionData({ abi: safeAbi, functionName: "disableModule", args: ["0x0000000000000000000000000000000000000001", MODULE] }) }]), "the giver turns the module off");
await test.increaseTime({ seconds: 86400 + 60 });
await test.mine({ blocks: 1 });
ok(!(await run(kid, takeCalls(giver, ETH, 1n, kid))), "module off: the ETH allowance is still written there, and can't be taken");

console.log(fails ? `\n${fails} FAILED` : "\nall good");
process.exit(fails ? 1 : 0);
