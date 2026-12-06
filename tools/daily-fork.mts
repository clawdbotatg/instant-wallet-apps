// Daily on a fork: a real Safe 1.5 moves to the ExtensibleFallbackHandler, starts a plan, a CoW solver fills a part
// each day (and can't fill one twice, or early, or under the limit), the plan is stopped.
// The solver is an address put on CoW's own solver list by its manager (impersonated): the real GPv2Settlement asks
// the Safe (ERC-1271), the Safe's handler asks ComposableCoW.
//   anvil --fork-url <base rpc> --port 8547 --base-fee 0 --gas-price 0   then   RPC=http://127.0.0.1:8547 npx tsx tools/daily-fork.mts
//   (Ethereum: fork mainnet, CHAIN=1)
import { concat, createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, encodePacked, hashTypedData, http, keccak256, pad, parseAbi, parseEther, parseUnits, size, toHex, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, mainnet } from "viem/chains";
import { NETS, SETTLEMENT, VAULT_RELAYER, abi as coin, orderDigest, orderUid, type Held, type Order, type Side } from "../src/ladder/cow";
import { COMPOSABLE, HANDLER, HANDLER_SLOT, abi, cowDomain, hashOf, paramsOf, partOf, planOf, startCalls, stopCalls, type Params, type Plan } from "../src/daily/twap";
import type { Call } from "../src/tx";

const RPC = process.env.RPC || "http://127.0.0.1:8547";
const chainId = Number(process.env.CHAIN || 8453);
const chain = chainId === 1 ? mainnet : base;
const n = NETS[chainId];
const SAFE_L2 = "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e", FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", MSCO = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const COMPAT = "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4"; // what an Instant Wallet starts on
const owner = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"); // anvil's first test key
const solver: Address = "0x0000000000000000000000000000000000050170";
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
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
  "function onERC721Received(address, address, uint256, bytes) returns (bytes4)",
]);
const cow = parseAbi([
  "function authenticator() view returns (address)",
  "function manager() view returns (address)",
  "function addSolver(address)",
  "function settle(address[] tokens, uint256[] clearingPrices, (uint256 sellTokenIndex, uint256 buyTokenIndex, address receiver, uint256 sellAmount, uint256 buyAmount, uint32 validTo, bytes32 appData, uint256 feeAmount, uint256 flags, uint256 executedAmount, bytes signature)[] trades, (address target, uint256 value, bytes callData)[][3] interactions)",
]);

for (const a of [owner.address, solver]) await test.impersonateAccount({ address: a });
// the wallet: a new Safe 1.5, one signer, the handler Instant Wallet uses
const init = encodeFunctionData({ abi: safeAbi, functionName: "setup", args: [[owner.address], 1n, zeroAddress, "0x", COMPAT, zeroAddress, 0n, zeroAddress] });
const salt = BigInt(Date.now());
const { result: safe } = await pub.simulateContract({ account: owner.address, address: FACTORY, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_L2, init, salt] });
await pub.waitForTransactionReceipt({ hash: await as(owner.address).writeContract({ address: FACTORY, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_L2, init, salt], ...free }) });
await test.setBalance({ address: safe, value: parseEther("1") });
const usdcSlot = (a: Address) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n])); // FiatToken balances
await test.setStorageAt({ address: n.usdc, index: usdcSlot(safe), value: pad(toHex(parseUnits("100", 6))) });
await test.setStorageAt({ address: n.usdc, index: usdcSlot(SETTLEMENT), value: pad(toHex(parseUnits("1000000", 6))) });
await test.setBalance({ address: SETTLEMENT, value: parseEther("100") });
const auth = await pub.readContract({ address: SETTLEMENT, abi: cow, functionName: "authenticator" });
const manager = await pub.readContract({ address: auth, abi: cow, functionName: "manager" });
await test.impersonateAccount({ address: manager });
await test.setBalance({ address: manager, value: parseEther("1") });
await pub.waitForTransactionReceipt({ hash: await as(manager).writeContract({ address: auth, abi: cow, functionName: "addSolver", args: [solver], ...free }) });

