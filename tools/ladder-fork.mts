// Ladder on a fork: place steps, a CoW solver fills one at its price (and can't under it), remove the rest.
// The "Safe" is an impersonated EOA that runs the batch's calls one by one (same calls, same order). The solver is
// an address put on CoW's own solver list by its manager (impersonated): the real GPv2Settlement checks the order.
//   anvil --fork-url <base rpc> --port 8547 --base-fee 0 --gas-price 0   then   RPC=http://127.0.0.1:8547 npx tsx tools/ladder-fork.mts
//   (Ethereum: fork mainnet, CHAIN=1)
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, pad, parseAbi, parseEther, parseUnits, toHex, type Address } from "viem";
import { base, mainnet } from "viem/chains";
import { NATIVE, NETS, SETTLEMENT, VAULT_RELAYER, abi, orderOf, orderUid, placeCalls, removeCalls, steps, type Held, type Order, type Side } from "../src/ladder/cow";
import type { Call } from "../src/tx";

const RPC = process.env.RPC || "http://127.0.0.1:8547";
const chainId = Number(process.env.CHAIN || 8453);
const chain = chainId === 1 ? mainnet : base;
const n = NETS[chainId];
const who: Address = "0x1add000000000000000000000000000000001add"; // nobody: holds nothing
const solver: Address = "0x0000000000000000000000000000000000050170";
const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const as = (account: Address) => createWalletClient({ chain, account, transport: http(RPC) });
let fails = 0;
const ok = (c: boolean, m: string) => (console.log(`${c ? "PASS" : "FAIL"} ${m}`), c || fails++);
const cow = parseAbi([
  "function authenticator() view returns (address)",
  "function manager() view returns (address)",
  "function addSolver(address)",
  "function settle(address[] tokens, uint256[] clearingPrices, (uint256 sellTokenIndex, uint256 buyTokenIndex, address receiver, uint256 sellAmount, uint256 buyAmount, uint32 validTo, bytes32 appData, uint256 feeAmount, uint256 flags, uint256 executedAmount, bytes signature)[] trades, (address target, uint256 value, bytes callData)[][3] interactions)",
]);
const free = { chain, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n } as const;

for (const a of [who, solver]) await test.impersonateAccount({ address: a });
await test.setBalance({ address: who, value: parseEther("1") });
const usdcSlot = (a: Address) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n])); // FiatToken balances
await test.setStorageAt({ address: n.usdc, index: usdcSlot(who), value: pad(toHex(parseUnits("100", 6))) });
// the settlement contract holds what a solver's trade would have brought in
await test.setStorageAt({ address: n.usdc, index: usdcSlot(SETTLEMENT), value: pad(toHex(parseUnits("1000000", 6))) });
await test.setBalance({ address: SETTLEMENT, value: parseEther("100") });
const auth = await pub.readContract({ address: SETTLEMENT, abi: cow, functionName: "authenticator" });
const manager = await pub.readContract({ address: auth, abi: cow, functionName: "manager" });
await test.impersonateAccount({ address: manager });
await test.setBalance({ address: manager, value: parseEther("1") });
await pub.waitForTransactionReceipt({ hash: await as(manager).writeContract({ address: auth, abi: cow, functionName: "addSolver", args: [solver], ...free }) });

const run = async (calls: Call[]) => {
  for (const c of calls) {
    const gas = await pub.estimateGas({ account: who, to: c.to, data: c.data, value: c.value });
    const r = await pub.waitForTransactionReceipt({ hash: await as(who).sendTransaction({ to: c.to, data: c.data, value: c.value, gas: (gas * 13n) / 10n, ...free }) });
    if (r.status !== "success") throw new Error(`reverted: ${c.to}`);
  }
};
const bal = (t: Address) => pub.readContract({ address: t, abi, functionName: "balanceOf", args: [who] });
const allowed = (t: Address) => pub.readContract({ address: t, abi, functionName: "allowance", args: [who, VAULT_RELAYER] });
const on = async (o: Order) => (await pub.readContract({ address: SETTLEMENT, abi, functionName: "preSignature", args: [orderUid(chainId, o, who)] })) !== 0n;
const held = async (side: Side, waiting: bigint): Promise<Held> => {
  const coin = side === "sell" ? n.weth : n.usdc;
  return { eth: await pub.getBalance({ address: who }), coin: await bal(coin), allowance: await allowed(coin), waiting };
};
/** A solver settles one order, paying `pays` of what it buys (the order's own amount: exactly its price). */
const fill = async (o: Order, pays: bigint) => {
  const args = [
    [o.sellToken, o.buyToken], [pays, o.sellAmount],
    [{ sellTokenIndex: 0n, buyTokenIndex: 1n, receiver: o.receiver, sellAmount: o.sellAmount, buyAmount: o.buyAmount, validTo: o.validTo, appData: o.appData, feeAmount: 0n, flags: 0x60n, executedAmount: 0n, signature: who }],
    [[], [], []],
  ] as const;
  try {
    await pub.simulateContract({ account: solver, address: SETTLEMENT, abi: cow, functionName: "settle", args });
  } catch (e: any) {
    return String(e?.shortMessage || e?.message).split("\n")[0];
  }
  const r = await pub.waitForTransactionReceipt({ hash: await as(solver).writeContract({ address: SETTLEMENT, abi: cow, functionName: "settle", args, gas: 2_000_000n, ...free }) });
  return r.status === "success" ? "filled" : "reverted";
};

