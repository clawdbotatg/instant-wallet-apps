import { type Address, type Hex, type PublicClient, decodeAbiParameters, decodeEventLog, domainSeparator, encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, toEventSelector, toHex } from "viem";
import type { Call } from "../tx";
import { NATIVE, NETS, SETTLEMENT, VAULT_RELAYER, abi as coin, needs, type Held, type Order, type Side } from "../ladder/cow";

/**
 * Daily: buy (or sell) a little ETH again and again, on a clock. It is CoW Protocol's TWAP: ONE standing order in
 * ComposableCoW that says "this much, this often, this many times". Nothing of ours is on chain and nothing of ours
 * runs: CoW's watch tower posts each part when its time comes, a solver fills it, and the settlement contract asks
 * the wallet (ERC-1271) whether the part is real. The wallet's fallback handler passes that question to
 * ComposableCoW, which is why the wallet must be on the ExtensibleFallbackHandler with ComposableCoW as the checker
 * for CoW's orders. The wallet makes that change itself (a bar over the app): an app can't call into the wallet.
 *
 * What bounds a plan is the approval: exactly the plan's total, on top of what other orders wait for.
 */
export const COMPOSABLE: Address = "0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74";
export const TWAP: Address = "0x6cF1e9cA41f7611dEf408122793c358a3d11E5a5";
/** ComposableCoW's "now": the plan starts in the block that places it, however late that is signed. */
export const STAMP: Address = "0x52eD56Da04309Aca4c3FECC595298d80C2f16BAc";
/** Safe 1.5.0's ExtensibleFallbackHandler: the handler the wallet must be on. */
export const HANDLER: Address = "0x85a8ca358D388530ad0fB95D0cb89Dd44Fc242c3";
/** keccak256("fallback_manager.handler.address"): where a Safe keeps its handler. */
export const HANDLER_SLOT: Hex = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
export const cowDomain = (chainId: number): Hex => domainSeparator({ domain: { name: "Gnosis Protocol", version: "v2", chainId, verifyingContract: SETTLEMENT } });

export const MAX_PARTS = 365;
export const MAX_PLANS = 5;

const P = "(address handler, bytes32 salt, bytes staticInput)";
export const abi = parseAbi([
  `function createWithContext(${P} params, address factory, bytes data, bool dispatch)`,
  `function create(${P} params, bool dispatch)`,
  "function remove(bytes32 singleOrderHash)",
  "function singleOrders(address owner, bytes32 hash) view returns (bool)",
  "function cabinet(address owner, bytes32 ctx) view returns (bytes32)",
  `function getTradeableOrderWithSignature(address owner, ${P} params, bytes offchainInput, bytes32[] proof) view returns ((address sellToken, address buyToken, address receiver, uint256 sellAmount, uint256 buyAmount, uint32 validTo, bytes32 appData, uint256 feeAmount, bytes32 kind, bool partiallyFillable, bytes32 sellTokenBalance, bytes32 buyTokenBalance) order, bytes signature)`,
  `event ConditionalOrderCreated(address indexed owner, ${P} params)`,
  "function domainVerifiers(address safe, bytes32 domainSeparator) view returns (address)",
  "function setDomainVerifier(bytes32 domainSeparator, address newVerifier)",
  "function setFallbackHandler(address handler)",
]);

const CREATED = toEventSelector("ConditionalOrderCreated(address,(address,bytes32,bytes))");
/** How far back a standing order can have started: a year, in blocks. */
const BACK: Record<number, bigint> = { 1: 2_700_000n, 8453: 16_000_000n };

/** Whether the wallet can hold a standing CoW order: on the handler, with ComposableCoW checking its CoW orders. */
export async function ready(client: PublicClient, chainId: number, safe: Address): Promise<boolean> {
  const [slot, checker] = await Promise.all([
    client.getStorageAt({ address: safe, slot: HANDLER_SLOT }),
    client.readContract({ address: HANDLER, abi, functionName: "domainVerifiers", args: [safe, cowDomain(chainId)] }),
  ]);
  return !!slot && BigInt(slot) === BigInt(HANDLER) && checker.toLowerCase() === COMPOSABLE.toLowerCase();
}

/** Every standing order this wallet ever placed, from ComposableCoW's own events. Null when they can't be read. */
export async function placed(client: PublicClient, chainId: number, safe: Address): Promise<Params[] | null> {
  try {
    const latest = await client.getBlockNumber();
    const logs = (await (client.request as any)({ method: "eth_getLogs", params: [{ address: COMPOSABLE, topics: [CREATED, pad(safe).toLowerCase()], fromBlock: toHex(latest > BACK[chainId] ? latest - BACK[chainId] : 0n), toBlock: "latest" }] })) as { topics: Hex[]; data: Hex }[];
    const out: Params[] = [];
    for (const l of logs) {
      try {
        out.push((decodeEventLog({ abi, eventName: "ConditionalOrderCreated", topics: l.topics as any, data: l.data }).args as any).params as Params);
      } catch {
        // not an order
      }
    }
    return out;
  } catch {
    return null;
  }
}

