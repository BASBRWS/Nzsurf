// Compacte samenvatting van de audit als invoer voor de AI-samenvatting (Beta).
// Alleen cijfers die ook op het scherm staan; de AI mag niets anders gebruiken.

import type { AuditForecastDoc, AuditObsDoc, Pair } from './forecastAudit';
import { V2_SOURCE } from './forecastV2';
import { DEFAULT_RULE, obsTruth } from './surfVerdict';
import { surfRanking } from './surfRanking';
import type { UserProfile } from '../types';

const BUCKETS = [
  { label: '0–6 u', min: 0.01, max: 6 },
  { label: '6–24 u', min: 6, max: 24 },
  { label: 'dag 2', min: 24, max: 48 },
  { label: 'dag 3', min: 48, max: 72 },
];
const r = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const LIVE = 'nzsurf-v2-live';

export interface AuditStatus {
  lastObsHour?: string;        // ISO, laatste meetuur met golfhoogte
  lastRunDate?: string;        // laatste ophaaldag
  sourcesLastRun: number; sourcesWithData: number;
  surflineLast?: string;
  webcamLast?: string;
}

export function auditStatus(forecasts: AuditForecastDoc[], observations: AuditObsDoc[], webcamLast?: string): AuditStatus {
  const obsT = observations.flatMap(o => o.points || []).filter(p => typeof p.hs === 'number').map(p => p.t).sort();
  const lastRunDate = [...new Set(forecasts.map(f => f.runDate))].sort().pop();
  const latest = forecasts.filter(f => f.runDate === lastRunDate && f.source !== V2_SOURCE);
  return {
    lastObsHour: obsT[obsT.length - 1], lastRunDate,
    sourcesLastRun: latest.length, sourcesWithData: latest.filter(f => f.points?.length).length,
    surflineLast: forecasts.filter(f => f.source === 'surfline' && f.points?.length).map(f => f.runDate).sort().pop(),
    webcamLast,
  };
}

