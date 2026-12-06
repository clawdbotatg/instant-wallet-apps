import { type Address, encodeFunctionData, parseAbi, zeroAddress } from "viem";
import type { Call } from "../tx";

/**
 * Allowance: let another wallet take up to an amount of a coin each day, week or month. It is Safe's own
 * AllowanceModule (the one behind Safe{Wallet}'s spending limits), v0.1.0, the same address on Base and Ethereum.
 * Nothing of ours is on chain and nothing runs: the other wallet takes the money itself, when it wants.
 *
 * The giving wallet must have the module on (the wallet offers it over the app: an app can't call into the wallet). Then one transaction
 * names the other wallet and sets its allowance. The module can only send that coin, up to that amount a period.
 */
export const MODULE: Address = "0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134";
/** The network's own coin, as the module names it. */
export const ETH = zeroAddress;
export const PERIODS = { Day: 1440, Week: 10080, Month: 43200 } as const; // minutes; the module holds up to 65,535
export const MAX_AMOUNT = 2n ** 96n - 1n;

export const abi = parseAbi([
  "function addDelegate(address delegate)",
  "function removeDelegate(address delegate, bool removeAllowances)",
  "function setAllowance(address delegate, address token, uint96 allowanceAmount, uint16 resetTimeMin, uint32 resetBaseMin)",
  "function deleteAllowance(address delegate, address token)",
  "function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)",
  "function getDelegates(address safe, uint48 start, uint8 pageSize) view returns (address[] results, uint48 next)",
  "function getTokens(address safe, address delegate) view returns (address[])",
  "function getTokenAllowance(address safe, address delegate, address token) view returns (uint256[5])",
  "function isModuleEnabled(address module) view returns (bool)",
]);

/** One allowance as the module holds it. `left` counts a period that has rolled over as fresh. */
export type Allowance = { token: Address; amount: bigint; spent: bigint; everyMin: number; lastMin: number; left: bigint };
export function allowanceOf(token: Address, a: readonly bigint[], nowS: number): Allowance {
  const [amount, spent, everyMin, lastMin] = [a[0], a[1], Number(a[2]), Number(a[3])];
  const fresh = everyMin > 0 && lastMin <= Math.floor(nowS / 60) - everyMin; // the module forgets what was spent then
  const used = fresh ? 0n : spent;
  return { token, amount, spent: used, everyMin, lastMin, left: amount > used ? amount - used : 0n };
}

const call = (functionName: any, args: any[]): Call => ({ to: MODULE, data: encodeFunctionData({ abi, functionName, args } as any) });

/** Give `who` an allowance: name them to the module (once), then the coin, the amount and how often it refills. */
export function giveCalls(who: Address, token: Address, amount: bigint, everyMin: number, known: boolean): Call[] {
  if (amount <= 0n || amount > MAX_AMOUNT) throw new Error("That amount doesn't fit.");
  return [...(known ? [] : [call("addDelegate", [who])]), call("setAllowance", [who, token, amount, everyMin, 0])];
}
/** Take one allowance away. */
export const endCalls = (who: Address, token: Address): Call[] => [call("deleteAllowance", [who, token])];
/** Take from an allowance `from` gave this wallet: the module sends the coin from their wallet to this one. */
export const takeCalls = (from: Address, token: Address, amount: bigint, me: Address): Call[] => [call("executeAllowanceTransfer", [from, token, me, amount, zeroAddress, 0n, me, "0x"])];
