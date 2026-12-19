// "Is er te surfen?" — twee eerlijke metingen, voor elke bron met dezelfde maatlat.
//
//  1. Algemeen (de zee): de regel "te surfen" (golf, periode, wind) op de cijfers van de bron,
//     en dezelfde regel op de meting van Rijkswaterstaat (of het spotrapport).
//  2. Persoonlijk (jouw profiel): de cijfers van de bron gaan door de NzSurf-vertaling naar het
//     strand en jouw surfvenster (niveau, gewicht, boards, voorkeuren); de meting gaat door
//     precies dezelfde vertaling. Kans ≥ 45% = gaan.
//
// Omdat de vertaling en de regel voor iedereen gelijk zijn, meet het verschil tussen bronnen
// alleen nog hoe goed hun cijfers zijn. NzSurf telt mee met zijn zeewaarden (v2 live); v1 en
// de nagerekende v2 doen niet mee.
//
// "Vaste afwijking eruit": per bron en vooruitkijkdag wordt de gemiddelde fout in golfhoogte
// en windkracht (op dezelfde momenten) eerst van de verwachting afgehaald. Dan meet de score
// of de bron het verloop goed heeft, los van een vaste afwijking die je kunt wegkalibreren.

import type { AuditForecastDoc, AuditObsDoc, AuditPoint, ObsPoint } from './forecastAudit';
import { NOT_RANKED_SOURCES, periodKind } from './forecastAudit';
import { V2_SOURCE } from './forecastV2';
import { blockOf, commonMoments, isDailyPoint, leadDayOf, type Raster } from './fairCompare';
import { ruleVerdict, TM02_TO_TP, type SurfRule, type TruthFn } from './surfVerdict';
import { personalHours } from './surfProfile';
import { swellExposure, withAreaDefaults } from './spotKnowledge';
import { windQualityFor } from './windQuality';
import { DEFAULT_SPOTS } from '../constants';
import { SPOT_CATALOG, toSurfSpot } from '../data/spotCatalog';
import type { ForecastData, SurfSpot, UserProfile } from '../types';

export type RankMode = 'algemeen' | 'persoonlijk';
export const LIVE = 'nzsurf-v2-live';
export const PERSONAL_MIN = 45;               // zelfde grens als het advies in de app
export const RANK_MIN_MOMENTS = 40;
export const RANK_MIN_EACH = 12;              // minstens zoveel surfbare én niet-surfbare momenten
const EXCLUDED = new Set(['nzsurf', V2_SOURCE]);
const RASTER: Raster = 3;

/** De auditspots zoals de audit ze rekent (scripts/forecast-audit.ts). */
export function auditSpot(spotId: string): SurfSpot {
  if (spotId === 'maasvlakte') {
    const c = SPOT_CATALOG.find(s => s.id === 'maasvlakte');
    if (c) return withAreaDefaults({ ...toSurfSpot(c), name: 'Maasvlakte (reddingspost)', lat: 51.9292, lng: 3.9766 });
  }
  return withAreaDefaults(DEFAULT_SPOTS.find(s => s.id === spotId) ?? DEFAULT_SPOTS.find(s => s.id === 'ouddorp-p-noordweg')!);
}

interface Vals { hs: number; tpMean?: number; dir?: number; windKn?: number; windDir?: number }

/** Zeewaarden van een bron; piekperiode (sites) omgerekend naar gemiddelde periode, zoals de boei meet. */
function valsOf(source: string, p: AuditPoint): Vals | undefined {
  if (typeof p.hs !== 'number') return undefined;
  const tpMean = typeof p.tp === 'number' ? (periodKind(source) === 'peak' ? p.tp / TM02_TO_TP : p.tp) : undefined;
  return { hs: p.hs, tpMean, dir: p.dir, windKn: p.windKn, windDir: p.windDir };
}
function valsOfObs(o: ObsPoint): Vals | undefined {
  if (typeof o.hs !== 'number') return undefined;
  return { hs: o.hs, tpMean: o.tm02, dir: o.dir, windKn: o.windKn, windDir: o.windDir };
}

