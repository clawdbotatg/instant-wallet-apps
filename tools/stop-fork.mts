// Stop loss on a fork: a real Safe 1.5 that holds standing orders places a stop. Above the line nothing is for sale;
// at or under it a CoW solver fills it once, for no less than the floor; a removed stop can't fill.
// The line is tested from both sides of today's Chainlink price (no fake price feed): a stop under it, a stop over it.
//   anvil --fork-url <base rpc> --port 8547 --base-fee 0 --gas-price 0   then   RPC=http://127.0.0.1:8547 npx tsx tools/stop-fork.mts
//   (Ethereum: fork mainnet, CHAIN=1)
import { concat, createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, encodePacked, hashTypedData, http, keccak256, pad, parseAbi, parseEther, parseUnits, size, toHex, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, mainnet } from "viem/chains";
import { NETS, SETTLEMENT, VAULT_RELAYER, abi as coin, orderDigest, orderUid, type Held, type Order, type Side } from "../src/ladder/cow";
import { COMPOSABLE, HANDLER, HANDLER_SLOT, abi, cowDomain, hashOf, type Params } from "../src/daily/twap";
import { STOP, orderOf, paramsOf, placeCalls, removeCalls, stopOf, type Stop } from "../src/stop/stoploss";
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

// ---- a stop under today's price: placed, and not for sale
const price = Number((await pub.readContract({ address: n.feed, abi: coin, functionName: "latestRoundData" }))[1]) / 1e8;
const validTo = Number((await pub.getBlock()).timestamp) + 30 * DAY;
const floor = (sell: bigint, usd: number) => (sell * BigInt(Math.round(usd * 100))) / 10n ** 14n;
const under: Stop = { sell: parseEther("0.1"), line: Math.floor(price * 0.9), least: floor(parseEther("0.1"), Math.floor(price * 0.8)), validTo };
const s1 = keccak256(toHex("one"));
const x = paramsOf(chainId, under, safe, s1);
ok(JSON.stringify(stopOf(chainId, x, safe), (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(under, (_, v) => (typeof v === "bigint" ? v.toString() : v)), "a stop reads back as it was written");
ok(stopOf(chainId, x, owner.address) === null && stopOf(chainId, { ...x, handler: COMPOSABLE }, safe) === null, "a stop that pays someone else, or of another kind, is not ours");
const eth0 = await pub.getBalance({ address: safe });
const pc = placeCalls(chainId, under, safe, s1, await held("sell", 0n));
ok(pc.length === 3 && pc[0].value === parseEther("0.1"), "one batch: wrap 0.1 ETH, let CoW take it, place the stop");
await run(pc);
ok((await allowed(n.weth)) === parseEther("0.1") && (await bal(n.weth)) === parseEther("0.1"), "0.1 wrapped ETH, CoW may take exactly 0.1");
ok(await pub.readContract({ address: COMPOSABLE, abi, functionName: "singleOrders", args: [safe, hashOf(x)] }), "the stop is in ComposableCoW under the hash worked out here");
ok((await now(x)) === null, `ETH is $${price}, the line is $${under.line}: nothing is for sale`);
const H = (w: string) => keccak256(toHex(w));
/** What ComposableCoW would hand a solver for this order: built here, so it can be tried when ComposableCoW offers nothing. */
const proof = (p: Params, o: Order) =>
  encodeFunctionData({
    abi: parseAbi(["function safeSignature(bytes32 domainSeparator, bytes32 typeHash, bytes encodeData, bytes payload)"]),
    functionName: "safeSignature",
    args: [
      cowDomain(chainId),
      "0xd5a25ba2e97094ad7d83dc28a6572da797d6b3e7fc6663bd93efb789fc17e489",
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "bool" }, { type: "bytes32" }, { type: "bytes32" }],
        [o.sellToken, o.buyToken, o.receiver, o.sellAmount, o.buyAmount, o.validTo, o.appData, 0n, H("sell"), false, H("erc20"), H("erc20")],
      ),
      encodeAbiParameters([{ type: "tuple", components: [{ name: "proof", type: "bytes32[]" }, { name: "params", type: "tuple", components: [{ name: "handler", type: "address" }, { name: "salt", type: "bytes32" }, { name: "staticInput", type: "bytes" }] }, { name: "offchainInput", type: "bytes" }] }], [{ proof: [], params: p, offchainInput: "0x" }]),
    ],
  });
