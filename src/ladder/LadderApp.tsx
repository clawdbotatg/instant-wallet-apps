import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { formatEther, formatUnits, parseEther, parseUnits, type Address, type Hex, type PublicClient } from "viem";
import { Box, Field, Gate, Get, Go, Net, Only, Progress, Remove, Result, Row, Rows, Tabs } from "../ui";
import { errText, sendCalls, waitReceipt, type Call } from "../tx";
import { MAX_STEPS, NETS, SETTLEMENT, VALID_S, VAULT_RELAYER, abi, announce, listed, orderOf, placeCalls, promised, removeCalls, steps, type Held, type Listed, type Side } from "./cow";

export function LadderApp() {
  return (
    <Gate title="Ladder">
      {({ address, chainId }) => (NETS[chainId] ? <Ladder key={chainId} safe={address} chainId={chainId} /> : <Only app="Ladder" nets={[8453, 1]} />)}
    </Gate>
  );
}

type Mine = Listed & { state: "waiting" | "done" };

/** The wallet's coins, the price, and its steps: CoW's list says which orders there are, the chain says how each stands. */
async function read(client: PublicClient, chainId: number, safe: Address) {
  const n = NETS[chainId];
  const [eth, r, list] = await Promise.all([
    client.getBalance({ address: safe }),
    client.multicall({
      allowFailure: false,
      contracts: [
        { address: n.feed, abi, functionName: "latestRoundData" },
        { address: n.weth, abi, functionName: "balanceOf", args: [safe] },
        { address: n.usdc, abi, functionName: "balanceOf", args: [safe] },
        { address: n.weth, abi, functionName: "allowance", args: [safe, VAULT_RELAYER] },
        { address: n.usdc, abi, functionName: "allowance", args: [safe, VAULT_RELAYER] },
      ],
    }),
    listed(chainId, safe).catch(() => null),
  ]);
  const now = Date.now() / 1000;
  const live = (list ?? []).filter(o => o.status !== "cancelled" && o.validTo > now);
  const on = live.length
    ? await client.multicall({
        allowFailure: false,
        contracts: live.flatMap(o => [
          { address: SETTLEMENT, abi, functionName: "preSignature", args: [o.uid] } as const,
          { address: SETTLEMENT, abi, functionName: "filledAmount", args: [o.uid] } as const,
        ]),
      })
    : [];
  const mine: Mine[] = [];
  live.forEach((o, i) => {
    const filled = (on[i * 2 + 1] as bigint) >= o.sell;
    if (filled) mine.push({ ...o, state: "done" });
    else if ((on[i * 2] as bigint) !== 0n) mine.push({ ...o, state: "waiting" });
  });
  // waiting first, each kind in the order its price is reached
  mine.sort((a, b) => (a.state === b.state ? (a.side === b.side ? (a.side === "sell" ? a.price - b.price : b.price - a.price) : a.side === "sell" ? -1 : 1) : a.state === "waiting" ? -1 : 1));
  const waiting = (side: Side) => mine.filter(o => o.side === side && o.state === "waiting").reduce((a, o) => a + o.sell, 0n);
  const held: Record<Side, Held> = {
    sell: { eth, coin: r[1] as bigint, allowance: r[3] as bigint, waiting: waiting("sell") },
    buy: { eth, coin: r[2] as bigint, allowance: r[4] as bigint, waiting: waiting("buy") },
  };
  return { price: Number((r[0] as readonly bigint[])[1]) / 1e8, held, mine, cow: list !== null };
}

