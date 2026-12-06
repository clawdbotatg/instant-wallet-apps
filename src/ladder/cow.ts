import { type Address, type Hex, concat, encodeFunctionData, getAddress, hashTypedData, keccak256, numberToHex, parseAbi, toHex } from "viem";
import type { Call } from "../tx";

/**
 * Ladder: a row of CoW Protocol limit orders, one per price step. Nothing of ours is on chain. The wallet makes ONE
 * transaction: wrap the ETH being sold, let CoW's vault relayer take exactly the ladder's total, and switch each
 * order on (GPv2Settlement.setPreSignature). A solver fills an order when the market reaches its price and takes
 * its cost out of the price above the limit: no relay, no fee coin. Off is the same call with false.
 *
 * CoW's API only carries the orders to the solvers. The order ids are worked out here from what is on screen, never
 * taken from the API, and an order the API lists is used only when its id is the hash of what it says.
 */
export const SETTLEMENT: Address = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
export const VAULT_RELAYER: Address = "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110";
/** How CoW names the network's own coin as what you get. */
export const NATIVE: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

export type Net = { api: string; weth: Address; usdc: Address; /** Chainlink ETH / USD, 8 decimals */ feed: Address; /** Chainlink USDC / USD */ usdcFeed: Address };
export const NETS: Record<number, Net> = {
  1: { api: "mainnet", weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", feed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", usdcFeed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6" },
  8453: { api: "base", weth: "0x4200000000000000000000000000000000000006", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", feed: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", usdcFeed: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B" },
};
export const apiUrl = (chainId: number) => `https://api.cow.fi/${NETS[chainId].api}/api/v1`;

/** The most steps a wallet has waiting: one transaction switches a whole ladder on. */
export const MAX_STEPS = 10;
/** How long a step waits for its price. */
export const VALID_S = 180 * 24 * 3600;

export const abi = parseAbi([
  "function setPreSignature(bytes orderUid, bool signed)",
  "function preSignature(bytes orderUid) view returns (uint256)",
  "function filledAmount(bytes orderUid) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function deposit() payable",
  "function withdraw(uint256 amount)",
  "function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)",
]);

/** sell: ETH for USDC as the price rises. buy: USDC for ETH as it falls. */
export type Side = "sell" | "buy";
export type Order = { sellToken: Address; buyToken: Address; receiver: Address; sellAmount: bigint; buyAmount: bigint; validTo: number; appData: Hex };

export const APP_DATA = JSON.stringify({ appCode: "Instant Wallet Ladder", metadata: { orderClass: { orderClass: "limit" } }, version: "1.3.0" });
export const APP_DATA_HASH = keccak256(toHex(APP_DATA));

/** CoW's own hash of an order: always a sell of the whole amount, all or nothing, no fee field. */
export function orderDigest(chainId: number, o: Order): Hex {
  return hashTypedData({
    domain: { name: "Gnosis Protocol", version: "v2", chainId, verifyingContract: SETTLEMENT },
    types: {
      Order: [
        { name: "sellToken", type: "address" }, { name: "buyToken", type: "address" }, { name: "receiver", type: "address" },
        { name: "sellAmount", type: "uint256" }, { name: "buyAmount", type: "uint256" }, { name: "validTo", type: "uint32" },
        { name: "appData", type: "bytes32" }, { name: "feeAmount", type: "uint256" }, { name: "kind", type: "string" },
        { name: "partiallyFillable", type: "bool" }, { name: "sellTokenBalance", type: "string" }, { name: "buyTokenBalance", type: "string" },
      ],
    },
    primaryType: "Order",
    message: { ...o, feeAmount: 0n, kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20" },
  });
}
/** The id the settlement contract knows an order by: its hash, its owner, its last second. */
export const orderUid = (chainId: number, o: Order, owner: Address): Hex => concat([orderDigest(chainId, o), owner, numberToHex(o.validTo, { size: 4 })]);

export type Step = { price: number; sell: bigint; buy: bigint };

/**
 * The ladder's steps. sell: `each` wei of ETH at first, first + gap, … dollars. buy: `each` of USDC (6 decimals) at
 * first, first - gap, … A price is dollars per ETH, to the cent.
 */
export function steps(side: Side, each: bigint, first: number, gap: number, count: number): Step[] {
  const out: Step[] = [];
  for (let i = 0; i < count; i++) {
    const price = Math.round((side === "sell" ? first + gap * i : first - gap * i) * 100) / 100;
    if (!(price > 0)) break;
    const cents = BigInt(Math.round(price * 100));
    // USDC has 6 decimals, ETH 18: 1 ETH at $1 is 1e6 units for 1e18 wei
    out.push(side === "sell" ? { price, sell: each, buy: (each * cents) / 10n ** 14n } : { price, sell: each, buy: (each * 10n ** 14n) / cents });
  }
  return out;
}

export function orderOf(chainId: number, side: Side, s: Step, safe: Address, validTo: number): Order {
  const n = NETS[chainId];
  return side === "sell"
    ? { sellToken: n.weth, buyToken: n.usdc, receiver: safe, sellAmount: s.sell, buyAmount: s.buy, validTo, appData: APP_DATA_HASH }
    : { sellToken: n.usdc, buyToken: NATIVE, receiver: safe, sellAmount: s.sell, buyAmount: s.buy, validTo, appData: APP_DATA_HASH };
}

const call = (to: Address, functionName: any, args: any[], value?: bigint): Call => ({ to, value, data: encodeFunctionData({ abi, functionName, args } as any) });

/** What the wallet already has for the coin being sold: `waiting` is what this app's own orders still to fill will take. */
export type Held = { eth: bigint; coin: bigint; allowance: bigint; waiting: bigint };

/**
 * What CoW has been promised of the coin: what it may take, when that is more than this app's own orders need (the
 * Daily app and the Ladder share the one approval, and a fill lowers it by itself). Never an unlimited approval
 * someone set elsewhere: then only this app's own orders count.
 */
const LOTS = 2n ** 128n;
export const promised = (h: Held): bigint => (h.allowance > h.waiting && h.allowance < LOTS ? h.allowance : h.waiting);
/** What CoW must be able to take after `add` more is ordered and `freed` is taken off, and whether to say so on chain. */
export function needs(h: Held, add: bigint, freed: bigint): { need: bigint; approve: boolean } {
  const base = promised(h);
  const need = (base > freed ? base - freed : 0n) + add;
  return { need, approve: h.allowance < LOTS && h.allowance !== need };
}

/**
 * The one transaction that places a ladder: wrap what's missing (sell), let CoW take the steps' total on top of what
 * the waiting steps need, switch each order on. Throws when the wallet doesn't hold enough.
 */
export function placeCalls(chainId: number, side: Side, orders: Order[], safe: Address, h: Held): Call[] {
  const n = NETS[chainId];
  const coin = side === "sell" ? n.weth : n.usdc;
  const { need, approve } = needs(h, orders.reduce((a, o) => a + o.sellAmount, 0n), 0n);
  const calls: Call[] = [];
  if (need > h.coin) {
    if (side === "buy" || need - h.coin > h.eth) throw new Error("That is more than you have.");
    calls.push(call(n.weth, "deposit", [], need - h.coin));
  }
  if (approve) calls.push(call(coin, "approve", [VAULT_RELAYER, need]));
  for (const o of orders) calls.push(call(SETTLEMENT, "setPreSignature", [orderUid(chainId, o, safe), true]));
  return calls;
}

/**
 * Take steps off: switch each order off, lower what CoW may take to what the steps left need, and (sell) turn the
 * freed wrapped ETH back into ETH.
 */
export function removeCalls(chainId: number, side: Side, gone: { uid: Hex; left: bigint }[], h: Held): Call[] {
  const n = NETS[chainId];
  const freed = gone.reduce((a, g) => a + g.left, 0n);
  const { need, approve } = needs(h, 0n, freed);
  const calls = gone.map(g => call(SETTLEMENT, "setPreSignature", [g.uid, false]));
  if (approve) calls.push(call(side === "sell" ? n.weth : n.usdc, "approve", [VAULT_RELAYER, need]));
  const back = h.coin > need ? (h.coin - need < freed ? h.coin - need : freed) : 0n;
  if (side === "sell" && back > 0n) calls.push(call(n.weth, "withdraw", [back]));
  return calls;
}

const body = (o: Order, from: Address) => ({
  sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), validTo: o.validTo,
  feeAmount: "0", kind: "sell", partiallyFillable: false, sellTokenBalance: "erc20", buyTokenBalance: "erc20",
  appData: APP_DATA, appDataHash: APP_DATA_HASH, signingScheme: "presign", signature: from, from,
});

/** CoW's refusals in our words: one short line. */
function why(j: any): string {
  const t = String(j?.errorType || "");
  if (t === "TooManyLimitOrders") return "CoW has too many orders from this wallet. Remove some first.";
  if (t === "SellAmountDoesNotCoverFee") return "Each step is too small to fill.";
  if (t === "NoLiquidity" || t === "UnsupportedToken") return "CoW can't trade this coin.";
  return String(j?.description || j?.errorType || "CoW didn't answer.").slice(0, 120);
}

/** Hand the orders to CoW's solvers. They do nothing until the wallet's transaction switches them on. */
export async function announce(chainId: number, orders: Order[], safe: Address): Promise<void> {
  for (const o of orders) {
    const uid = orderUid(chainId, o, safe);
    const r = await fetch(`${apiUrl(chainId)}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body(o, safe)), signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => null);
    if (r.ok && typeof j === "string" && j.toLowerCase() === uid.toLowerCase()) continue;
    if (j?.errorType === "DuplicatedOrder") continue; // announced before, never switched on
    throw new Error(r.ok ? "CoW answered with another order." : why(j));
  }
}

export type Listed = { uid: Hex; side: Side; price: number; sell: bigint; buy: bigint; validTo: number; status: "open" | "fulfilled" | "cancelled" | "expired" | "presignaturePending"; got: bigint; at: number };

/**
 * This wallet's ladder steps, as CoW lists them, newest first. Only an order of this app, in ETH and USDC, whose id
 * is the hash of what the API says it is: a lying API can hide a step, never show one that isn't there.
 */
export async function listed(chainId: number, safe: Address): Promise<Listed[]> {
  const n = NETS[chainId];
  const r = await fetch(`${apiUrl(chainId)}/account/${safe}/orders?limit=200`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error("CoW didn't answer.");
  const out: Listed[] = [];
  for (const x of (await r.json()) as any[]) {
    try {
      if (x.appData !== APP_DATA_HASH || x.kind !== "sell" || x.partiallyFillable || x.signingScheme !== "presign") continue;
      const o: Order = { sellToken: getAddress(x.sellToken), buyToken: getAddress(x.buyToken), receiver: getAddress(x.receiver), sellAmount: BigInt(x.sellAmount), buyAmount: BigInt(x.buyAmount), validTo: Number(x.validTo), appData: APP_DATA_HASH };
      const side: Side | null = o.sellToken === n.weth && o.buyToken === n.usdc ? "sell" : o.sellToken === n.usdc && o.buyToken === NATIVE ? "buy" : null;
      if (!side || o.receiver !== getAddress(safe) || BigInt(x.feeAmount) !== 0n || orderUid(chainId, o, safe).toLowerCase() !== String(x.uid).toLowerCase()) continue;
      const eth = side === "sell" ? o.sellAmount : o.buyAmount, usd = side === "sell" ? o.buyAmount : o.sellAmount;
      out.push({ uid: x.uid, side, price: Math.round(Number((usd * 10n ** 14n) / eth)) / 100, sell: o.sellAmount, buy: o.buyAmount, validTo: o.validTo, status: x.status, got: BigInt(x.executedBuyAmount ?? 0), at: Date.parse(x.creationDate) });
    } catch {
      // not one of ours
    }
  }
  return out;
}
