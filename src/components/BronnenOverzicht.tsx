import React, { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../lib/utils';
import { AuditForecastDoc, AuditObsDoc, AuditParam, Pair, PARAMS } from '../utils/forecastAudit';
import { V2_SOURCE } from '../utils/forecastV2';

/**
 * Bronnenoverzicht: welke bron voorspelt de zee het best, in één oogopslag.
 * Ranglijst met bandbreedte en ijklijnen, te hoog/te laag, alle vooruitkijktijden,
 * tijdreeks, welke bronnen elkaars data overnemen en wat er per dag is vastgelegd.
 * Rekent op dezelfde vergelijkingen (pairs) en metingen als de rest van de audit.
 */

type Group = 'model' | 'nzsurf' | 'platform';
type Param = Extract<AuditParam, 'hs' | 'windKn' | 'windDir' | 'tp'>;
const PARAM_KEYS: Param[] = ['hs', 'windKn', 'windDir', 'tp'];
const DEC: Record<Param, number> = { hs: 2, windKn: 1, windDir: 0, tp: 1 };
const MIN_N = 50;

const BUCKETS = [
  { label: '0–6 u', min: 0.01, max: 6 },
  { label: '6–24 u', min: 6, max: 24 },
  { label: 'dag 2', min: 24, max: 48 },
  { label: 'dag 3', min: 48, max: 72 },
  { label: 'dag 4–5', min: 72, max: 120 },
  { label: 'dag 6–7', min: 120, max: 169 },
];
const bucketOf = (lead: number) => BUCKETS.findIndex(b => lead >= b.min && lead < b.max);

const GROUP: Record<Group, { name: string; color: string; shape: 'circle' | 'diamond' | 'square'; about: string }> = {
  model: { name: 'Weermodellen', color: '#2c5a86', shape: 'circle', about: 'Ruwe uitvoer van de rekenmodellen van weerdiensten, via Open-Meteo.' },
  nzsurf: { name: 'NzSurf', color: '#c2410c', shape: 'diamond', about: 'Je eigen algoritme. Alleen v2 live telt als eerlijke toets.' },
  platform: { name: 'Apps en sites', color: '#2a7565', shape: 'square', about: 'Wat surfers in apps en op sites zien. Alleen meetlat, nooit invoer voor NzSurf.' },
};
const ABOUT: Record<string, string> = {
  ecmwf: 'Europees centrum · golf WAM, wind IFS (0,25°)',
  'ecmwf-sea': 'ECMWF IFS-wind, rasterpunt op zee i.p.v. land',
  dwd: 'Duitse weerdienst · golf EWAM, wind ICON',
  meteofrance: 'Franse weerdienst · golf MFWAM, wind Arpège/Arome',
  gfs: 'Amerikaanse weerdienst · golf GFS-Wave, wind GFS',
  knmi: 'Nederlandse weerdienst · alleen wind, fijn raster',
  openmeteo: 'Open-Meteo kiest per plek zelf een model (telt niet mee in ranglijsten)',
  stormglass: 'Stormglass, mix van modellen',
  nzsurf: 'Eigen algoritme, basis (v1)',
  'nzsurf-v2-live': 'Wat de app echt toonde, vastgelegd op het moment zelf',
  [V2_SOURCE]: 'Achteraf berekend met de huidige regels',
  surfline: 'Commercieel platform (VS), eigen model',
  windfinder: 'Windplatform, standaardverwachting',
  'windfinder-super': 'Windplatform, fijnmazige verwachting',
  surfnerd: 'Surfplatform (SN Unity), gratis 3 dagen',
  wompy: 'NL-surfsite, één oordeel per dag',
  secretswell: 'App, handmatig meegekeken',
  seaforecast: 'Golf per 6 uur',
  breakfinder: 'Surfsite',
};
const SHORT: Record<string, string> = {
  ecmwf: 'ECMWF', 'ecmwf-sea': 'ECMWF zeecel', dwd: 'DWD', meteofrance: 'Météo-France', gfs: 'NOAA GFS', knmi: 'KNMI HARMONIE',
  openmeteo: 'Open-Meteo', nzsurf: 'NzSurf v1', 'nzsurf-v2-live': 'NzSurf v2 live', [V2_SOURCE]: 'NzSurf v2 nagerekend',
  surfline: 'Surfline', windfinder: 'Windfinder', 'windfinder-super': 'Windfinder Superforecast', surfnerd: 'surfnerd',
  wompy: 'Wompy', secretswell: 'Secret Swell', seaforecast: 'sea-forecast.com', breakfinder: 'breakfinder', stormglass: 'Stormglass',
};
const shortLabel = (id: string, label: string) => SHORT[id] ?? label.replace(/\s*\(.*\)\s*$/, '');
const groupOf = (source: string, kind: string): Group =>
  source.startsWith('nzsurf') ? 'nzsurf' : kind === 'site' ? 'platform' : 'model';

const fmt = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(d).replace('.', ','));
const nlDate = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
const angDiff = (a: number, b: number) => ((a - b) % 360 + 540) % 360 - 180;