/** Algemeen: de regel op zee (piekperiode = gemiddelde × 1,25, zoals bij de meting). */
function generalOk(v: Vals, rule: SurfRule) {
  return ruleVerdict({ hs: v.hs, tp: typeof v.tpMean === 'number' ? v.tpMean * TM02_TO_TP : undefined, windKn: v.windKn, windDir: v.windDir }, rule);
}

/** Persoonlijk: NzSurf-strandvertaling + jouw surfvenster (beste board), zonder getij (voor iedereen gelijk). */
export function personalChance(spot: SurfSpot, user: UserProfile, v: Vals, fallbackDir?: number): number | undefined {
  const dir = v.dir ?? fallbackDir;
  if (typeof dir !== 'number' || typeof v.windKn !== 'number' || typeof v.windDir !== 'number') return undefined;
  const { windType, windQuality } = windQualityFor(spot.coastlineAngle ?? 300, v.windDir, v.windKn);
  const exp = swellExposure(spot, dir).exposure;
  const f = {
    timestamp: new Date().toISOString(), waveHeight: v.hs, swellPeriod: v.tpMean ?? 5, swellDirection: dir,
    windSpeed: v.windKn, windDirection: v.windDir, windType, windQuality, swellExposure: exp, tideFactor: 1,
  } as unknown as ForecastData;
  return personalHours(spot, [f], user).hours[0]?.personal;
}

export interface RankRow {
  source: string; label: string;
  n: number; tp: number; fn: number; fp: number; tn: number;
  score: number;            // gemiddelde van "gezien" en "terecht nee", in %
  delta?: number; lo?: number; hi?: number; // t.o.v. NzSurf v2 live, 90%-interval
  bias?: { hs: number; windKn: number };
}
export interface RankResult {
  rows: RankRow[]; moments: number; days: number; surfable: number; notSurfable: number;
  enough: boolean; dropped: { label: string; reason: string }[];
}

/**
 * Ranglijst op dezelfde momenten (raster 3 uur op NL-tijd, daglicht, één vooruitkijkdag).
 * `truthAt` levert voor de algemene meting de werkelijkheid; `reportAt` (optioneel) een
 * spotrapport dat voor de persoonlijke meting voorgaat.
 */