const price = Number((await pub.readContract({ address: n.feed, abi, functionName: "latestRoundData" }))[1]) / 1e8;
const validTo = Math.floor(Date.now() / 1000) + 30 * 86400;
console.log("ETH is", price);

// ---- sell as it rises: 3 steps of 0.1 ETH, $50 apart
const first = Math.floor(price / 50) * 50 + 50;
const st = steps("sell", parseEther("0.1"), first, 50, 3);
ok(st.length === 3 && st[1].price === first + 50 && st[0].buy === BigInt(Math.round(first * 100)) * 10n ** 3n, `3 steps from $${first}: 0.1 ETH for ${Number(st[0].buy) / 1e6} USDC`);
const so = st.map(s => orderOf(chainId, "sell", s, who, validTo));
const eth0 = await pub.getBalance({ address: who }), usdc0 = await bal(n.usdc);
const pc = placeCalls(chainId, "sell", so, who, await held("sell", 0n));
ok(pc.length === 5 && pc[0].value === parseEther("0.3"), "one batch: wrap 0.3 ETH, let CoW take 0.3, 3 orders on");
await run(pc);
ok((await bal(n.weth)) === parseEther("0.3") && (await allowed(n.weth)) === parseEther("0.3"), "0.3 wrapped ETH, CoW may take exactly 0.3");
ok((await Promise.all(so.map(on))).every(Boolean), "all 3 orders are on");
ok((await fill(so[0], so[0].buyAmount - 1n)) !== "filled", "a solver can't fill a step a hair under its price");
ok((await fill(so[0], so[0].buyAmount)) === "filled", "a solver fills step 1 at its price");
ok((await bal(n.usdc)) - usdc0 === so[0].buyAmount && (await bal(n.weth)) === parseEther("0.2") && (await allowed(n.weth)) === parseEther("0.2"), `+${Number(so[0].buyAmount) / 1e6} USDC, 0.2 wrapped ETH left, CoW may take 0.2`);
ok((await fill(so[0], so[0].buyAmount)) !== "filled", "the same step can't fill twice");
// one more step while two wait: only the shortfall is wrapped
const more = orderOf(chainId, "sell", steps("sell", parseEther("0.05"), first + 500, 50, 1)[0], who, validTo);
const mc = placeCalls(chainId, "sell", [more], who, await held("sell", parseEther("0.2")));
ok(mc[0].value === parseEther("0.05"), "a step added to a waiting ladder wraps only its own 0.05");
await run(mc);
ok((await allowed(n.weth)) === parseEther("0.25"), "CoW may take 0.25: the three waiting steps");
// remove step 2
await run(removeCalls(chainId, "sell", [{ uid: orderUid(chainId, so[1], who), left: so[1].sellAmount }], await held("sell", parseEther("0.25"))));
ok(!(await on(so[1])) && (await on(so[2])) && (await allowed(n.weth)) === parseEther("0.15") && (await bal(n.weth)) === parseEther("0.15"), "step 2 removed: off, its 0.1 back as ETH, the others still on");
ok((await fill(so[1], so[1].buyAmount)) !== "filled", "a removed step can't fill");
// remove the rest
await run(removeCalls(chainId, "sell", [so[2], more].map(o => ({ uid: orderUid(chainId, o, who), left: o.sellAmount })), await held("sell", parseEther("0.15"))));
ok((await allowed(n.weth)) === 0n && (await bal(n.weth)) === 0n && eth0 - (await pub.getBalance({ address: who })) === parseEther("0.1"), "all removed: nothing approved, nothing wrapped, only the 0.1 ETH sold is gone");

// ---- buy as it falls: 2 steps of 25 USDC
const bfirst = Math.ceil(price / 50) * 50 - 50;
const bo = steps("buy", parseUnits("25", 6), bfirst, 50, 2).map(s => orderOf(chainId, "buy", s, who, validTo));
ok(bo[0].buyToken === NATIVE && Math.abs(Number(bo[0].buyAmount) / 1e18 - 25 / bfirst) < 1e-9, `25 USDC at $${bfirst} buys ${Number(bo[0].buyAmount) / 1e18} ETH`);
const bc = placeCalls(chainId, "buy", bo, who, await held("buy", 0n));
ok(bc.length === 3 && !bc.some(c => c.value), "one batch: let CoW take 50 USDC, 2 orders on");
await run(bc);
const eth1 = await pub.getBalance({ address: who }), usdc1 = await bal(n.usdc);
ok((await fill(bo[0], bo[0].buyAmount)) === "filled", "a solver fills buy step 1");
ok((await pub.getBalance({ address: who })) - eth1 === bo[0].buyAmount && usdc1 - (await bal(n.usdc)) === parseUnits("25", 6), "+ETH (the network's own coin), -25 USDC");
await run(removeCalls(chainId, "buy", [{ uid: orderUid(chainId, bo[1], who), left: bo[1].sellAmount }], await held("buy", parseUnits("25", 6))));
ok(!(await on(bo[1])) && (await allowed(n.usdc)) === 0n, "buy step 2 removed, nothing approved");
let threw = false;
try { placeCalls(chainId, "buy", [orderOf(chainId, "buy", steps("buy", parseUnits("5000", 6), bfirst, 50, 1)[0], who, validTo)], who, await held("buy", 0n)); } catch { threw = true; }
ok(threw, "more USDC than the wallet has is refused");

console.log(fails ? `\n${fails} FAILED` : "\nall good");
process.exit(fails ? 1 : 0);