ok((await fill(orderOf(chainId, under, safe), proof(x, orderOf(chainId, under, safe)), under.least * 2n)) !== "filled", "a solver can't fill it above the line, even at a good price");

// ---- a stop over today's price: it is at its line now
const over: Stop = { sell: parseEther("0.05"), line: Math.ceil(price * 1.1), least: floor(parseEther("0.05"), Math.floor(price * 0.95)), validTo };
const s2 = keccak256(toHex("two"));
const y = paramsOf(chainId, over, safe, s2);
const oc = placeCalls(chainId, over, safe, s2, await held("sell", under.sell));
ok(oc.length === 3 && oc[0].value === parseEther("0.05"), "a second stop wraps only its own 0.05");
await run(oc);
ok((await allowed(n.weth)) === parseEther("0.15"), "CoW may take 0.15: both stops");
const t = await now(y);
ok(!!t && orderDigest(chainId, t.order) === orderDigest(chainId, orderOf(chainId, over, safe)), "at its line: for sale, and it is the order worked out here");
ok(!!t && proof(y, t.order) === t.signature, "the proof built here is the one ComposableCoW gives (so the try above the line was a real one)");
ok((await fill(t!.order, t!.signature, over.least)) === "filled", "a solver fills it at its floor");
const u0 = await bal(n.usdc);
ok((await fill(t!.order, t!.signature, over.least)) !== "filled", "it can't fill twice");
ok((await bal(n.usdc)) === u0 && (await pub.readContract({ address: SETTLEMENT, abi: coin, functionName: "filledAmount", args: [orderUid(chainId, orderOf(chainId, over, safe), safe)] })) === over.sell, "the chain says it is filled, under the id worked out here");
ok((await allowed(n.weth)) === parseEther("0.1") && (await bal(n.weth)) === parseEther("0.1"), "0.05 ETH sold; the other stop's 0.1 still waits");

// a third, to try under the floor
const low: Stop = { sell: parseEther("0.02"), line: Math.ceil(price * 1.1), least: floor(parseEther("0.02"), Math.floor(price * 0.95)), validTo };
const s3 = keccak256(toHex("three"));
const z = paramsOf(chainId, low, safe, s3);
await run(placeCalls(chainId, low, safe, s3, await held("sell", under.sell)));
const t3 = await now(z);
ok(!!t3 && (await fill(t3.order, t3.signature, low.least - 1n)) !== "filled", "a solver can't fill a stop under its floor");
ok((await fill({ ...t3!.order, receiver: solver }, t3!.signature, low.least)) !== "filled", "a solver can't send the USDC elsewhere");

// ---- remove them
await run(removeCalls(chainId, hashOf(z), low.sell, await held("sell", under.sell + low.sell)));
ok((await now(z)) === null && (await fill(t3!.order, t3!.signature, low.least)) !== "filled", "a removed stop is not for sale and can't fill");
await run(removeCalls(chainId, hashOf(x), under.sell, await held("sell", under.sell)));
ok((await allowed(n.weth)) === 0n && (await bal(n.weth)) === 0n && eth0 - (await pub.getBalance({ address: safe })) === parseEther("0.05"), "all removed: nothing approved, nothing wrapped, only the 0.05 ETH sold is gone");
ok(await signs(msg), "the wallet still signs a message the plain way");

console.log(fails ? `\n${fails} FAILED` : "\nall good");
process.exit(fails ? 1 : 0);
