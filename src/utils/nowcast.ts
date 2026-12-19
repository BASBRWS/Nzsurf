// NzSurf v2, laag 2 — bijsturen met de laatste meting (gedeeld door de app, de audit en de terugtoets).
//
// De fout van de verwachting op het laatst gemeten uur wordt meegenomen en dooft uit
// (halfwaardetijd golf/periode 9 u, wind 4 u, windrichting 3 u). Modelfouten houden uren
// aan; dit helpt vooral "vandaag" en "morgenochtend".
//
// Eerlijkheid: een meting telt alleen als hij er op dat moment echt was. Nieuwe metingen
// krijgen in de audit `seenAt` (eerste keer opgeslagen); oude metingen zonder `seenAt`
// rekenen we als beschikbaar LEGACY_LATENCY na het einde van het meetuur. De app haalt de
// meting zelf live op en gebruikt het ophaalmoment.
//
// Terugtoets (audit 19–28 nov 2026, v2 live, golfhoogte dag 1): MAE 0,163 → 0,134 m bij
// een meting die binnen 2 uur na het meetuur binnen is; bij 3 uur of later geen winst meer.
// Snel ophalen is dus de helft van het werk.

import type { ObsPoint } from './forecastAudit';

export const NOWCAST_HALF_LIFE_H = { hs: 9, tp: 9, windKn: 4, windDir: 3 } as const;
export const NOWCAST_MAX_AGE_MS = 6 * 3_600_000;   // oudere meting: niet meer bijsturen
export const HOUR_MS = 3_600_000;
/** Meetuur 10:00 = gemiddelde van 10:00–11:00; op zijn vroegst om 11:00 bekend. */
export const OBS_HOUR_END_MS = HOUR_MS;
/** Oude auditmetingen zonder seenAt: de workflow draaide 4× per dag (met vertraging). */
export const LEGACY_LATENCY_MS = 6 * HOUR_MS;

export type NowcastKey = keyof typeof NOWCAST_HALF_LIFE_H;
export interface NowcastRef { hs?: number; tp?: number; windKn?: number; windDir?: number }
export interface NowcastCorr { t: number; key: NowcastKey; f: (v: number, w: number) => number; txt: string }
export type NowcastCorrs = Partial<Record<NowcastKey, NowcastCorr>>;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const angDiff = (a: number, b: number) => ((a - b) % 360 + 540) % 360 - 180;
const nl = (x: number, d = 2) => String(Math.round(x * 10 ** d) / 10 ** d).replace('.', ',');

/** Moment waarop een meting er was (ms). */
export function obsAvailableAt(p: ObsPoint): number {
  if (p.seenAt) return Date.parse(p.seenAt);
  const t = Date.parse(p.t);
  // De audit lag 28-11 t/m 19-12 stil; die metingen zijn pas op 19-12 rond 11:21 UTC aangevuld.
  if (t >= GAP_FROM && t < GAP_FILLED_AT) return GAP_FILLED_AT;
  return t + OBS_HOUR_END_MS + LEGACY_LATENCY_MS;
}
const GAP_FROM = Date.parse('2026-11-28T22:00:00Z');
const GAP_FILLED_AT = Date.parse('2026-12-19T11:21:00Z');

/** Metingen die op `at` al bekend waren en niet te oud zijn, nieuwste eerst. */
export function usableObs(points: ObsPoint[], at: number): ObsPoint[] {
  return points
    .filter(p => { const t = Date.parse(p.t); return obsAvailableAt(p) <= at && t >= at - NOWCAST_MAX_AGE_MS; })
    .sort((a, b) => Date.parse(b.t) - Date.parse(a.t));
}

/**
 * Correcties uit de laatste meting per grootheid.
 * `ref(t)` geeft de verwachting (vóór bijsturing) op het meetuur t.
 */
export function buildNowcast(obsPts: ObsPoint[], ref: (t: number) => NowcastRef | undefined): NowcastCorrs {
  const corr: NowcastCorrs = {};
  const lastWith = (f: keyof ObsPoint) => obsPts.find(p => typeof p[f] === 'number');
  const oHs = lastWith('hs'); const rHs = oHs && ref(Date.parse(oHs.t));
  if (oHs && typeof rHs?.hs === 'number' && rHs.hs > 0.1) {
    const ratio = clamp(oHs.hs! / rHs.hs, 0.6, 1.7);
    corr.hs = { t: Date.parse(oHs.t), key: 'hs', f: (v, w) => v * ratio ** w, txt: `golf ×${nl(ratio)}` };
  }
  const oTp = lastWith('tm02'); const rTp = oTp && ref(Date.parse(oTp.t));
  if (oTp && typeof rTp?.tp === 'number') {
    const e = clamp(oTp.tm02! - rTp.tp, -2, 2);
    corr.tp = { t: Date.parse(oTp.t), key: 'tp', f: (v, w) => v + e * w, txt: `periode ${e >= 0 ? '+' : ''}${nl(e, 1)} s` };
  }
  const oW = lastWith('windKn'); const rW = oW && ref(Date.parse(oW.t));
  if (oW && typeof rW?.windKn === 'number') {
    const e = clamp(oW.windKn! - rW.windKn, -10, 10);
    corr.windKn = { t: Date.parse(oW.t), key: 'windKn', f: (v, w) => Math.max(0, v + e * w), txt: `wind ${e >= 0 ? '+' : ''}${nl(e, 1)} kn` };
  }
  const oD = obsPts.find(p => typeof p.windDir === 'number' && (p.windKn ?? 0) >= 5); const rD = oD && ref(Date.parse(oD.t));
  if (oD && typeof rD?.windDir === 'number') {
    const e = clamp(angDiff(oD.windDir!, rD.windDir), -60, 60);
    corr.windDir = { t: Date.parse(oD.t), key: 'windDir', f: (v, w) => ((v + e * w) % 360 + 360) % 360, txt: `windrichting ${e >= 0 ? '+' : ''}${Math.round(e)}°` };
  }
  return corr;
}

/** Correctie toepassen op waarde v op moment t (alleen vanaf het meetuur), met extra weging 0–1. */
export function applyNowcast(corrs: NowcastCorrs, key: NowcastKey, v: number | undefined, t: number, weight = 1): number | undefined {
  const c = corrs[key];
  if (typeof v !== 'number' || !c || t < c.t || weight <= 0) return v;
  return c.f(v, weight * 0.5 ** ((t - c.t) / HOUR_MS / NOWCAST_HALF_LIFE_H[key]));
}

export const nowcastText = (corrs: NowcastCorrs) => Object.values(corrs).map(c => c!.txt).join(', ');

/** Verwachting op het meetuur: dat uur, of het dichtstbijzijnde binnen 3 uur. */
export function nearestRef<T>(byHour: Map<number, T>, t: number): T | undefined {
  const k = Math.round(t / HOUR_MS);
  for (const d of [0, 1, -1, 2, -2, 3, -3]) { const x = byHour.get(k + d); if (x) return x; }
  return undefined;
}