function Ladder({ safe, chainId }: { safe: Address; chainId: number }) {
  const client = usePublicClient({ chainId: chainId as 1 | 8453 }) as unknown as PublicClient;
  const [side, setSide] = useState<Side>("sell");
  const [each, setEach] = useState("");
  const [gap, setGap] = useState("50");
  const [from, setFrom] = useState("");
  const [count, setCount] = useState("4");
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text?: string } | null>(null);
  const [t0] = useState(Date.now);
  // steps fill by themselves: read again every 15 s
  const q = useQuery({ queryKey: ["ladder", chainId, safe], refetchInterval: 15_000, queryFn: () => read(client, chainId, safe) });
  const d = q.data;

  const sell = side === "sell";
  const g = Number(gap), n = Math.floor(Number(count));
  // where the ladder starts when the box is empty: the next step past today's price
  const auto = d && g > 0 ? (sell ? Math.floor(d.price / g) * g + g : Math.ceil(d.price / g) * g - g) : 0;
  const first = from ? Number(from.replace(/,/g, "")) : auto;
  let amount: bigint | null = null;
  try {
    amount = each ? (sell ? parseEther(each.replace(/,/g, "")) : parseUnits(each.replace(/,/g, ""), 6)) : null;
  } catch {
    amount = null;
  }
  const open = d ? d.mine.filter(o => o.state === "waiting") : [];
  const room = MAX_STEPS - open.length;
  const plan = amount && amount > 0n && g > 0 && first > 0 && n > 0 ? steps(side, amount, first, g, Math.min(n, MAX_STEPS)) : [];
  const total = plan.reduce((a, s) => a + s.sell, 0n);
  const h = d?.held[side];
  const have = h ? (sell ? h.eth + h.coin : h.coin) - promised(h) : 0n;
  const past = !!d && (sell ? first <= d.price : first >= d.price);
  const wrong =
    !d || !plan.length ? null
    : past ? `That price is ${sell ? "under" : "over"} today's. It would ${sell ? "sell" : "buy"} now.`
    : n > room ? (room > 0 ? `${room} more steps at most.` : "Remove a step first.")
    : total > (have > 0n ? have : 0n) ? "That is more than you have."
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
      if (rc.status === "success") setEach("");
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
      const orders = plan.map(s => orderOf(chainId, side, s, safe, Math.floor(Date.now() / 1000) + VALID_S));
      const calls = placeCalls(chainId, side, orders, safe, now.held[side]);
      await announce(chainId, orders, safe);
      return calls;
    });
  const remove = (gone: Mine[]) =>
    run(async () => {
      const now = await read(client, chainId, safe);
      return (["sell", "buy"] as const).flatMap(s => {
        const mine = gone.filter(o => o.side === s);
        return mine.length ? removeCalls(chainId, s, mine.map(o => ({ uid: o.uid as Hex, left: o.sell })), now.held[s]) : [];
      });
    });

  const idle = !busy && waiting === null;
  return (
    <div className="stack">
      <Tabs options={["sell", "buy"] as const} value={side} label={s => (s === "sell" ? "Sell as ETH rises" : "Buy as ETH falls")} onChange={s => (setSide(s), setEach(""), setFrom(""), setMsg(null))} />
      <p className="fine">
        ETH is <b>{d ? usd(d.price) : "…"}</b> on <Net chainId={chainId} />. You have <b>{h ? (sell ? eth(have > 0n ? have : 0n) : `$${usdc(have > 0n ? have : 0n)}`) : "…"}</b>
      </p>
      <div className="card stack">
        <Field name="Each step">
          <Box inputMode="decimal" placeholder="0" unit={sell ? "ETH" : "USDC"} value={each} onChange={e => setEach(e.target.value)} />
        </Field>
        <Field name={sell ? "Every time ETH gains" : "Every time ETH drops"}>
          <Box inputMode="decimal" placeholder="50" unit="$" value={gap} onChange={e => setGap(e.target.value)} />
        </Field>
        <Field name="Starting at">
          <Box inputMode="decimal" placeholder={auto ? auto.toLocaleString("en-US") : "0"} unit="$" value={from} onChange={e => setFrom(e.target.value)} />
        </Field>
        <Field name="Steps">
          <Box inputMode="numeric" placeholder="4" value={count} onChange={e => setCount(e.target.value)} />
        </Field>
        {plan.length > 0 && (
          <Rows>
            {plan.map(s => (
              <Row key={s.price} title={usd(s.price)} sub={sell ? `Sell ${eth(s.sell)}` : `Pay $${usdc(s.sell)}`} right={<Get>{sell ? `${usdc(s.buy)} USDC` : eth(s.buy)}</Get>} />
            ))}
          </Rows>
        )}
        {wrong && <p className="err">{wrong}</p>}
        {waiting !== null ? (
          <Progress startedAt={waiting} ms={chainId === 1 ? 20000 : 6000} label="Waiting for the network" />
        ) : (
          <Go busy={busy} disabled={!idle || !plan.length || !!wrong || !d?.cow} onClick={place}>
            {plan.length > 1 ? `Place ${plan.length} steps` : plan.length ? "Place 1 step" : "Place steps"}
          </Go>
        )}
        <Result msg={msg} />
        <p className="fine">A step waits up to {VALID_S / 86400} days for its price. CoW Protocol fills it: its cost is in the price.</p>
      </div>
      {q.isLoading && <Progress startedAt={t0} ms={3000} label="Getting your steps" />}
      {d && !d.cow && <p className="err">CoW isn&apos;t answering. Your steps can&apos;t be listed.</p>}
      {d && d.mine.length > 0 && (
        <>
          <h2>Your steps</h2>
          <Rows>
            {d.mine.map(o => {
              const what = o.side === "sell" ? `Sell ${eth(o.sell)}` : `Pay $${usdc(o.sell)}`;
              const gets = o.side === "sell" ? `${usdc(o.state === "done" && o.got ? o.got : o.buy)} USDC` : eth(o.state === "done" && o.got ? o.got : o.buy);
              return o.state === "done" ? (
                <Row key={o.uid} title={usd(o.price)} sub={`✓ Executed · ${what}`} right={<Get>{gets}</Get>} />
              ) : (
                <Row key={o.uid} title={usd(o.price)} sub={what} right={gets} end={<Remove disabled={!idle} onClick={() => remove([o])} />} />
              );
            })}
          </Rows>
          {open.length > 1 && (
            <div className="row">
              <span className="grow fine">Remove all {open.length}</span>
              <Remove label="Remove all" disabled={!idle} onClick={() => remove(open)} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usdc = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const eth = (v: bigint) => `${Number(formatEther(v)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;
