// Laatste metingen van Rijkswaterstaat, zonder de (grote) catalogus.
//
// De audit-workflow zoekt via de catalogus welk station en welke metadata per grootheid
// werkt en bewaart dat als RwsLiveConfig (in v2Calibration/<spot>.rwsLive). Met die
// configuratie halen de app (native, zonder CORS) en de uurlijkse snelle audit de laatste
// uren op. Dezelfde code op beide plekken, zodat de GitHub-run bewijst dat hij werkt.

import { plausibleObs, type ObsKey, type ObsPoint } from './forecastAudit';

export const KN_PER_MS = 1.943844;

/** RWS-grootheid → ons veld. */
export const RWS_FIELD: Record<string, ObsKey> = {
  Hm0: 'hs', Tm02: 'tm02', Th0: 'dir', WINDSHD: 'windKn', WINDRTG: 'windDir', WATHTE: 'level',
};

/** Omrekenen naar onze eenheden (m, s, graden, knopen). */
export function rwsConv(code: string, v: number, unit: string): number {
  switch (code) {
    case 'Hm0': case 'WATHTE': return unit === 'cm' ? v / 100 : v;
    case 'WINDSHD': return unit === 'km/u' ? v / 1.852 : v * KN_PER_MS;
    default: return v;
  }
}

export interface RwsLiveParam {
  code: string;                       // RWS-grootheid, bv. Hm0
  station: string;                    // RWS-locatiecode, bv. maasgeul.2
  x?: number; y?: number;
  aquo: Record<string, unknown>;      // AquoMetadata die in de audit werkte
}
export interface RwsLiveConfig {
  variant: string;
  url: string;                        // volledige URL van OphalenWaarnemingen
  params: RwsLiveParam[];
  updatedAt: string;
}

const fmt = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, '.000+00:00');

export function rwsBody(p: RwsLiveParam, from: Date, to: Date) {
  return {
    Locatie: { Code: p.station, ...(p.x !== undefined ? { X: p.x, Y: p.y } : {}) },
    AquoPlusWaarnemingMetadata: { AquoMetadata: p.aquo },
    Periode: { Begindatumtijd: fmt(from), Einddatumtijd: fmt(to) },
  };
}

/** Losse metingen uit een OphalenWaarnemingen-antwoord (kwaliteitscode 99 en ontbrekend-codes eruit). */
export function parseRwsMeasurements(d: any): { t: string; v: number; unit: string }[] {
  const out: { t: string; v: number; unit: string }[] = [];
  for (const w of d?.WaarnemingenLijst || []) {
    const unit = w.AquoMetadata?.Eenheid?.Code || '';
    for (const m of w.MetingenLijst || []) {
      const v = m.Meetwaarde?.Waarde_Numeriek;
      const quality = String(m.WaarnemingMetadata?.KwaliteitswaardecodeLijst?.[0] ?? '');
      if (typeof v === 'number' && v < 9e8 && quality !== '99') out.push({ t: new Date(m.Tijdstip).toISOString(), v, unit });
    }
  }
  return out;
}

const circ = (v: number[]) =>
  ((Math.atan2(v.reduce((a, x) => a + Math.sin(x * Math.PI / 180), 0), v.reduce((a, x) => a + Math.cos(x * Math.PI / 180), 0)) * 180 / Math.PI) + 360) % 360;
const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

/** Uurgemiddelden (richtingen als vector), zelfde regel als de audit: uur 10:00 = 10:00–10:59. */
export function hourlyObs(series: { code: string; values: { t: string; v: number; unit: string }[] }[]): ObsPoint[] {
  const hourly = new Map<string, ObsPoint>();
  for (const { code, values } of series) {
    const field = RWS_FIELD[code];
    if (!field) continue;
    const buckets = new Map<string, number[]>();
    for (const m of values) {
      const conv = rwsConv(code, m.v, m.unit);
      if (plausibleObs({ [field]: conv } as Partial<ObsPoint>)[field] === undefined) continue;
      const h = m.t.slice(0, 13) + ':00:00.000Z';
      if (!buckets.has(h)) buckets.set(h, []);
      buckets.get(h)!.push(conv);
    }
    const isDir = field === 'dir' || field === 'windDir';
    for (const [h, v] of buckets) {
      if (!hourly.has(h)) hourly.set(h, { t: h });
      const val = isDir ? circ(v) : v.reduce((a, x) => a + x, 0) / v.length;
      (hourly.get(h) as any)[field] = round(val, isDir ? 0 : 2);
    }
  }
  return [...hourly.values()].sort((a, b) => a.t.localeCompare(b.t));
}

export type RwsPost = (url: string, body: unknown) => Promise<any>;

/**
 * Laatste `hours` uur ophalen met een bewaarde configuratie. `post` is het transport
 * (fetch in de workflow, CapacitorHttp in de app). Mislukte grootheden worden overgeslagen.
 * `seenAt` = nu: vanaf dit moment waren ze bekend.
 */
export async function fetchRwsLive(cfg: RwsLiveConfig, post: RwsPost, hours = 8, now = Date.now()):
  Promise<{ points: ObsPoint[]; stations: string[]; failed: string[] }> {
  const to = new Date(now), from = new Date(now - hours * 3_600_000);
  const failed: string[] = [];
  const results = await Promise.all(cfg.params.map(async p => {
    try {
      const values = parseRwsMeasurements(await post(cfg.url, rwsBody(p, from, to)));
      if (!values.length) failed.push(`${p.code}@${p.station} (leeg)`);
      return { code: p.code, station: p.station, values };
    } catch (e: any) {
      failed.push(`${p.code}@${p.station} (${String(e?.message || e).slice(0, 80)})`);
      return { code: p.code, station: p.station, values: [] };
    }
  }));
  const seenAt = new Date(now).toISOString();
  const points = hourlyObs(results).map(p => ({ ...p, seenAt }));
  const stations = results.filter(r => r.values.length).map(r => `${r.code}@${r.station}`);
  return { points, stations, failed };
}
