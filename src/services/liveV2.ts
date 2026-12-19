// NzSurf v2 live: de verwachting van NzSurf (v1) aangevuld met DWD, Météo-France en de
// windmodellen, gekalibreerd met wat de dagelijkse audit heeft geleerd (v2Calibration).
//
// Zelfde regels als de geteste v2 (utils/forecastV2.ts), laag 1:
//   golfhoogte   = DWD, Météo-France en NzSurf, elk gekalibreerd, gewogen naar 1/fout²;
//                  onder ±1 m de NzSurf-hoogte (0,8–1,2 m geleidelijk)
//   periode      = NzSurf
//   swellrichting= DWD, waar DWD ophoudt NzSurf
//   windsnelheid = per vooruitkijkklasse de bron met de kleinste fout na kalibratie
//   windrichting = Météo-France, KNMI, GFS en NzSurf, gewogen
// Daarna dezelfde strandvertaling en kans als v1 (spotKnowledge).
// Laag 2 (bijsturen met de laatste meting, utils/nowcast.ts): de app haalt de meting zelf live
// bij Rijkswaterstaat (native via CapacitorHttp, geen CORS; in de browser een poging met fetch).
// Lukt dat niet, dan de laatste meting die de uurlijkse audit in v2Calibration zette.
//
// Veiligheid: geen kalibratie (of te oud), of de extra modellen niet bereikbaar → v1.

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '../lib/firebase';
import type { ForecastData, SurfSpot } from '../types';
import { fetchForecast } from './weatherService';
import { withAreaDefaults } from '../utils/spotKnowledge';
import { applyV2WithCal, pickCalibration, type Cal, type LiveObs, type LiveResult } from './v2Core';
import { fetchRwsLive, type RwsPost } from '../utils/rwsLive';

export type { Algo, LiveResult } from './v2Core';

let calCache: { t: number; cals: Cal[] } | null = null;
async function calibrations() {
  // 10 min: de kalibratie verandert 4× per dag, maar latestObs (terugval voor laag 2) elk uur.
  if (calCache && Date.now() - calCache.t < 10 * 60e3) return calCache.cals;
  const snap = await getDocs(collection(db, 'v2Calibration'));
  const cals = snap.docs.map(d => d.data() as Cal);
  // Alleen een gevulde uitkomst onthouden: een lege lijst kan vlak voor de eerste audit zijn.
  if (cals.length) calCache = { t: Date.now(), cals };
  return cals;
}

const rwsPost: RwsPost = Capacitor.isNativePlatform()
  ? async (url, body) => {
    const res = await CapacitorHttp.post({ url, headers: { 'Content-Type': 'application/json' }, data: body, connectTimeout: 6000, readTimeout: 8000 });
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
    return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  }
  : async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

// Live meting: 10 min onthouden (RWS meet elke 10 min), ook als het mislukte (geen herhaalde wachttijd).
let obsCache: { t: number; key: string; obs: LiveObs | null } | null = null;
async function liveObservations(cal: Cal): Promise<LiveObs | null> {
  const cfg = cal.rwsLive;
  if (!cfg?.params?.length) return null;
  const key = cfg.params.map(p => `${p.code}@${p.station}`).join(',');
  if (obsCache && obsCache.key === key && Date.now() - obsCache.t < 10 * 60e3) return obsCache.obs;
  let obs: LiveObs | null = null;
  try {
    const res = await Promise.race([
      fetchRwsLive(cfg, rwsPost, 8),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 9000)),
    ]);
    if (res.points.length) obs = { points: res.points, stations: res.stations, source: 'RWS live', fetchedAt: new Date().toISOString() };
  } catch { /* terugval: cal.latestObs */ }
  obsCache = { t: Date.now(), key, obs };
  return obs;
}

/** v1 + v2-kalibratie. Valt altijd terug op v1. */
export async function applyV2(inputSpot: SurfSpot, base: ForecastData[]): Promise<LiveResult> {
  const spot = withAreaDefaults(inputSpot);
  if (!base.length || spot.isAtlantic) return { data: base, algo: 'v1', note: 'v1 (buiten het gekalibreerde gebied)' };
  let all: Cal[];
  try { all = await calibrations(); }
  catch (e) {
    const code = (e as { code?: string })?.code || '';
    return { data: base, algo: 'v1', note: `v1 (kalibratie niet leesbaar${code ? `: ${code}` : ''})` };
  }
  const { cal, note } = pickCalibration(spot, all);
  if (!cal) return { data: base, algo: 'v1', note: note! };
  const live = await liveObservations(cal).catch(() => null);
  return applyV2WithCal(spot, base, cal, mergeObs(live, cal.latestObs));
}

/** Live meting voorop; wat live ontbreekt (bv. één grootheid mislukt) uit de audit. */
function mergeObs(live: LiveObs | null, audit?: LiveObs): LiveObs | undefined {
  if (!live) return audit;
  if (!audit?.points?.length) return live;
  const byT = new Map(audit.points.map(p => [p.t, { ...p }]));
  for (const p of live.points) byT.set(p.t, { ...byT.get(p.t), ...p });
  return {
    points: [...byT.values()].sort((a, b) => a.t.localeCompare(b.t)),
    stations: [...new Set([...audit.stations, ...live.stations])],
    source: live.source, fetchedAt: live.fetchedAt,
  };
}

/** De verwachting zoals de app hem toont: v2 waar mogelijk, anders v1. */
export async function fetchSpotForecast(spot: SurfSpot): Promise<ForecastData[]> {
  const base = await fetchForecast(spot);
  try { return (await applyV2(spot, base)).data; } catch { return base; }
}
export async function fetchSpotForecastWithAlgo(spot: SurfSpot): Promise<LiveResult> {
  const base = await fetchForecast(spot);
  try { return await applyV2(spot, base); } catch { return { data: base, algo: 'v1', note: 'v1 (v2 mislukte)' }; }
}