export function buildAuditDigest(o: {
  forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; pairs: Pair[]; spotId: string; spotName: string;
  periodLabel: string; user?: UserProfile; status: AuditStatus; labelOf: (s: string) => string;
}) {
  const label = (s: string) => (s === LIVE ? 'NzSurf v2 live (in de app)' : s === 'nzsurf' ? 'NzSurf v1' : o.labelOf(s).replace(/\s*\(.*\)\s*$/, ''));

  // Nauwkeurigheid op zee per onderdeel en vooruitkijktijd (MAE, bias, n), zonder de nagerekende v2.
  const acc: Record<string, { tijd: string; top: { bron: string; mae: number; bias: number; n: number }[]; nzsurf?: { mae: number; bias: number; n: number; plaats: number; van: number } }[]> = {};
  for (const param of ['hs', 'windKn'] as const) {
    acc[param === 'hs' ? 'golfhoogte_m' : 'wind_kn'] = BUCKETS.map(b => {
      const by = new Map<string, number[]>();
      for (const p of o.pairs) {
        if (p.param !== param || p.source === V2_SOURCE || p.source === 'nzsurf' || p.lead < b.min || p.lead >= b.max) continue;
        (by.get(p.source) || by.set(p.source, []).get(p.source)!).push(p.err);
      }
      const rows = [...by].filter(([, e]) => e.length >= 50).map(([s, e]) => ({
        bron: label(s), src: s, n: e.length,
        mae: r(e.reduce((a, x) => a + Math.abs(x), 0) / e.length, param === 'hs' ? 2 : 1),
        bias: r(e.reduce((a, x) => a + x, 0) / e.length, param === 'hs' ? 2 : 1),
      })).sort((a, c) => a.mae - c.mae);
      const i = rows.findIndex(x => x.src === LIVE);
      return {
        tijd: b.label,
        top: rows.slice(0, 3).map(({ src, ...x }) => x),
        ...(i >= 0 ? { nzsurf: { mae: rows[i].mae, bias: rows[i].bias, n: rows[i].n, plaats: i + 1, van: rows.length } } : {}),
      };
    });
  }

  // IJklijn: laatste meting doortrekken (golf), per vooruitkijktijd.
  const obs = new Map<number, number>();
  for (const d of o.observations) for (const p of d.points || []) if (typeof p.hs === 'number') obs.set(Math.round(Date.parse(p.t) / 3600e3), p.hs);
  const persistentie = BUCKETS.map(b => {
    let s = 0, n = 0;
    for (const [k, v] of obs) for (let L = Math.max(1, Math.ceil(b.min)); L < b.max; L += 3) { const w = obs.get(k - L); if (w !== undefined) { s += Math.abs(v - w); n++; } }
    return { tijd: b.label, mae: n ? r(s / n) : null };
  });

  // "Is er te surfen?" dag 1, algemeen en (met profiel) persoonlijk, tegen de meting.
  const truth = obsTruth(o.observations, DEFAULT_RULE);
  const rank = (mode: 'algemeen' | 'persoonlijk') => {
    if (mode === 'persoonlijk' && !o.user) return undefined;
    const res = surfRanking(o.forecasts, o.observations, { mode, leadDay: 1, rule: DEFAULT_RULE, truthAt: truth, user: o.user, spotId: o.spotId, removeBias: false, labelOf: label });
    return {
      momenten: res.moments, surfbaar: res.surfable, niet_surfbaar: res.notSurfable, genoeg_voor_winnaar: res.enough,
      bronnen: res.rows.map(x => ({ bron: x.label, score: x.score, gezien: `${x.tp}/${x.tp + x.fn}`, vals_alarm: x.fp,
        ...(x.delta !== undefined ? { verschil_met_nzsurf: x.delta, interval90: [x.lo, x.hi] } : {}) })),
    };
  };

  return {
    spot: o.spotName, periode: o.periodLabel,
    ophaaldagen: new Set(o.forecasts.map(f => f.runDate)).size, meetdagen: o.observations.length,
    status: o.status,
    nauwkeurigheid_op_zee: acc,
    ijklijn_laatste_meting_doortrekken_golf: persistentie,
    te_surfen_dag1: { algemeen: rank('algemeen'), persoonlijk: rank('persoonlijk') },
    uitleg: 'MAE = gemiddelde fout (lager is beter). Bias + = te hoog, − = te laag. Score 50 = altijd hetzelfde zeggen. Interval90 dat 0 bevat = verschil niet aangetoond.',
  };
}

export const SUMMARY_PROMPT = (digest: unknown) => `Je bent een kritische data-analist. Hieronder staat de stand van de voorspellingsaudit van NzSurf, een eigen surfvoorspelling voor de Nederlandse kust. NzSurf v2 live is wat de app toont; de andere bronnen zijn weermodellen en surfsites.

Schrijf voor de eigenaar (systeemarchitect, wil eerlijke en kritische analyse) een korte samenvatting in het Nederlands:
- Gebruik ALLEEN de cijfers uit de data hieronder. Verzin niets; reken niets uit wat er niet staat.
- Begin met het belangrijkste oordeel: hoe doet NzSurf v2 live het tegenover de andere bronnen?
- Noem onzekerheid waar die er is (weinig momenten, bandbreedte die 0 bevat, geen winnaar).
- Wijs op een probleem met de data als de status dat laat zien (oude meting, bronnen zonder data, Surfline of webcam lang niet bijgewerkt).
- Geen jargon zonder uitleg, geen aanhalingstekens rond getallen, decimale komma.

Antwoord uitsluitend met JSON in deze vorm:
{"kop": "één zin met het hoofdoordeel", "punten": ["3 tot 5 korte bevindingen, elk één zin"], "actie": "één concrete volgende stap"}

DATA:
${JSON.stringify(digest)}`;