/** The wallet runs calls as ONE transaction, the way Instant Wallet does: a MultiSendCallOnly batch. */
const run = async (calls: Call[]) => {
  const packed = concat(calls.map(c => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, c.value ?? 0n, BigInt(size(c.data)), c.data])));
  const args = [MSCO, 0n, encodeFunctionData({ abi: safeAbi, functionName: "multiSend", args: [packed] }), 1, 0n, 0n, 0n, zeroAddress, zeroAddress, concat([pad(owner.address), pad("0x"), "0x01"])] as const;
  await pub.simulateContract({ account: owner.address, address: safe, abi: safeAbi, functionName: "execTransaction", args });
  const r = await pub.waitForTransactionReceipt({ hash: await as(owner.address).writeContract({ address: safe, abi: safeAbi, functionName: "execTransaction", args, gas: 3_000_000n, ...free }) });
  if (r.status !== "success") throw new Error("the wallet's transaction reverted");
};
const bal = (t: Address) => pub.readContract({ address: t, abi: coin, functionName: "balanceOf", args: [safe] });
const allowed = (t: Address) => pub.readContract({ address: t, abi: coin, functionName: "allowance", args: [safe, VAULT_RELAYER] });
const held = async (side: Side, waiting: bigint): Promise<Held> => {
  const t = side === "sell" ? n.weth : n.usdc;
  return { eth: await pub.getBalance({ address: safe }), coin: await bal(t), allowance: await allowed(t), waiting };
};
/** A message the wallet's one signer signs, the plain way (a sign-in, the wallet's own swap). */
const signs = async (hash: Hex) => {
  const sig = await owner.signTypedData({ domain: { chainId, verifyingContract: safe }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: hash } });
  try {
    return (await pub.readContract({ address: safe, abi: safeAbi, functionName: "isValidSignature", args: [hash, sig] })) === "0x1626ba7e";
  } catch {
    return false;
  }
};
/** What ComposableCoW says is tradeable now: the part, and the proof the wallet's handler will pass back to it. */
const now = async (x: Params) => {
  try {
    const [o, signature] = await pub.readContract({ address: COMPOSABLE, abi, functionName: "getTradeableOrderWithSignature", args: [safe, x, "0x", []] });
    return { order: { sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, sellAmount: o.sellAmount, buyAmount: o.buyAmount, validTo: o.validTo, appData: o.appData } as Order, signature };
  } catch (e: any) {
    return null;
  }
};
/** A solver settles one part, paying `pays` of what it buys. */
const fill = async (o: Order, signature: Hex, pays: bigint) => {
  const args = [
    [o.sellToken, o.buyToken], [pays, o.sellAmount],
    [{ sellTokenIndex: 0n, buyTokenIndex: 1n, receiver: o.receiver, sellAmount: o.sellAmount, buyAmount: o.buyAmount, validTo: o.validTo, appData: o.appData, feeAmount: 0n, flags: 0x40n, executedAmount: 0n, signature: concat([safe, signature]) }],
    [[], [], []],
  ] as const;
  // ETH reaches a Safe with little gas: a solver warms the Safe and its code first, as CoW's do
  const accessList = [{ address: safe, storageKeys: [pad("0x00")] }, { address: SAFE_L2 as Address, storageKeys: [] }];
  try {
    await pub.simulateContract({ account: solver, address: SETTLEMENT, abi: cow, functionName: "settle", args, accessList });
  } catch (e: any) {
    return String(e?.shortMessage || e?.message).split("\n")[0];
  }
  const r = await pub.waitForTransactionReceipt({ hash: await as(solver).writeContract({ address: SETTLEMENT, abi: cow, functionName: "settle", args, gas: 2_000_000n, accessList, ...free }) });
  return r.status === "success" ? "filled" : "reverted";
};
const handler = async () => ("0x" + (await pub.getStorageAt({ address: safe, slot: HANDLER_SLOT }))!.slice(26)).toLowerCase();
const DAY = 86400;

// ---- the wallet's own change: the handler, and ComposableCoW as the checker of CoW orders
const msg = keccak256(toHex("sign in"));
ok(await signs(msg), "before: the wallet signs a message");
await run([
  { to: safe, data: encodeFunctionData({ abi, functionName: "setFallbackHandler", args: [HANDLER] }) },
  { to: safe, data: encodeFunctionData({ abi, functionName: "setDomainVerifier", args: [cowDomain(chainId), COMPOSABLE] }) },
]);
ok((await handler()) === HANDLER.toLowerCase(), "the wallet is on the ExtensibleFallbackHandler");
ok((await pub.readContract({ address: HANDLER, abi, functionName: "domainVerifiers", args: [safe, cowDomain(chainId)] })) === COMPOSABLE, "ComposableCoW checks its CoW orders");
ok(await signs(msg), "after: the wallet still signs a message the plain way");
ok((await pub.readContract({ address: safe, abi: safeAbi, functionName: "onERC721Received", args: [zeroAddress, zeroAddress, 0n, "0x"] })) === "0x150b7a02", "it still takes an NFT");

