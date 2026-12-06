import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { formatEther, formatUnits, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { Box, Field, Gate, Get, Go, KV, Net, Only, Progress, Remove, Result, Row, Rows } from "../ui";
import { errText, sendCalls, waitReceipt, type Call } from "../tx";
import { NETS, SETTLEMENT, VAULT_RELAYER, abi as coin, orderUid, promised, type Held } from "../ladder/cow";
import { COMPOSABLE, abi, hashOf, placed, ready } from "../daily/twap";
import { MAX_STOPS, VALID_S, announce, orderOf, placeCalls, removeCalls, stopOf, type Stop } from "./stoploss";

export function StopApp() {
  return (
    <Gate title="Stop loss">
      {({ address, chainId }) => (NETS[chainId] ? <Stops key={chainId} safe={address} chainId={chainId} /> : <Only app="Stop loss" nets={[8453, 1]} />)}
    </Gate>
  );
}

type Mine = Stop & { hash: Hex; done: boolean; over: boolean };

/** The wallet's ETH, the price, whether it can hold a stop, and its stops: from ComposableCoW's events, counted only
 * while ComposableCoW still holds them; sold or not comes from the settlement contract, under an id worked out here. */
async function read(client: PublicClient, chainId: number, safe: Address) {
  const n = NETS[chainId];
  const [eth, isReady, r, list] = await Promise.all([
    client.getBalance({ address: safe }),
    ready(client, chainId, safe),
    client.multicall({
      allowFailure: false,
      contracts: [
        { address: n.feed, abi: coin, functionName: "latestRoundData" },
        { address: n.weth, abi: coin, functionName: "balanceOf", args: [safe] },
        { address: n.weth, abi: coin, functionName: "allowance", args: [safe, VAULT_RELAYER] },
      ],
    }),
    placed(client, chainId, safe),
  ]);
  const found = new Map<Hex, Stop>();
  for (const x of list ?? []) {
    const s = stopOf(chainId, x, safe);
    if (s) found.set(hashOf(x), s);
  }
  const all = [...found.entries()];
  const st = all.length
    ? await client.multicall({
        allowFailure: false,
        contracts: all.flatMap(([hash, s]) => [
          { address: COMPOSABLE, abi, functionName: "singleOrders", args: [safe, hash] } as const,
          { address: SETTLEMENT, abi: coin, functionName: "filledAmount", args: [orderUid(chainId, orderOf(chainId, s, safe), safe)] } as const,
        ]),
      })
    : [];
  const now = Date.now() / 1000;
  const mine: Mine[] = all.map(([hash, s], i) => ({ ...s, hash, on: st[i * 2] as boolean, done: (st[i * 2 + 1] as bigint) >= s.sell, over: s.validTo < now })).filter(m => m.on);
  // waiting first, the nearest line on top
  mine.sort((a, b) => (a.done === b.done ? b.line - a.line : a.done ? 1 : -1));
  const held: Held = { eth, coin: r[1] as bigint, allowance: r[2] as bigint, waiting: mine.filter(m => !m.done).reduce((a, m) => a + m.sell, 0n) };
  return { price: Number((r[0] as readonly bigint[])[1]) / 1e8, held, mine, ready: isReady, listed: list !== null };
}

const num = (s: string) => Number(s.replace(/,/g, ""));

function Stops({ safe, chainId }: { safe: Address; chainId: number }) {
  const client = usePublicClient({ chainId: chainId as 1 | 8453 }) as unknown as PublicClient;
  const [amt, setAmt] = useState("");
  const [at, setAt] = useState("");
  const [min, setMin] = useState("");
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text?: string } | null>(null);
  const [t0] = useState(Date.now);
  const q = useQuery({ queryKey: ["stop", chainId, safe], refetchInterval: x => (x.state.data && !x.state.data.ready ? 4_000 : 30_000), queryFn: () => read(client, chainId, safe) });
  const d = q.data;

  // when the boxes are empty: a line a tenth under today's price, a floor a twentieth under the line
  const autoLine = d ? Math.round(d.price * 0.9) : 0;
  const line = at ? num(at) : autoLine;
  const autoFloor = line > 0 ? Math.round(line * 0.95) : 0;
  const floor = min ? num(min) : autoFloor;
  let sell: bigint | null = null;
  try {
    sell = amt ? parseEther(amt.replace(/,/g, "")) : null;
  } catch {
    sell = null;
  }
  // USDC has 6 decimals, ETH 18: 1 ETH at $1 is 1e6 units for 1e18 wei
  const least = sell && floor > 0 ? (sell * BigInt(Math.round(floor * 100))) / 10n ** 14n : 0n;
  const ok = !!sell && sell > 0n && line > 0 && least > 0n;
  const h = d?.held;
  const free = h ? h.eth + h.coin - promised(h) : 0n;
  const have = free > 0n ? free : 0n;
  const wrong =
    !d || !ok ? null
    : line >= d.price ? "ETH is under that now. It would sell now."
    : floor > line ? "That is over the line. It could never sell."
    : d.mine.filter(m => !m.done).length >= MAX_STOPS ? "Remove a stop first."
    : sell! > have ? "That is more than you have."
    : null;

  async function run(make: () => Promise<Call[]>) {
    setMsg(null);
    setBusy(true);
    try {
      const hash = await sendCalls(await make());
      setBusy(false);
      setWaiting(Date.now());
      const rc = await waitReceipt(client, hash);
      setMsg(rc.status === "success" ? { ok: true } : { ok: false, text: "It failed on chain." });
      if (rc.status === "success") setAmt("");
      await q.refetch();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
      setWaiting(null);
    }
  }
  const place = () =>
    run(async () => {
      const now = await read(client, chainId, safe);
      if (!now.ready) throw new Error("Turn on standing orders first.");
      await announce(chainId);
      const s: Stop = { sell: sell!, line, least, validTo: Math.floor(Date.now() / 1000) + VALID_S };
      return placeCalls(chainId, s, safe, toHex(crypto.getRandomValues(new Uint8Array(32))), now.held);
    });
  const remove = (o: Mine) =>
    run(async () => {
      const now = await read(client, chainId, safe);
      const cur = now.mine.find(m => m.hash === o.hash);
      if (!cur) throw new Error("That stop is already gone.");
      return removeCalls(chainId, cur.hash, cur.done ? 0n : cur.sell, now.held);
    });

  const idle = !busy && waiting === null;
  return (
    <div className="stack">
      <p className="fine">
        ETH is <b>{d ? usd(d.price) : "…"}</b> on <Net chainId={chainId} />. You have <b>{h ? eth(have) : "…"}</b>
      </p>
      <div className="card stack">
        <Field name="Sell">
          <Box inputMode="decimal" placeholder="0" unit="ETH" value={amt} onChange={e => setAmt(e.target.value)} />
        </Field>
        <Field name="If ETH drops to">
          <Box inputMode="decimal" placeholder={autoLine ? autoLine.toLocaleString("en-US") : "0"} unit="$" value={at} onChange={e => setAt(e.target.value)} />
        </Field>
        <Field name="But never for less than">
          <Box inputMode="decimal" placeholder={autoFloor ? autoFloor.toLocaleString("en-US") : "0"} unit="$ per ETH" value={min} onChange={e => setMin(e.target.value)} />
        </Field>
        {ok && <KV rows={[["You get at least", `${usdc(least)} USDC`]]} />}
        {wrong && <p className="err">{wrong}</p>}
        {d && !d.ready && <p className="err">Turn on standing orders.</p>}
        {waiting !== null ? (
          <Progress startedAt={waiting} ms={chainId === 1 ? 20000 : 6000} label="Waiting for the network" />
        ) : (
          <Go busy={busy} disabled={!idle || !ok || !!wrong || !d?.ready} onClick={place}>
            Place stop
          </Go>
        )}
        <Result msg={msg} />
        <p className="fine">
          Waits up to {VALID_S / 86400} days. The price is Chainlink&apos;s. CoW Protocol sells it: its cost is in the price. If ETH falls past your least price before it sells, it waits.
        </p>
      </div>
      {q.isLoading && <Progress startedAt={t0} ms={3000} label="Getting your stops" />}
      {d && !d.listed && <p className="err">Your stops can&apos;t be listed right now.</p>}
      {d && d.mine.length > 0 && (
        <>
          <h2>Your stops</h2>
          <Rows>
            {d.mine.map(o => (
              <Row
                key={o.hash}
                title={`${eth(o.sell)} at ${usd0(o.line)}`}
                sub={o.done ? "✓ Executed" : o.over ? "ended" : `never under ${usd0(Number(formatUnits(o.least, 6)) / Number(formatEther(o.sell)))}`}
                right={o.done ? <Get>{`${usdc(o.least)} USDC`}</Get> : `${usdc(o.least)} USDC`}
                end={<Remove disabled={!idle} onClick={() => remove(o)} />}
              />
            ))}
          </Rows>
        </>
      )}
    </div>
  );
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Dollars, with cents only when there are some. */
const usd0 = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const usdc = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const eth = (v: bigint) => `${Number(formatEther(v)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;