export const APP_DATA = JSON.stringify({ appCode: "Instant Wallet Daily", metadata: { orderClass: { orderClass: "twap" } }, version: "1.3.0" });
export const APP_DATA_HASH = keccak256(toHex(APP_DATA));

/** buy: `each` USDC into ETH. sell: `each` wei of ETH into USDC. `least` is the least one part may get. */
export type Plan = { side: Side; each: bigint; least: bigint; parts: number; every: number };
export type Params = { handler: Address; salt: Hex; staticInput: Hex };

const DATA = [
  { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" },
  { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" },
] as const;

/** The standing order. t0 is 0: the start is the block that places it. span is 0: a part may fill any time in its turn. */
export function paramsOf(chainId: number, p: Plan, safe: Address, salt: Hex): Params {
  const n = NETS[chainId];
  const [sell, buy] = p.side === "buy" ? [n.usdc, NATIVE] : [n.weth, n.usdc];
  return { handler: TWAP, salt, staticInput: encodeAbiParameters(DATA, [sell, buy, safe, p.each, p.least, 0n, BigInt(p.parts), BigInt(p.every), 0n, APP_DATA_HASH]) };
}
export const hashOf = (p: Params): Hex => keccak256(encodeAbiParameters([{ type: "tuple", components: [{ name: "handler", type: "address" }, { name: "salt", type: "bytes32" }, { name: "staticInput", type: "bytes" }] }], [p]));

/** Read a standing order back. Null unless it is exactly one this app would make for this wallet. */
export function planOf(chainId: number, x: Params, safe: Address): Plan | null {
  try {
    if (x.handler.toLowerCase() !== TWAP.toLowerCase()) return null;
    const [sell, buy, receiver, each, least, t0, parts, every, span, appData] = decodeAbiParameters(DATA, x.staticInput);
    const n = NETS[chainId];
    const side: Side | null = sell === n.usdc && buy === NATIVE ? "buy" : sell === n.weth && buy === n.usdc ? "sell" : null;
    if (!side || receiver.toLowerCase() !== safe.toLowerCase() || t0 !== 0n || span !== 0n || appData !== APP_DATA_HASH || parts > BigInt(MAX_PARTS) || every > 366n * 86400n) return null;
    const p: Plan = { side, each, least, parts: Number(parts), every: Number(every) };
    return paramsOf(chainId, p, safe, x.salt).staticInput === x.staticInput ? p : null;
  } catch {
    return null;
  }
}

/** Part k (from 0) as the settlement contract will see it. `start` is the plan's first second. */
export function partOf(chainId: number, p: Plan, safe: Address, start: number, k: number): Order {
  const n = NETS[chainId];
  const [sellToken, buyToken] = p.side === "buy" ? [n.usdc, NATIVE] : [n.weth, n.usdc];
  return { sellToken, buyToken, receiver: safe, sellAmount: p.each, buyAmount: p.least, validTo: start + (k + 1) * p.every - 1, appData: APP_DATA_HASH };
}

const call = (to: Address, a: any, functionName: any, args: any[], value?: bigint): Call => ({ to, value, data: encodeFunctionData({ abi: a, functionName, args } as any) });

/** The one transaction that starts a plan: wrap what's missing (sell), let CoW take the plan's total more, place it. */
export function startCalls(chainId: number, p: Plan, safe: Address, salt: Hex, h: Held): Call[] {
  const n = NETS[chainId];
  const token = p.side === "sell" ? n.weth : n.usdc;
  const { need, approve } = needs(h, p.each * BigInt(p.parts), 0n);
  const calls: Call[] = [];
  if (need > h.coin) {
    if (p.side === "buy" || need - h.coin > h.eth) throw new Error("That is more than you have.");
    calls.push(call(n.weth, coin, "deposit", [], need - h.coin));
  }
  if (approve) calls.push(call(token, coin, "approve", [VAULT_RELAYER, need]));
  calls.push(call(COMPOSABLE, abi, "createWithContext", [paramsOf(chainId, p, safe, salt), STAMP, "0x", true]));
  return calls;
}

/** Stop a plan: take the order away, lower what CoW may take by what was left, and (sell) unwrap that ETH. */
export function stopCalls(chainId: number, side: Side, hash: Hex, left: bigint, h: Held): Call[] {
  const n = NETS[chainId];
  const { need, approve } = needs(h, 0n, left);
  const calls = [call(COMPOSABLE, abi, "remove", [hash])];
  if (approve) calls.push(call(side === "sell" ? n.weth : n.usdc, coin, "approve", [VAULT_RELAYER, need]));
  const back = h.coin > need ? (h.coin - need < left ? h.coin - need : left) : 0n;
  if (side === "sell" && back > 0n) calls.push(call(n.weth, coin, "withdraw", [back]));
  return calls;
}

/** CoW's API must know the words behind the order's app-data hash, or its watch tower can't post the parts. */
export async function announce(chainId: number): Promise<void> {
  const url = `https://api.cow.fi/${NETS[chainId].api}/api/v1/app_data/${APP_DATA_HASH}`;
  const r = await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullAppData: APP_DATA }), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error("CoW didn't answer.");
}