// ---- buy 10 USDC of ETH every day, 3 days
const price = Number((await pub.readContract({ address: n.feed, abi: coin, functionName: "latestRoundData" }))[1]) / 1e8;
const buy: Plan = { side: "buy", each: parseUnits("10", 6), least: (parseUnits("10", 6) * 10n ** 14n) / BigInt(Math.round(price * 150)), parts: 3, every: DAY };
const s1 = keccak256(toHex("one"));
const x = paramsOf(chainId, buy, safe, s1);
ok(JSON.stringify(planOf(chainId, x, safe), (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(buy, (_, v) => (typeof v === "bigint" ? v.toString() : v)), "a plan reads back as it was written");
ok(planOf(chainId, x, owner.address) === null, "a plan that pays someone else is not ours");
const bc = startCalls(chainId, buy, safe, s1, await held("buy", 0n));
ok(bc.length === 2, "one batch: let CoW take 30 USDC, place the plan");
await run(bc);
ok((await allowed(n.usdc)) === parseUnits("30", 6), "CoW may take exactly 30 USDC");
ok(await pub.readContract({ address: COMPOSABLE, abi, functionName: "singleOrders", args: [safe, hashOf(x)] }), "the plan is in ComposableCoW under the hash worked out here");
const start = Number(BigInt(await pub.readContract({ address: COMPOSABLE, abi, functionName: "cabinet", args: [safe, hashOf(x)] })));
ok(start === Number((await pub.getBlock()).timestamp), "it starts in the block that placed it");
let t = await now(x);
ok(!!t && orderDigest(chainId, t.order) === orderDigest(chainId, partOf(chainId, buy, safe, start, 0)), "part 1 is the order worked out here");
const eth0 = await pub.getBalance({ address: safe });
ok((await fill(t!.order, t!.signature, buy.least - 1n)) !== "filled", "a solver can't fill a part under the limit");
ok((await fill({ ...t!.order, receiver: solver }, t!.signature, buy.least)) !== "filled", "a solver can't send the ETH elsewhere");
ok((await fill(t!.order, t!.signature, buy.least * 2n)) === "filled", "a solver fills part 1");
ok((await pub.getBalance({ address: safe })) - eth0 === buy.least * 2n && (await bal(n.usdc)) === parseUnits("90", 6), "+ETH in the wallet itself, -10 USDC");
ok((await fill(t!.order, t!.signature, buy.least)) !== "filled", "part 1 can't fill twice");
const p2 = partOf(chainId, buy, safe, start, 1);
ok((await fill(p2, t!.signature, buy.least)) !== "filled", "part 2 can't fill a day early");
ok((await pub.readContract({ address: SETTLEMENT, abi: coin, functionName: "filledAmount", args: [orderUid(chainId, partOf(chainId, buy, safe, start, 0), safe)] })) === buy.each, "the chain says part 1 is filled, under the id worked out here");
await test.increaseTime({ seconds: DAY });
await test.mine({ blocks: 1 });
t = await now(x);
ok(!!t && orderDigest(chainId, t.order) === orderDigest(chainId, p2), "a day later: part 2");
ok((await fill(t!.order, t!.signature, buy.least)) === "filled", "a solver fills part 2");
ok(await signs(msg), "with a plan running the wallet still signs a message the plain way");

// ---- a second plan beside it: sell 0.01 ETH every hour, 4 times
const sell: Plan = { side: "sell", each: parseEther("0.01"), least: (parseEther("0.01") * BigInt(Math.round(price * 50))) / 10n ** 14n, parts: 4, every: 3600 };
const s2 = keccak256(toHex("two"));
const sc = startCalls(chainId, sell, safe, s2, await held("sell", 0n));
ok(sc.length === 3 && sc[0].value === parseEther("0.04"), "one batch: wrap 0.04 ETH, let CoW take it, place the plan");
await run(sc);
const y = paramsOf(chainId, sell, safe, s2);
t = await now(y);
const u0 = await bal(n.usdc);
ok((await fill(t!.order, t!.signature, sell.least)) === "filled" && (await bal(n.usdc)) - u0 === sell.least, "a solver fills its part 1: +USDC");

// ---- stop both
await run(stopCalls(chainId, "buy", hashOf(x), buy.each, await held("buy", buy.each)));
ok(!(await pub.readContract({ address: COMPOSABLE, abi, functionName: "singleOrders", args: [safe, hashOf(x)] })) && (await allowed(n.usdc)) === 0n, "the buy plan is stopped: gone, nothing approved");
await test.increaseTime({ seconds: DAY });
await test.mine({ blocks: 1 });
ok((await now(x)) === null, "ComposableCoW offers no part 3");
const p3 = partOf(chainId, buy, safe, start, 2);
const proof = encodeFunctionData({ abi: parseAbi(["function safeSignature(bytes32 domainSeparator, bytes32 typeHash, bytes encodeData, bytes payload)"]), functionName: "safeSignature", args: [cowDomain(chainId), "0xd5a25ba2e97094ad7d83dc28a6572da797d6b3e7fc6663bd93efb789fc17e489", "0x", "0x"] });
ok((await fill(p3, proof, buy.least)) !== "filled", "a solver can't fill a stopped plan's part");
const ethB = await pub.getBalance({ address: safe });
await run(stopCalls(chainId, "sell", hashOf(y), sell.each * 3n, await held("sell", sell.each * 3n)));
ok((await allowed(n.weth)) === 0n && (await bal(n.weth)) === 0n && (await pub.getBalance({ address: safe })) - ethB === parseEther("0.03"), "the sell plan is stopped: nothing approved, the 0.03 ETH left is ETH again");

// ---- the wallet goes back to its first handler
await run([{ to: safe, data: encodeFunctionData({ abi, functionName: "setFallbackHandler", args: [COMPAT] }) }]);
ok((await handler()) === COMPAT.toLowerCase() && (await signs(msg)), "back on the first handler: it signs a message as before");

console.log(fails ? `\n${fails} FAILED` : "\nall good");
process.exit(fails ? 1 : 0);