export function surfRanking(docs: AuditForecastDoc[], observations: AuditObsDoc[], o: {
  mode: RankMode; leadDay: number; rule: SurfRule; truthAt: TruthFn; reportAt?: TruthFn;
  user?: UserProfile; spotId: string; removeBias: boolean; labelOf: (s: string) => string;
}): RankResult {
  const spot = auditSpot(o.spotId);
  const obsByHour = new Map<number, ObsPoint>();
  for (const d of observations) for (const p of d.points || []) obsByHour.set(Math.round(Date.parse(p.t) / 3600e3), p);

  // Per bron per blok: de punt-verwachting het dichtst bij het begin van het blok, uit de laatste
  // ophaalronde binnen die vooruitkijkdag (kleinste lead bij gelijke afstand).
  type C = { v: Vals; t: number; lead: number; offset: number };
  const cells = new Map<string, Map<string, C>>();
  const noHs = new Set<string>();
  for (const d of docs) {
    if (EXCLUDED.has(d.source) || NOT_RANKED_SOURCES.has(d.source)) continue;
    for (const p of d.points || []) {
      if (isDailyPoint(d.source, p) || p.lead <= 0 || leadDayOf(p.lead) !== o.leadDay) continue;
      const t = Date.parse(p.t);
      const b = blockOf(t, RASTER);
      const mid = Number(b.key.slice(11, 13)) + RASTER / 2;
      if (mid < 7 || mid > 20) continue;
      const v = valsOf(d.source, p);
      if (!v) { noHs.add(d.source); continue; }
      const m = cells.get(d.source) || cells.set(d.source, new Map()).get(d.source)!;
      const cur = m.get(b.key);
      if (!cur || b.offset < cur.offset || (b.offset === cur.offset && p.lead < cur.lead)) m.set(b.key, { v, t, lead: p.lead, offset: b.offset });
    }
  }

  // Werkelijkheid per cel.
  const liveDir = (t: number) => cells.get(LIVE) && [...cells.get(LIVE)!.values()].find(c => Math.abs(c.t - t) < 2 * 3600e3)?.v.dir;
  const truthOf = (t: number): boolean | undefined => {
    if (o.mode === 'algemeen') return o.truthAt(t, '');
    const rep = o.reportAt?.(t, '');
    if (rep !== undefined) return rep;
    const ob = obsByHour.get(Math.round(t / 3600e3));
    const v = ob && valsOfObs(ob);
    if (!v || !o.user) return undefined;
    const c = personalChance(spot, o.user, v, liveDir(t));
    return c === undefined ? undefined : c >= PERSONAL_MIN;
  };
  const series = new Map<string, Map<string, { c: C; truth: boolean; obs?: ObsPoint }>>();
  for (const [s, m] of cells) {
    const out = new Map<string, { c: C; truth: boolean; obs?: ObsPoint }>();
    for (const [k, c] of m) {
      const tr = truthOf(c.t);
      if (tr === undefined) continue;
      out.set(k, { c, truth: tr, obs: obsByHour.get(Math.round(c.t / 3600e3)) });
    }
    if (out.size) series.set(s, out);
  }
  const { included, keys, days, dropped } = commonMoments(series as any, () => true, [LIVE], RANK_MIN_MOMENTS);

  // Vaste afwijking per bron (op dezelfde momenten).
  const biasOf = (s: string) => {
    let sh = 0, nh = 0, sw = 0, nw = 0;
    for (const k of keys) {
      const x = series.get(s)!.get(k)!;
      if (typeof x.obs?.hs === 'number') { sh += x.c.v.hs - x.obs.hs; nh++; }
      if (typeof x.c.v.windKn === 'number' && typeof x.obs?.windKn === 'number') { sw += x.c.v.windKn - x.obs.windKn; nw++; }
    }
    return { hs: nh ? sh / nh : 0, windKn: nw ? sw / nw : 0 };
  };
  const verdictOf = (s: string, k: string, bias?: { hs: number; windKn: number }): boolean | undefined => {
    const { c } = series.get(s)!.get(k)!;
    const v: Vals = bias ? { ...c.v, hs: Math.max(0, c.v.hs - bias.hs), windKn: typeof c.v.windKn === 'number' ? Math.max(0, c.v.windKn - bias.windKn) : undefined } : c.v;
    if (o.mode === 'algemeen') return generalOk(v, o.rule);
    if (!o.user) return undefined;
    const ch = personalChance(spot, o.user, v, liveDir(c.t));
    return ch === undefined ? undefined : ch >= PERSONAL_MIN;
  };

  // Oordelen; daarna alleen momenten waarop ÉLKE bron een oordeel heeft (persoonlijk kan een
  // bron zonder windrichting op een moment geen oordeel geven). Een bron die op meer dan 10%
  // van de momenten geen oordeel heeft, valt af.
  const verdicts = new Map<string, Map<string, { ok: boolean; truth: boolean }>>();
  const biases = new Map<string, { hs: number; windKn: number }>();
  const extraDropped: { source: string; overlap: number }[] = [];
  for (const s of included) {
    const bias = o.removeBias ? biasOf(s) : undefined;
    if (bias) biases.set(s, bias);
    const m = new Map<string, { ok: boolean; truth: boolean }>();
    for (const k of keys) {
      const ok = verdictOf(s, k, bias);
      if (ok !== undefined) m.set(k, { ok, truth: series.get(s)!.get(k)!.truth });
    }
    if (m.size >= 0.9 * keys.length) verdicts.set(s, m); else extraDropped.push({ source: s, overlap: m.size });
  }
  const finalKeys = keys.filter(k => [...verdicts.values()].every(m => m.has(k)));
  const perKey = new Map<string, Map<string, { ok: boolean; truth: boolean }>>();
  const rows: RankRow[] = [];
  for (const [s, all] of verdicts) {
    const m = new Map(finalKeys.map(k => [k, all.get(k)!]));
    perKey.set(s, m);
    let tp = 0, fn = 0, fp = 0, tn = 0;
    for (const x of m.values()) { if (x.truth) x.ok ? tp++ : fn++; else x.ok ? fp++ : tn++; }
    const rec = tp + fn ? tp / (tp + fn) : 0, spec = tn + fp ? tn / (tn + fp) : 0;
    const bias = biases.get(s);
    rows.push({ source: s, label: o.labelOf(s), n: tp + fn + fp + tn, tp, fn, fp, tn, score: Math.round(50 * (rec + spec)), ...(bias ? { bias } : {}) });
  }

  // Verschil met NzSurf v2 live, met 90%-interval (hele dagen opnieuw trekken).
  const ref = perKey.get(LIVE);
  if (ref) {
    const dayKeys = new Map<string, string[]>();
    for (const k of finalKeys) { const d = k.slice(0, 10); (dayKeys.get(d) || dayKeys.set(d, []).get(d)!).push(k); }
    const dayList = [...dayKeys.values()];
    const bal = (m: Map<string, { ok: boolean; truth: boolean }>, ks: string[]) => {
      let tp = 0, fn = 0, fp = 0, tn = 0;
      for (const k of ks) { const x = m.get(k); if (!x) continue; if (x.truth) x.ok ? tp++ : fn++; else x.ok ? fp++ : tn++; }
      return 50 * ((tp + fn ? tp / (tp + fn) : 0) + (tn + fp ? tn / (tn + fp) : 0));
    };
    let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (const r of rows) {
      if (r.source === LIVE) continue;
      const m = perKey.get(r.source)!;
      r.delta = Math.round(bal(m, finalKeys) - bal(ref, finalKeys));
      if (dayList.length >= 3) {
        const ds: number[] = [];
        for (let i = 0; i < 300; i++) {
          const ks = Array.from({ length: dayList.length }, () => dayList[Math.floor(rnd() * dayList.length)]).flat();
          ds.push(bal(m, ks) - bal(ref, ks));
        }
        ds.sort((a, b) => a - b);
        r.lo = Math.round(ds[15]); r.hi = Math.round(ds[284]);
      }
    }
  }

  rows.sort((a, b) => b.score - a.score);
  const any = rows[0] ? perKey.get(rows[0].source)! : new Map();
  const surfable = [...any.values()].filter(x => x.truth).length;
  const notSurfable = [...any.values()].filter(x => !x.truth).length;
  const dropList = [
    ...dropped.map(d => ({ label: o.labelOf(d.source), reason: `te weinig gezamenlijke momenten (${d.overlap})` })),
    ...extraDropped.map(d => ({ label: o.labelOf(d.source), reason: `te vaak geen oordeel mogelijk (${d.overlap} van ${keys.length})` })),
    ...[...noHs].filter(s => !cells.has(s)).map(s => ({ label: o.labelOf(s), reason: 'geen golfhoogte' })),
  ];
  return {
    rows, moments: finalKeys.length, days: new Set(finalKeys.map(k => k.slice(0, 10))).size, surfable, notSurfable,
    enough: finalKeys.length >= RANK_MIN_MOMENTS && surfable >= RANK_MIN_EACH && notSurfable >= RANK_MIN_EACH,
    dropped: dropList,
  };
}