function Marker({ group, size = 10 }: { group: Group; size?: number }) {
  const g = GROUP[group], h = size / 2;
  return (
    <svg width={size} height={size} aria-hidden className="shrink-0">
      {g.shape === 'circle' && <circle cx={h} cy={h} r={h} fill={g.color} />}
      {g.shape === 'square' && <rect width={size} height={size} fill={g.color} />}
      {g.shape === 'diamond' && <path d={`M${h} 0 L${size} ${h} L${h} ${size} L0 ${h}Z`} fill={g.color} />}
    </svg>
  );
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(320);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(e => setW(Math.round(e[0].contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function Pills<T extends string | number>({ value, options, onChange, label }: { value: T; options: { v: T; t: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(o => {
        const on = o.v === value;
        return (
          <button key={String(o.v)} role="radio" aria-checked={on} onClick={() => onChange(o.v)}
            className={cn('min-h-[40px] px-3 rounded-full border text-[13px] whitespace-nowrap cursor-pointer',
              on ? 'bg-[color:var(--tide-ink)] text-[color:var(--tide-sand)] border-[color:var(--tide-ink)] font-semibold' : 'bg-white text-slate-700 border-slate-300')}>
            {o.t}
          </button>
        );
      })}
    </div>
  );
}

function Block({ title, intro, children }: { title: string; intro?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h4 className="text-[15px] font-black text-slate-900">{title}</h4>
      {intro && <p className="text-[13px] text-slate-600">{intro}</p>}
      {children}
    </section>
  );
}

interface Metric { n: number; days: number; mae: number; bias: number; errs: { d: string; e: number }[] }
interface SrcInfo { id: string; label: string; group: Group; runs: number; maxLead: number; vars: Set<string>; first: string; last: string }

/** Fout per bron × onderdeel × vooruitkijktijd, uit dezelfde vergelijkingen als de audit. */
function useMetrics(pairs: Pair[]) {
  return useMemo(() => {
    const m = new Map<string, Metric>();
    for (const p of pairs) {
      if (!PARAM_KEYS.includes(p.param as Param)) continue;
      if (p.param === 'windDir' && (p.obsWindKn ?? 0) < 5) continue; // richting bij windstilte zegt niets
      const b = bucketOf(p.lead);
      if (b < 0) continue;
      const k = `${p.source}|${p.param}|${b}`;
      let x = m.get(k);
      if (!x) m.set(k, x = { n: 0, days: 0, mae: 0, bias: 0, errs: [] });
      x.errs.push({ d: p.runDate, e: p.err });
    }
    for (const x of m.values()) {
      x.n = x.errs.length;
      x.days = new Set(x.errs.map(e => e.d)).size;
      x.mae = x.errs.reduce((a, e) => a + Math.abs(e.e), 0) / x.n;
      x.bias = x.errs.reduce((a, e) => a + e.e, 0) / x.n;
    }
    return m;
  }, [pairs]);
}

/** 90%-bandbreedte van de MAE door hele ophaaldagen opnieuw te trekken (dagen hangen samen). */
function bootCi(errs: { d: string; e: number }[], R = 200): [number, number] | null {
  const byDay = new Map<string, number[]>();
  for (const { d, e } of errs) { if (!byDay.has(d)) byDay.set(d, []); byDay.get(d)!.push(Math.abs(e)); }
  const days = [...byDay.values()];
  if (days.length < 3) return null;
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const vals: number[] = [];
  for (let r = 0; r < R; r++) {
    let s = 0, n = 0;
    for (let i = 0; i < days.length; i++) { const d = days[Math.floor(rnd() * days.length)]; for (const v of d) { s += v; n++; } }
    vals.push(s / n);
  }
  vals.sort((a, b) => a - b);
  return [vals[Math.floor(0.05 * R)], vals[Math.ceil(0.95 * R) - 1]];
}

/** IJklijnen: laatste meting doortrekken (per vooruitkijktijd) en altijd het gemiddelde zeggen. */
function useBaselines(observations: AuditObsDoc[]) {
  return useMemo(() => {
    const obs = new Map<number, { hs?: number; windKn?: number }>();
    for (const d of observations) for (const p of d.points || []) obs.set(Math.round(Date.parse(p.t) / 3600e3), p);
    const out: Record<'hs' | 'windKn', { pers: (number | null)[]; clim: number | null }> = { hs: { pers: [], clim: null }, windKn: { pers: [], clim: null } };
    for (const v of ['hs', 'windKn'] as const) {
      const vals = [...obs.values()].map(p => p[v]).filter((x): x is number => typeof x === 'number');
      if (!vals.length) { out[v].pers = BUCKETS.map(() => null); continue; }
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      out[v].clim = vals.reduce((a, x) => a + Math.abs(x - mean), 0) / vals.length;
      out[v].pers = BUCKETS.map(b => {
        let s = 0, n = 0;
        for (const [k, p] of obs) {
          const now = p[v]; if (typeof now !== 'number') continue;
          for (let L = Math.max(1, Math.ceil(b.min)); L < b.max; L += 3) {
            const then = obs.get(k - L)?.[v];
            if (typeof then === 'number') { s += Math.abs(now - then); n++; }
          }
        }
        return n ? s / n : null;
      });
    }
    return out;
  }, [observations]);
}

/** Bronnen die (vrijwel) dezelfde getallen tonen: zelfde ophaaldag, zelfde uur. */
function useLineage(forecasts: AuditForecastDoc[]) {
  return useMemo(() => {
    const idx = new Map<string, Map<string, AuditForecastDoc['points'][number]>>();
    const ids = [...new Set(forecasts.map(f => f.source))].filter(s => s !== V2_SOURCE);
    for (const f of forecasts) idx.set(`${f.source}|${f.runDate}`, new Map((f.points || []).map(p => [p.t, p])));
    const links: { a: string; b: string; v: 'hs' | 'windKn'; share: number; n: number }[] = [];
    const runDates = [...new Set(forecasts.map(f => f.runDate))];
    for (const v of ['hs', 'windKn'] as const) {
      const tol = v === 'hs' ? 0.011 : 0.51;
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        let same = 0, tot = 0;
        for (const rd of runDates) {
          const A = idx.get(`${ids[i]}|${rd}`), B = idx.get(`${ids[j]}|${rd}`);
          if (!A || !B) continue;
          for (const [t, p] of A) {
            const q = B.get(t), x = p[v], y = q?.[v];
            if (typeof x === 'number' && typeof y === 'number') { tot++; if (Math.abs(x - y) <= tol) same++; }
          }
        }
        if (tot >= 200 && same / tot >= 0.9) links.push({ a: ids[i], b: ids[j], v, share: same / tot, n: tot });
      }
    }
    // Clusters per grootheid.
    const out: { v: 'hs' | 'windKn'; ids: string[]; share: number; n: number }[] = [];
    for (const v of ['hs', 'windKn'] as const) {
      const parent = new Map<string, string>();
      const find = (a: string): string => { const p = parent.get(a) ?? a; if (p === a) { parent.set(a, a); return a; } const r = find(p); parent.set(a, r); return r; };
      const ls = links.filter(l => l.v === v);
      ls.forEach(l => parent.set(find(l.a), find(l.b)));
      const groups = new Map<string, string[]>();
      [...parent.keys()].forEach(id => { const r = find(id); if (!groups.has(r)) groups.set(r, []); groups.get(r)!.push(id); });
      for (const g of groups.values()) {
        const rel = ls.filter(l => g.includes(l.a));
        if (rel.length) out.push({ v, ids: g, share: Math.min(...rel.map(l => l.share)), n: Math.max(...rel.map(l => l.n)) });
      }
    }
    return out;
  }, [forecasts]);
}

export function BronnenOverzicht({ forecasts, observations, pairs, spotName, periodLabel }: {
  forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; pairs: Pair[]; spotName: string; periodLabel: string;
}) {
  const [param, setParam] = useState<Param>('hs');
  const [b, setB] = useState(2);
  const [gsel, setGsel] = useState<'all' | Group>('all');
  const [showRecomputed, setShowRecomputed] = useState(false);
  const metrics = useMetrics(pairs);
  const base = useBaselines(observations);
  const lineage = useLineage(forecasts);

  const sources = useMemo(() => {
    const m = new Map<string, SrcInfo>();
    for (const f of forecasts) {
      let s = m.get(f.source);
      if (!s) m.set(f.source, s = { id: f.source, label: shortLabel(f.source, f.label), group: groupOf(f.source, f.kind), runs: 0, maxLead: 0, vars: new Set(), first: f.runDate, last: f.runDate });
      s.runs++; s.first = f.runDate < s.first ? f.runDate : s.first; s.last = f.runDate > s.last ? f.runDate : s.last;
      for (const p of f.points || []) {
        if (p.lead > s.maxLead) s.maxLead = p.lead;
        if (typeof p.hs === 'number') s.vars.add('golf');
        if (typeof p.windKn === 'number') s.vars.add('wind');
        if (typeof p.windDir === 'number') s.vars.add('richting');
        if (typeof p.tp === 'number') s.vars.add('periode');
      }
    }
    const order: Group[] = ['nzsurf', 'model', 'platform'];
    return [...m.values()].sort((a, c) => order.indexOf(a.group) - order.indexOf(c.group) || a.label.localeCompare(c.label));
  }, [forecasts]);
  const SRC = useMemo(() => new Map(sources.map(s => [s.id, s])), [sources]);
  const label = (id: string) => SRC.get(id)?.label ?? id;
  const visible = (s: SrcInfo) => (gsel === 'all' || s.group === gsel) && (showRecomputed || s.id !== V2_SOURCE);
  const get = (id: string, p: Param, bi: number) => metrics.get(`${id}|${p}|${bi}`);
  const prm = PARAMS.find(p => p.key === param)!;
  const dec = DEC[param];

  // ── Kernpunten ──
  const kern = useMemo(() => {
    const ranked = (p: Param, bi: number, excl: string[]) => sources
      .filter(s => !excl.includes(s.id) && (get(s.id, p, bi)?.n ?? 0) >= MIN_N)
      .sort((a, c) => get(a.id, p, bi)!.mae - get(c.id, p, bi)!.mae);
    const copies = new Set(lineage.filter(c => c.v === 'hs' && c.ids.includes('meteofrance')).flatMap(c => c.ids).filter(id => id !== 'meteofrance'));
    return {
      best06: ranked('hs', 0, [V2_SOURCE])[0],
      top2: ranked('hs', 2, [V2_SOURCE, ...copies]).slice(0, 4),
      wind: ranked('windKn', 1, [V2_SOURCE]),
      lowWind: sources.filter(s => s.group === 'model' && (get(s.id, 'windKn', 1)?.n ?? 0) >= MIN_N && (get(s.id, 'windKn', 1)?.bias ?? 0) < -4).map(s => s.label),
      copies,
    };
  }, [sources, metrics, lineage]);

  // ── Ranglijst ──
  const rows = useMemo(() => sources.filter(visible)
    .map(s => ({ s, m: get(s.id, param, b) }))
    .filter((r): r is { s: SrcInfo; m: Metric } => !!r.m && r.m.n > 0)
    .sort((a, c) => (a.m.n < MIN_N ? 1 : 0) - (c.m.n < MIN_N ? 1 : 0) || a.m.mae - c.m.mae)
    .map(r => ({ ...r, ci: r.m.n >= MIN_N ? bootCi(r.m.errs) : null })), [sources, metrics, param, b, gsel, showRecomputed]);
  const pers = param === 'hs' || param === 'windKn' ? base[param].pers[b] : null;
  const clim = param === 'hs' || param === 'windKn' ? base[param].clim : null;
  const [rankRef, rankW] = useWidth<HTMLDivElement>();
  const max = Math.max(...rows.map(r => r.ci?.[1] ?? r.m.mae), pers ?? 0, clim ?? 0, 0.0001) * 1.05;
  const barW = Math.max(100, rankW - 84);
  const bx = (v: number) => (v / max) * barW;

  const hasObs = observations.some(o => o.points?.length);
  if (!hasObs) return <p className="text-sm text-slate-600">Nog geen metingen in deze periode: er valt nog niets te vergelijken.</p>;

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-black text-slate-900">Wie voorspelt de zee het best?</h3>
        <p className="text-[13px] text-slate-600 mt-1">{spotName} · {periodLabel} · elke verwachting tegen wat de boei en het windstation van Rijkswaterstaat echt maten. Lager is beter: het getal is de gemiddelde fout.</p>
      </div>

      {/* Kernpunten */}
      <div className="grid gap-2 sm:grid-cols-2">
        {kern.best06 && base.hs.pers[0] != null ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-3 text-[14px]">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Golf, komende 6 uur</div>
            <p className="mt-1">{(base.hs.pers[0] ?? 9) < get(kern.best06!.id, 'hs', 0)!.mae
              ? <><b>De laatste meting doortrekken wint:</b> {fmt(base.hs.pers[0])} m, tegen {fmt(get(kern.best06!.id, 'hs', 0)!.mae)} m voor de beste bron ({kern.best06!.label}). Daarom stuurt v2 live de eerste uren bij met de meting.</>
              : <><b>{kern.best06!.label} is het best</b> ({fmt(get(kern.best06!.id, 'hs', 0)!.mae)} m), beter dan de laatste meting doortrekken ({fmt(base.hs.pers[0])} m).</>}</p>
          </div>
        ) : null}
        {kern.top2.length > 1 && (
          <div className="rounded-2xl border border-slate-200 bg-white p-3 text-[14px]">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Golf, morgen</div>
            <p className="mt-1"><b>Top:</b> {kern.top2.map((s, i) => <span key={s.id}>{i ? ', ' : ''}{s.label}{s.id === 'meteofrance' && kern.copies.size ? ` (= ${[...kern.copies].map(label).join(', ')})` : ''} {fmt(get(s.id, 'hs', 2)!.mae)}</span>)} m. Overlappen de bandbreedtes hieronder, dan is er geen echte winnaar.</p>
          </div>
        )}
        {kern.wind[0] && (
          <div className="rounded-2xl border border-slate-200 bg-white p-3 text-[14px]">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Wind, vandaag</div>
            <p className="mt-1"><b>{kern.wind[0].label} zit het dichtst bij de meting</b> ({fmt(get(kern.wind[0].id, 'windKn', 1)!.mae, 1)} kn).{kern.lowWind.length ? ` ${kern.lowWind.join(', ')} zitten structureel meer dan 4 kn te laag (rekenpunt waarschijnlijk op land).` : ''}</p>
          </div>
        )}
        {lineage.length > 0 && (
          <div className="rounded-2xl border border-slate-200 bg-white p-3 text-[14px]">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Bronnen</div>
            <p className="mt-1"><b>Niet alle bronnen zijn eigen bronnen.</b> {lineage.map(c => `${c.ids.map(label).join(' = ')} (${c.v === 'hs' ? 'golf' : 'wind'})`).join('; ')}.</p>
          </div>
        )}
      </div>

      {/* Ranglijst */}
      <Block title={`${prm.label}: wie zit er het dichtst bij?`} intro={<>Bronnen met minder dan {MIN_N} meetmomenten staan grijs onderaan. Open-Meteo telt niet mee (kopie van andere bronnen).</>}>
        <div className="rounded-2xl border border-slate-200 bg-white p-3 space-y-2">
          <Pills<Param> label="Onderdeel" value={param} onChange={setParam} options={PARAM_KEYS.map(k => ({ v: k, t: PARAMS.find(p => p.key === k)!.label }))} />
          <Pills<number> label="Vooruitkijktijd" value={b} onChange={setB} options={BUCKETS.map((x, i) => ({ v: i, t: x.label }))} />
          <div className="flex flex-wrap items-center gap-2">
            <Pills<'all' | Group> label="Soort bron" value={gsel} onChange={setGsel} options={[{ v: 'all', t: 'Alles' }, { v: 'model', t: 'Weermodellen' }, { v: 'nzsurf', t: 'NzSurf' }, { v: 'platform', t: 'Apps en sites' }]} />
            <label className="flex items-center gap-2 text-[13px] min-h-[40px] cursor-pointer">
              <input type="checkbox" checked={showRecomputed} onChange={e => setShowRecomputed(e.target.checked)} className="w-5 h-5" /> v2 nagerekend
            </label>
          </div>
          {param === 'tp' && <p className="text-[12px] text-amber-800">Alleen bronnen met een gemiddelde periode, tegen de gemeten Tm02. Piekperiodes van sites staan in de uitgebreide tabellen.</p>}
        </div>
        <div ref={rankRef}>
          {!rows.length ? <p className="text-sm text-slate-600">Geen bron levert dit voor deze vooruitkijktijd.</p> : (
            <ol className="space-y-2.5">
              {rows.map(({ s, m, ci }, i) => {
                const few = m.n < MIN_N;
                const bias = param === 'windDir' ? `gem. ${fmt(Math.abs(m.bias), 0)}° ${m.bias >= 0 ? 'te rechtsom' : 'te linksom'}` : `gem. ${fmt(Math.abs(m.bias), dec)} ${prm.unit} te ${m.bias >= 0 ? 'hoog' : 'laag'}`;
                return (
                  <li key={s.id} className={few ? 'opacity-55' : ''}>
                    <div className="flex items-center gap-2 text-[14px]">
                      <span className="w-5 text-right text-slate-500 tabular-nums">{few ? '' : i + 1}</span>
                      <Marker group={s.group} />
                      <span className="font-semibold truncate">{s.label}</span>
                      {s.id === 'nzsurf-v2-live' && <span className="text-[11px] font-bold px-2 rounded-full border border-orange-300 text-orange-800">in de app</span>}
                      {s.id === V2_SOURCE && <span className="text-[11px] font-bold px-2 rounded-full border border-amber-300 text-amber-800">achteraf</span>}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5">
                      <svg width={barW} height={20} role="img" aria-label={`${s.label}: gemiddelde fout ${fmt(m.mae, dec)} ${prm.unit}`}>
                        <rect x={0} y={4} width={bx(m.mae)} height={12} rx={2} fill={GROUP[s.group].color} opacity={0.9} />
                        {ci && <g stroke="#14212b" strokeWidth={1.25}>
                          <line x1={bx(ci[0])} x2={bx(ci[1])} y1={10} y2={10} /><line x1={bx(ci[0])} x2={bx(ci[0])} y1={6} y2={14} /><line x1={bx(ci[1])} x2={bx(ci[1])} y1={6} y2={14} />
                        </g>}
                        {pers != null && <line x1={bx(pers)} x2={bx(pers)} y1={0} y2={20} stroke="#b23b0b" strokeDasharray="3 3" strokeWidth={1.5} />}
                        {clim != null && <line x1={bx(clim)} x2={bx(clim)} y1={0} y2={20} stroke="#56636d" strokeDasharray="1 3" strokeWidth={1.5} />}
                      </svg>
                      <span className="text-[14px] font-bold tabular-nums whitespace-nowrap">{fmt(m.mae, dec)} {prm.unit}</span>
                    </div>
                    <div className="text-[12px] text-slate-600 tabular-nums pl-7">{bias} · {m.n} uren, {m.days} dagen{few ? ' · te weinig data voor een rang' : ''}</div>
                  </li>
                );
              })}
            </ol>
          )}
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-slate-600">
            <span>▬ gemiddelde fout ├┤ 90%-bandbreedte</span>
            {pers != null && <span style={{ color: '#b23b0b' }}>┆ laatste meting doortrekken: {fmt(pers, dec)} {prm.unit}</span>}
            {clim != null && <span>┆ altijd het gemiddelde zeggen: {fmt(clim, dec)} {prm.unit}</span>}
          </div>
        </div>
      </Block>

      {/* Te hoog of te laag */}
      <BiasBlock rows={rows} unit={prm.unit} dec={dec} />

      {/* Matrix */}
      <Block title="Alle vooruitkijktijden in één tabel" intro="Groener is beter binnen die kolom; vet is de beste. * = minder dan 50 meetmomenten.">
        <div className="rounded-2xl border border-slate-200 bg-white overflow-x-auto relative">
          <table className="w-full text-[13px] tabular-nums" style={{ minWidth: 560 }}>
            <thead><tr className="border-b border-slate-200">
              <th scope="col" className="text-left p-2 sticky left-0 bg-white">Bron</th>
              {BUCKETS.map(x => <th key={x.label} scope="col" className="text-right p-2 whitespace-nowrap">{x.label}</th>)}
            </tr></thead>
            <tbody>
              {(() => {
                const list = sources.filter(s => visible(s) && BUCKETS.some((_, bi) => get(s.id, param, bi)));
                const cols = BUCKETS.map((_, bi) => list.map(s => get(s.id, param, bi)).filter((x): x is Metric => !!x && x.n >= MIN_N).map(x => x.mae).sort((a, c) => a - c));
                return list.map(s => (
                  <tr key={s.id} className="border-b border-slate-100 last:border-0">
                    <th scope="row" className="text-left font-medium p-2 sticky left-0 bg-white whitespace-nowrap"><span className="flex items-center gap-1.5"><Marker group={s.group} />{s.label}</span></th>
                    {BUCKETS.map((_, bi) => {
                      const x = get(s.id, param, bi);
                      if (!x) return <td key={bi} className="p-2 text-right text-slate-400">·</td>;
                      const few = x.n < MIN_N, rank = few ? -1 : cols[bi].indexOf(x.mae);
                      const t = few || cols[bi].length < 2 ? 0 : 1 - rank / (cols[bi].length - 1);
                      return <td key={bi} className={cn('p-2 text-right', rank === 0 && 'font-bold', few && 'text-slate-400 italic')}
                        style={{ background: few ? undefined : `rgba(42,117,101,${(t * 0.28).toFixed(2)})` }}>{fmt(x.mae, dec)}{few ? '*' : ''}</td>;
                    })}
                  </tr>
                ));
              })()}
              {(param === 'hs' || param === 'windKn') && (
                <tr className="border-t-2 border-slate-200" style={{ color: '#b23b0b' }}>
                  <th scope="row" className="text-left font-medium p-2 sticky left-0 bg-white whitespace-nowrap">Laatste meting doortrekken</th>
                  {base[param].pers.map((x, bi) => <td key={bi} className="p-2 text-right">{fmt(x, dec)}</td>)}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Block>

      {/* Tijdreeks */}
      <TimeSeries forecasts={forecasts} observations={observations} sources={sources.filter(s => s.id !== V2_SOURCE)} />

      {/* Afkomst */}
      {lineage.length > 0 && (
        <Block title="Wie neemt van wie over?" intro="Uur voor uur vergeleken: deze bronnen tonen (vrijwel) dezelfde getallen. Een gemiddelde over hen telt dezelfde bron meer keren.">
          <div className="grid gap-2 sm:grid-cols-2">
            {lineage.map(c => (
              <div key={c.v + c.ids.join()} className="rounded-2xl border border-slate-200 bg-white p-3">
                <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{c.v === 'hs' ? 'Golfhoogte' : 'Windkracht'} · {Math.round(c.share * 100)}% van {c.n.toLocaleString('nl-NL')} uren gelijk</div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[14px] font-semibold">
                  {c.ids.map((id, i) => <span key={id} className="flex items-center gap-1.5">{i > 0 && <span className="text-slate-400 font-normal">=</span>}<Marker group={SRC.get(id)?.group ?? 'model'} />{label(id)}</span>)}
                </div>
              </div>
            ))}
          </div>
        </Block>
      )}

      {/* Wat is wat */}
      <Block title="Wat is wat?">
        <div className="grid gap-2 md:grid-cols-3">
          {(['nzsurf', 'model', 'platform'] as Group[]).map(g => (
            <div key={g} className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="flex items-center gap-2 font-black text-[14px]"><Marker group={g} size={12} />{GROUP[g].name}</div>
              <p className="text-[12px] text-slate-600 mt-0.5">{GROUP[g].about}</p>
              <ul className="mt-2 space-y-2">
                {sources.filter(s => s.group === g).map(s => (
                  <li key={s.id} className="border-t border-slate-100 pt-1.5">
                    <div className="font-semibold text-[13px]">{s.label}</div>
                    {ABOUT[s.id] && <div className="text-[12px] text-slate-600">{ABOUT[s.id]}</div>}
                    <div className="text-[11px] text-slate-500 tabular-nums">{[...s.vars].join(', ') || '–'} · tot {Math.round(s.maxLead / 24)} dagen vooruit · {s.runs}× vastgelegd</div>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Block>

      {/* Dekking */}
      <Coverage forecasts={forecasts} observations={observations} sources={sources} />
    </div>
  );
}

function BiasBlock({ rows, unit, dec }: { rows: { s: SrcInfo; m: Metric }[]; unit: string; dec: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const list = rows.filter(r => r.m.n >= MIN_N).sort((a, c) => a.m.bias - c.m.bias);
  if (!list.length) return null;
  const lim = Math.max(...list.map(r => Math.abs(r.m.bias))) * 1.1 || 1;
  const pw = Math.max(120, w - 8);
  const x = (v: number) => ((v + lim) / (2 * lim)) * pw;
  return (
    <Block title="Te hoog of te laag?" intro="Een vaste afwijking is goed nieuws: die kun je wegcorrigeren. Wisselende fouten niet.">
      <div ref={ref} className="rounded-2xl border border-slate-200 bg-white p-3">
        <div className="flex justify-between text-[12px] text-slate-500 mb-1"><span>← te laag</span><span>te hoog →</span></div>
        <ul className="space-y-1.5">
          {list.map(({ s, m }) => (
            <li key={s.id}>
              <div className="flex items-center gap-1.5 text-[13px]"><Marker group={s.group} /><span className="font-medium truncate">{s.label}</span>
                <span className="ml-auto tabular-nums text-slate-600">{m.bias > 0 ? '+' : m.bias < 0 ? '−' : ''}{fmt(Math.abs(m.bias), dec)} {unit}</span></div>
              <svg width={pw} height={10} aria-hidden>
                <line x1={0} x2={pw} y1={5} y2={5} stroke="#e2e8f0" /><line x1={x(0)} x2={x(0)} y1={0} y2={10} stroke="#14212b" />
                <rect x={Math.min(x(0), x(m.bias))} y={1} width={Math.abs(x(m.bias) - x(0))} height={8} rx={2} fill={GROUP[s.group].color} />
              </svg>
            </li>
          ))}
        </ul>
      </div>
    </Block>
  );
}

const SERIES_COLORS = ['#c2410c', '#2c5a86', '#2a7565'];
function TimeSeries({ forecasts, observations, sources }: { forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; sources: SrcInfo[] }) {
  const [v, setV] = useState<'hs' | 'windKn'>('hs');
  const [picked, setPicked] = useState<string[]>(['nzsurf-v2-live', 'dwd', 'surfline']);
  const [ref, w] = useWidth<HTMLDivElement>();
  const { hours, obs, fc } = useMemo(() => {
    const obs = new Map<number, number>();
    for (const d of observations) for (const p of d.points || []) { const x = p[v]; if (typeof x === 'number') obs.set(Math.round(Date.parse(p.t) / 3600e3), x); }
    // Per bron per uur: de verwachting van de meest recente run die 0–24 u vooruitkeek.
    const fc = new Map<string, Map<number, { lead: number; val: number }>>();
    for (const f of forecasts) for (const p of f.points || []) {
      const val = p[v]; if (typeof val !== 'number' || p.lead < 0 || p.lead >= 24) continue;
      const h = Math.round(Date.parse(p.t) / 3600e3); if (!obs.has(h)) continue;
      if (!fc.has(f.source)) fc.set(f.source, new Map());
      const cur = fc.get(f.source)!.get(h);
      if (!cur || p.lead < cur.lead) fc.get(f.source)!.set(h, { lead: p.lead, val });
    }
    return { hours: [...obs.keys()].sort((a, b) => a - b), obs, fc };
  }, [forecasts, observations, v]);
  const options = sources.filter(s => fc.has(s.id));
  const sel = picked.filter(id => fc.has(id)).slice(0, 3);
  const toggle = (id: string) => setPicked(p => (p.includes(id) ? p.filter(x => x !== id) : [...p.filter(x => fc.has(x)), id].slice(-3)));
  if (hours.length < 2) return null;
  const H = 220, pl = 34, pr = 6, pt = 8, pb = 24;
  const h0 = hours[0], h1 = hours[hours.length - 1];
  const vals = [...obs.values(), ...sel.flatMap(id => [...fc.get(id)!.values()].map(x => x.val))];
  const step = v === 'hs' ? 0.4 : 5;
  const yMax = Math.max(step, Math.ceil(Math.max(...vals) / step) * step);
  const x = (h: number) => pl + ((h - h0) / Math.max(1, h1 - h0)) * (w - pl - pr);
  const y = (val: number) => pt + (1 - val / yMax) * (H - pt - pb);
  const path = (get: (h: number) => number | undefined) => {
    // Lijn onderbreken bij een gat van meer dan 3 uur.
    let d = '', prev = -99;
    for (const h of hours) {
      const val = get(h);
      if (typeof val !== 'number') continue;
      d += `${h - prev > 3 ? 'M' : 'L'}${x(h).toFixed(1)} ${y(val).toFixed(1)}`;
      prev = h;
    }
    return d;
  };
  const dayTicks = hours.filter(h => new Date(h * 3600e3).getUTCHours() === 0);
  const every = Math.max(1, Math.ceil(dayTicks.length / Math.max(2, Math.floor((w - pl) / 64))));
  return (
    <Block title="Meting naast de verwachting" intro="Per uur de verwachting van de meest recente run die 0–24 uur vooruitkeek. Kies maximaal drie bronnen.">
      <Pills<'hs' | 'windKn'> label="Onderdeel" value={v} onChange={setV} options={[{ v: 'hs', t: 'Golfhoogte' }, { v: 'windKn', t: 'Wind' }]} />
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Bronnen in de grafiek">
        {options.map(o => {
          const on = sel.includes(o.id), c = SERIES_COLORS[sel.indexOf(o.id)];
          return (
            <button key={o.id} aria-pressed={on} onClick={() => toggle(o.id)}
              className={cn('min-h-[40px] px-3 rounded-full border text-[13px] flex items-center gap-1.5 cursor-pointer', on ? 'bg-slate-100 font-semibold' : 'bg-white')}
              style={{ borderColor: on ? c : '#cbd5e1' }}>
              {on && <span style={{ width: 14, height: 3, background: c }} />}{o.label}
            </button>
          );
        })}
      </div>
      <div ref={ref} className="rounded-2xl border border-slate-200 bg-white p-2">
        <svg width={w} height={H} role="img" aria-label="Meting tegen verwachting van dag 1">
          {[0, 0.25, 0.5, 0.75, 1].map(f => <g key={f}>
            <line x1={pl} x2={w - pr} y1={y(yMax * f)} y2={y(yMax * f)} stroke="#e2e8f0" />
            <text x={pl - 5} y={y(yMax * f) + 4} textAnchor="end" fontSize={11} fill="#64748b">{fmt(yMax * f, v === 'hs' ? 1 : 0)}</text>
          </g>)}
          {dayTicks.filter((_, i) => i % every === 0).map(h => <text key={h} x={x(h)} y={H - 6} textAnchor="middle" fontSize={11} fill="#64748b">{nlDate(new Date(h * 3600e3).toISOString().slice(0, 10))}</text>)}
          <path d={path(h => obs.get(h))} fill="none" stroke="#14212b" strokeWidth={2.2} />
          {sel.map((id, k) => <path key={id} d={path(h => fc.get(id)!.get(h)?.val)} fill="none" stroke={SERIES_COLORS[k]} strokeWidth={1.6} strokeDasharray={k === 1 ? '2 2' : k === 2 ? '5 3' : undefined} />)}
        </svg>
        <div className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-[12px]">
          <span className="flex items-center gap-1.5"><span style={{ width: 16, height: 3, background: '#14212b' }} />Meting</span>
          {sel.map((id, k) => <span key={id} className="flex items-center gap-1.5"><span style={{ width: 16, height: 3, background: SERIES_COLORS[k] }} />{options.find(o => o.id === id)?.label}</span>)}
        </div>
      </div>
    </Block>
  );
}

function Coverage({ forecasts, observations, sources }: { forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; sources: SrcInfo[] }) {
  const { days, rows } = useMemo(() => {
    const dates = [...forecasts.map(f => f.runDate), ...observations.map(o => o.date)].sort();
    if (!dates.length) return { days: [] as string[], rows: [] as { id: string; label: string; color: string; on: Set<string> }[] };
    const days: string[] = [];
    for (let d = new Date(`${dates[0]}T12:00:00Z`); d.toISOString().slice(0, 10) <= dates[dates.length - 1]; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    const rows = [
      { id: 'obs', label: 'Metingen RWS', color: '#14212b', on: new Set(observations.filter(o => o.points?.length).map(o => o.date)) },
      ...sources.map(s => ({ id: s.id, label: s.label, color: GROUP[s.group].color, on: new Set(forecasts.filter(f => f.source === s.id && f.points?.length).map(f => f.runDate)) })),
    ];
    return { days, rows };
  }, [forecasts, observations, sources]);
  if (!days.length) return null;
  const cell = 9, gap = 2, lw = 150, W = lw + days.length * (cell + gap), H = rows.length * (cell + 5) + 20;
  return (
    <Block title="Wat is er per dag vastgelegd?" intro="Elk vakje is een dag. Een leeg vak midden in een rij betekent: die dag is er niets opgeslagen.">
      <div className="rounded-2xl border border-slate-200 bg-white p-2 overflow-x-auto relative">
        <svg width={W} height={H} role="img" aria-label="Per dag welke bronnen zijn vastgelegd">
          {rows.map((r, ri) => (
            <g key={r.id}>
              <text x={0} y={ri * (cell + 5) + cell} fontSize={11} fill={r.id === 'obs' ? '#14212b' : '#64748b'} fontWeight={r.id === 'obs' ? 700 : 400}>{r.label}</text>
              {days.map((d, di) => <rect key={d} x={lw + di * (cell + gap)} y={ri * (cell + 5)} width={cell} height={cell} rx={1.5} fill={r.on.has(d) ? r.color : '#eef2f6'} />)}
            </g>
          ))}
          {days.map((d, di) => (di % 7 === 0 ? <text key={d} x={lw + di * (cell + gap)} y={H - 4} fontSize={11} fill="#64748b">{nlDate(d)}</text> : null))}
        </svg>
      </div>
    </Block>
  );
}
