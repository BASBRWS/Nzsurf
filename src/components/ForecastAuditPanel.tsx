import React, { useEffect, useMemo, useRef, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { Download, Loader2, Trophy, Filter, Camera, Eye } from 'lucide-react';
import { db } from '../lib/firebase';
import { SpotReportAudit } from './SpotReportAudit';
import { SurfAuditBoard } from './SurfAuditBoard';
import { FairCompare } from './FairCompare';
import { DEFAULT_RULE, obsTruth } from '../utils/surfVerdict';
import { canCollectInApp, runAppAuditCollect } from '../services/auditCollector';
import { importSecretSwellScreenshots } from '../services/secretSwellImport';
import { canScanApp, scanAndImportSecretSwell } from '../services/secretSwellAppScan';
import { cn } from '../lib/utils';
import { saveFileOrAlert, saveBinaryFile } from '../utils/saveFile';
import { TableHelp } from './TableHelp';
import { buildV2Docs, V2_SOURCE } from '../utils/forecastV2';
import { buildFullReport } from '../utils/auditReport';
import { htmlToPdfBase64 } from '../utils/reportPdf';
import { FileText } from 'lucide-react';
import { WebcamPanel, WebcamQuick } from './WebcamPanel';
import { loadWebcamMeasurements } from '../services/webcamMeasure';
import { SurfSpot, UserProfile } from '../types';
import { ChanceTestPanel } from './ChanceTestPanel';
import { V2CheckPanel } from './V2CheckPanel';
import { BronnenOverzicht } from './BronnenOverzicht';
import { AuditSummary } from './AuditSummary';
import { auditStatus, buildAuditDigest } from '../utils/auditDigest';
import {
  AuditForecastDoc, AuditObsDoc, AuditParam, auditView, cleanObservations, SpotReportLike, PARAMS, LEAD_BUCKETS, LeadBucket, MIN_N,
  buildPairs, scorePairs, toCsv, Pair,
} from '../utils/forecastAudit';

/**
 * Beta: voorspellingsaudit voor Ouddorp. Wie voorspelt welk onderdeel het best,
 * per vooruitkijktijd — met filters en export (CSV voor Excel, JSON).
 */

const PERIODS = [
  { key: 7, label: '7 dagen' },
  { key: 30, label: '30 dagen' },
  { key: 90, label: '90 dagen' },
  { key: 0, label: 'Alles' },
];
const WIND_FILTERS = [
  { key: 0, label: 'Alle wind' }, { key: 10, label: 'Wind ≥ 10 kn' }, { key: 16, label: 'Wind ≥ 16 kn' }, { key: 22, label: 'Wind ≥ 22 kn' },
];
const WAVE_FILTERS = [
  { key: 0, label: 'Alle golven' }, { key: 0.5, label: 'Golf ≥ 0,5 m' }, { key: 1, label: 'Golf ≥ 1 m' }, { key: 1.5, label: 'Golf ≥ 1,5 m' },
];

// De audit draait voor Ouddorp (zie scripts/forecast-audit.ts).
// Auditspots (zie scripts/forecast-audit.ts). Metingen gedeeld (boei Maasgeul 2, wind Europlatform).
// Alle bronnen tellen mee (de aan/uit-knoppen per bron zijn weg).
const hidden = new Set<string>();

const AUDIT_SPOTS = [
  { id: 'ouddorp-p-noordweg', name: 'Ouddorp', buoy: 'boei Maasgeul 2, 20 km van Ouddorp — oudere dagen Schouwenbank, 41 km' },
  { id: 'maasvlakte', name: 'Maasvlakte', buoy: 'boei Maasgeul 2, vlak voor de Maasvlakte (±5 km) — oudere dagen Schouwenbank' },
] as const;
type AuditSpotId = typeof AUDIT_SPOTS[number]['id'];

const fmtNum = (v: number, d = 2) => v.toFixed(d).replace('.', ',');

// Website: download; app: deelmenu (opslaan in Bestanden/Drive, mailen).
const download = saveFileOrAlert;

export function ForecastAuditPanel({ spots = [], user }: { spots?: SurfSpot[]; user?: UserProfile } = {}) {
  const [period, setPeriod] = useState(30);
  const [spotId, setSpotId] = useState<AuditSpotId>(() => {
    try { return (localStorage.getItem('nzs_audit_spot') as AuditSpotId) || 'ouddorp-p-noordweg'; } catch { return 'ouddorp-p-noordweg'; }
  });
  const AUDIT_SPOT_ID = spotId;
  const auditSpot = AUDIT_SPOTS.find(s => s.id === spotId) ?? AUDIT_SPOTS[0];
  const chooseSpot = (id: AuditSpotId) => { setSpotId(id); try { localStorage.setItem('nzs_audit_spot', id); } catch { /* geen opslag */ } };
  const [param, setParam] = useState<AuditParam>('hs');
  const [bucket, setBucket] = useState<LeadBucket | 'all'>('all');
  const [minWind, setMinWind] = useState(0);
  const [minWave, setMinWave] = useState(0);
  const [forecasts, setForecasts] = useState<AuditForecastDoc[] | null>(null);
  const [observations, setObservations] = useState<AuditObsDoc[]>([]);
  // Ongefilterd zoals in Firestore (met golfrichting, zonder windomrekening): voor de ruwe export.
  const rawRef = useRef<{ forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; v2: AuditForecastDoc[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Spotrapporten: de echte strandtoets ("Hoe is het om te surfen?") en de foto-schatting.
  const [reports, setReports] = useState<SpotReportLike[] | null>(null);
  const [reportsError, setReportsError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    getDocs(collection(db, 'spotReports'))
      .then(snap => { if (!cancelled) setReports(snap.docs.map(d => d.data() as SpotReportLike)); })
      .catch(e => { if (!cancelled) setReportsError(e?.message || String(e)); });
    return () => { cancelled = true; };
  }, []);
  const [swell, setSwell] = useState<{ busy: boolean; lines?: string[] }>({ busy: false });
  const [appCollect, setAppCollect] = useState<{ busy: boolean; results?: string[] }>({ busy: false });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setForecasts(null); setError(null);
      try {
        const from = period ? new Date(Date.now() - period * 86400e3).toISOString().slice(0, 10) : '0000';
        // Verwachtingen tot 7 dagen vóór de periode tellen mee (hun doel valt erin).
        const fcFrom = period ? new Date(Date.now() - (period + 7) * 86400e3).toISOString().slice(0, 10) : '0000';
        const [fcSnap, obsSnap] = await Promise.all([
          getDocs(query(collection(db, 'auditForecasts'), where('runDate', '>=', fcFrom))),
          getDocs(query(collection(db, 'auditObservations'), where('date', '>=', from))),
        ]);
        if (cancelled) return;
        // Alleen de gekozen spot (oude documenten zonder spotId horen bij Ouddorp).
        const rawFc = fcSnap.docs.map(d => d.data() as AuditForecastDoc)
          .filter(f => (f.spotId || 'ouddorp-p-noordweg') === spotId);
        const rawObs = obsSnap.docs.map(d => d.data() as AuditObsDoc);
        const fc = auditView(rawFc, spotId);
        const obs = cleanObservations(rawObs);
        // NzSurf v2: open modellen afgesteld op metingen, per ophaaldag berekend met alleen
        // de kennis van vóór dat moment (zie utils/forecastV2.ts). Vervangt hybride en concept.
        let v2: AuditForecastDoc[] = [];
        try { v2 = buildV2Docs(fc, obs); } catch (e) { console.warn('NzSurf v2 niet berekend', e); }
        rawRef.current = { forecasts: rawFc, observations: rawObs, v2 };
        setForecasts([...fc, ...v2]);
        setObservations(obs);
      } catch (e: any) {
        if (!cancelled) setError(e?.message || String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [period, spotId]);

  const allPairs = useMemo(() => (forecasts ? buildPairs(forecasts, observations) : []), [forecasts, observations]);
  const sources = useMemo(() => {
    const m = new Map<string, { label: string; kind: string }>();
    // v2 is het live algoritme; v1 blijft in de audit als vast vergelijkingspunt.
    // "nagerekend" = achteraf berekend met de v2-regels (boeiregel); "live" = wat de app echt liet zien (eigen kans).
    const labelFor = (f: AuditForecastDoc) => f.kind === 'nzsurf' ? 'NzSurf v1 (basis)' : f.source === V2_SOURCE ? 'NzSurf v2 (nagerekend)' : f.source === 'nzsurf-v2-live' ? 'NzSurf v2 (live, in de app)' : f.label;
    (forecasts || []).forEach(f => m.set(f.source, { label: labelFor(f), kind: f.kind }));
    const rank = (id: string, kind: string) => (id === 'nzsurf-v2-live' ? 0 : id === V2_SOURCE ? 1 : kind === 'nzsurf' ? 2 : 3);
    return [...m.entries()].sort((a, b) => rank(a[0], a[1].kind) - rank(b[0], b[1].kind) || a[1].label.localeCompare(b[1].label));
  }, [forecasts]);

  const visibleSources = useMemo(
    () => sources.filter(([id]) => !hidden.has(id)).map(([id, s]) => ({ source: id, label: s.label, kind: s.kind })),
    [sources, hidden],
  );

  // Filters (zonder het onderdeel) — gebruikt voor de "ons algo vs de rest"-samenvatting.
  const condPairs = useMemo(() => allPairs.filter(p =>
    !hidden.has(p.source)
    && (!minWind || (p.obsWindKn ?? -1) >= minWind)
    && (!minWave || (p.obsHs ?? -1) >= minWave)
  ), [allPairs, hidden, bucket, minWind, minWave]);
  const pairs = useMemo(() => condPairs.filter(p => p.param === param), [condPairs, param]);
  const fairTruth = useMemo(() => obsTruth(observations, DEFAULT_RULE), [observations]);
  const fairLabel = (id: string) => sources.find(([s]) => s === id)?.[1].label ?? id;

  const prm = PARAMS.find(p => p.key === param)!;
  const exportRows = (rows: Pair[]) => rows.map(p => ({
    bron: p.label, bron_id: p.source, verwacht_op: p.runDate, geldig_utc: p.t, uren_vooruit: p.lead, looptijd: p.bucket,
    onderdeel: p.param, verwachting: p.fc, meting: p.obs, fout: p.err, gemeten_wind_kn: p.obsWindKn ?? '', gemeten_golf_m: p.obsHs ?? '',
  }));
  const stamp = new Date().toISOString().slice(0, 10);

  // Rapport over alle auditspots (Ouddorp én Maasvlakte), met grafieken; als PDF of HTML.
  const [reportBusy, setReportBusy] = useState<string | null>(null);
  const makeReport = async (kind: 'pdf' | 'html') => {
    setReportBusy('gegevens laden…');
    try {
      // Het rapport gaat altijd over alle gemeten data, los van het periodefilter hierboven.
      const [snap, obsSnap, webcam] = await Promise.all([
        getDocs(collection(db, 'auditForecasts')),
        getDocs(collection(db, 'auditObservations')),
        loadWebcamMeasurements().catch(() => [] as Awaited<ReturnType<typeof loadWebcamMeasurements>>),
      ]);
      const docs = snap.docs.map(d => d.data() as AuditForecastDoc);
      const allObs = cleanObservations(obsSnap.docs.map(d => d.data() as AuditObsDoc));
      const dates = allObs.map(o => o.date).sort();
      const fmtD = (d?: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '?');
      const periodLabel = `alle gemeten data (${fmtD(dates[0])} t/m ${fmtD(dates[dates.length - 1])})`;
      setReportBusy('rekenen…');
      const spots = AUDIT_SPOTS.map(sp => {
        const fc = auditView(docs.filter(f => (f.spotId || 'ouddorp-p-noordweg') === sp.id), sp.id);
        let extra: AuditForecastDoc[] = [];
        try { extra = buildV2Docs(fc, allObs); } catch (e) { console.warn('NzSurf v2 niet berekend', e); }
        return { id: sp.id, name: sp.name, forecasts: [...fc, ...extra], buoyNote: sp.buoy };
      });
      const webcamSites = [...docs.filter(f => f.spotId === 'maasvlakte'), ...(spots.find(x => x.id === 'maasvlakte')?.forecasts.filter(f => f.source === V2_SOURCE) || [])];
      const { html } = buildFullReport({ spots, observations: allObs, reports: reports || [], webcam, webcamSites, periodLabel });
      if (kind === 'html') { download(`nzsurf-rapport-${stamp}.html`, html, 'text/html;charset=utf-8'); return; }
      const b64 = await htmlToPdfBase64(html, st => setReportBusy(st));
      setReportBusy('opslaan…');
      await saveBinaryFile(`nzsurf-rapport-${stamp}.pdf`, b64, 'application/pdf');
    } catch (e: any) {
      window.alert(`Rapport maken mislukt: ${e?.message || e}`);
    } finally {
      setReportBusy(null);
    }
  };

  const periodLabel = PERIODS.find(p => p.key === period)?.label === 'Alles' ? 'alle data' : `laatste ${PERIODS.find(p => p.key === period)?.label}`;
  // Statusregel: komt de data binnen? (De datawacht stuurt bij uitval ook een pushbericht.)
  const st = forecasts ? auditStatus(forecasts, observations) : null;
  const ageH = (iso?: string) => (iso ? (Date.now() - Date.parse(iso)) / 3600e3 : Infinity);
  // De audit noemt een ophaaldag naar de UTC-datum; rond middernacht scheelt dat een dag met NL.
  const todayNl = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
  const isToday = (d?: string) => !!d && (d === todayNl || d === new Date().toISOString().slice(0, 10));
  const surflineOld = !!st && (!st.surflineLast || ageH(`${st.surflineLast}T12:00:00Z`) > 36);
  const collectDue = canCollectInApp() && surflineOld;
  const chip = (ok: boolean, text: string) => (
    <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5', ok ? 'border-emerald-300 text-emerald-800 bg-emerald-50' : 'border-amber-300 text-amber-900 bg-amber-50')}>
      <span aria-hidden>{ok ? '✓' : '!'}</span>{text}
    </span>
  );
  const statusLine = st ? (
    <div className="flex flex-wrap gap-1.5 text-[12px]" aria-label="Datastatus">
      {chip(ageH(st.lastObsHour) < 4, st.lastObsHour ? `meting ${new Date(Date.parse(st.lastObsHour) + 3600e3).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}` : 'geen meting')}
      {chip(isToday(st.lastRunDate) && st.sourcesWithData >= st.sourcesLastRun - 2, `bronnen ${st.sourcesWithData}/${st.sourcesLastRun}${isToday(st.lastRunDate) ? ' vandaag' : ` (${st.lastRunDate})`}`)}
      {chip(!surflineOld, st.surflineLast ? `Surfline ${isToday(st.surflineLast) ? 'vandaag' : st.surflineLast.slice(5).split('-').reverse().join('-')}` : 'Surfline nooit')}
    </div>
  ) : null;

  return (
    <div className="bg-white/90 border border-slate-200 rounded-3xl p-4 sm:p-6 space-y-5">
      {/* Kop: spot en periode gelden voor de hele pagina. */}
      <div className="space-y-2">
        <h3 className="text-lg font-black uppercase text-slate-900 flex items-center gap-2"><Trophy className="w-5 h-5 text-amber-500" aria-hidden /> Audit — {auditSpot.name}</h3>
        <div role="radiogroup" aria-label="Spot" className="flex flex-wrap gap-1.5">
          {AUDIT_SPOTS.map(sp => (
            <button key={sp.id} role="radio" aria-checked={sp.id === spotId} onClick={() => chooseSpot(sp.id)}
              className={cn('min-h-[40px] px-3 rounded-full border text-[13px] font-semibold cursor-pointer', sp.id === spotId ? 'bg-[color:var(--tide-ink)] text-[color:var(--tide-sand)] border-[color:var(--tide-ink)]' : 'bg-white text-slate-700 border-slate-300')}>
              {sp.name}
            </button>
          ))}
        </div>
        <div role="radiogroup" aria-label="Periode" className="flex flex-wrap gap-1.5">
          {PERIODS.map(p => (
            <button key={p.key} role="radio" aria-checked={p.key === period} onClick={() => setPeriod(p.key)}
              className={cn('min-h-[40px] px-3 rounded-full border text-[13px] cursor-pointer', p.key === period ? 'bg-slate-200 text-slate-900 border-slate-400 font-semibold' : 'bg-white text-slate-700 border-slate-300')}>
              {p.label}
            </button>
          ))}
        </div>
        {statusLine}
        <WebcamQuick spots={spots} enabled={canCollectInApp()} />
        <details className="text-[12px] text-slate-600">
          <summary className="cursor-pointer font-semibold">Hoe werkt deze audit?</summary>
          <p className="mt-1">
            Elke dag legt een workflow de verwachtingen van alle bronnen vast; elk uur haalt hij de metingen van Rijkswaterstaat op (golf: {auditSpot.buoy}; wind: Lichteiland Goeree, eerder Europlatform).
            Fout = verwachting − meting. MAE = gemiddelde afwijking; bias = structureel te hoog (+) of te laag (−). Onder {MIN_N} metingen is een score nog niet betrouwbaar.
          </p>
        </details>
      </div>

      {/* 1. AI-samenvatting: alleen op verzoek (knop). */}
      {forecasts && (
        <AuditSummary spotId={spotId} periodKey={String(period)} makeDigest={async () => {
          let webcamLast: string | undefined;
          try { webcamLast = (await loadWebcamMeasurements())[0]?.runAt; } catch { /* zonder webcam */ }
          return buildAuditDigest({ forecasts, observations, pairs: allPairs, spotId, spotName: auditSpot.name, periodLabel, user,
            status: auditStatus(forecasts, observations, webcamLast), labelOf: fairLabel });
        }} />
      )}

      {/* Klopt NzSurf v2? Persoonlijk advies en algemene voorspelling, alleen v2 live, in gewone taal. */}
      <V2CheckPanel user={user} spots={spots} pairs={allPairs} forecasts={forecasts} observations={observations} spotId={spotId} spotName={auditSpot.name}
        periodLabel={periodLabel} />

      {error && <p className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3">Kon de auditdata niet laden: {error}</p>}
      {!forecasts && !error && <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Laden…</div>}

      {forecasts && (
        <>
          {/* Overzicht: welke bron voorspelt de zee het best (ranglijst, te hoog/laag, tabel, tijdreeks, afkomst, dekking). */}
          <div className="rounded-2xl border border-slate-300 bg-[#f7f4ec] p-3 sm:p-4">
            <BronnenOverzicht forecasts={forecasts} observations={observations} pairs={allPairs} spotName={auditSpot.name}
              periodLabel={periodLabel} />
          </div>

          {/* 4. Wie zegt terecht "ga surfen"? (algemeen en persoonlijk; de andere tabbladen voor analyse) */}
          <SurfAuditBoard forecasts={forecasts} observations={observations} sources={visibleSources} reports={reports || []} spotId={AUDIT_SPOT_ID} user={user} initialTab="score" />

          {/* 5. Data verzamelen: wat de app zelf ophaalt. Open als er iets achterloopt. */}
          <details className="rounded-2xl border border-slate-300 p-3 [&[open]]:space-y-3" open={collectDue}>
            <summary className="text-sm font-black text-slate-800 cursor-pointer min-h-[32px]">Data verzamelen: Surfline, surfnerd, Secret Swell, webcam{collectDue ? ' — er loopt iets achter' : ''}</summary>
            {/* Surfline en surfnerd weren de GitHub-servers; de app op de telefoon haalt ze op. */}
            {canCollectInApp() ? (
              <div className="rounded-xl border border-slate-200 p-3 space-y-1.5">
                <button
                  disabled={appCollect.busy}
                  onClick={async () => {
                    setAppCollect({ busy: true });
                    const results = await runAppAuditCollect().catch((e: any) => [`fout: ${e?.message || e}`]);
                    setAppCollect({ busy: false, results: results || [] });
                  }}
                  className="text-xs font-bold px-3 py-2 rounded-xl bg-slate-900 text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {appCollect.busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Surfline &amp; surfnerd nu ophalen
                </button>
                <p className="text-[11px] text-slate-500">Opent ±40–120 s een browservenster (Ouddorp én Maasvlakte). Verschijnt er een Cloudflare-vinkje ("Ik ben een mens"), tik dat dan aan. De app vraagt hier ook 1x per dag om bij openen.</p>
                {appCollect.results && <ul className="text-[11px] font-mono text-slate-700">{appCollect.results.map(r => <li key={r}>{r}</li>)}</ul>}
              </div>
            ) : (
              <p className="text-[11px] text-slate-500">Surfline en surfnerd worden opgehaald door de Android-app (browservenster, 1x per dag); op de website kan dat niet.</p>
            )}

            {/* Secret Swell heeft alleen een app: schermafbeelding → AI → bron "secretswell". */}
            <div className="rounded-xl border border-slate-200 p-3 space-y-1.5">
              {canScanApp() && (
                <button disabled={swell.busy} onClick={async () => {
                  setSwell({ busy: true, lines: ['Even toestemming geven…'] });
                  try {
                    const r = await scanAndImportSecretSwell(st => setSwell({ busy: true, lines: [st] }));
                    setSwell({ busy: false, lines: [`✓ ${r.points} punten opgeslagen (meegekeken)`, ...r.summary] });
                  } catch (err: any) {
                    setSwell({ busy: false, lines: String(err?.message || err).split(' | ').map(l => (l.startsWith('✗') ? l : `✗ ${l}`)) });
                  }
                }} className="mr-2 mb-1 text-xs font-bold px-3 py-2 rounded-xl bg-cyan-700 text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
                  {swell.busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Eye className="w-3.5 h-3.5" />} Scan Secret Swell
                </button>
              )}
              <label className={cn('text-xs font-bold px-3 py-2 rounded-xl bg-slate-900 text-white inline-flex items-center gap-1.5 cursor-pointer', swell.busy && 'opacity-50 pointer-events-none')}>
                {swell.busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />} Secret Swell: schermafbeelding(en) toevoegen
                <input type="file" accept="image/*" multiple className="hidden" onChange={async e => {
                  const files = [...(e.target.files || [])];
                  e.target.value = '';
                  if (!files.length) return;
                  setSwell({ busy: true });
                  try {
                    const r = await importSecretSwellScreenshots(files);
                    setSwell({ busy: false, lines: [`✓ ${r.points} punten opgeslagen`, ...r.summary] });
                  } catch (err: any) {
                    // Eén regel per overgeslagen schermafbeelding, zonder dubbel ✗.
                    setSwell({ busy: false, lines: String(err?.message || err).split(' | ').map(l => (l.startsWith('✗') ? l : `✗ ${l}`)) });
                  }
                }} />
              </label>
              <p className="text-[11px] text-slate-500">
maak 's ochtends in Secret Swell schermafbeeldingen van Ouddorp en/of de Maasvlakte: het dashboard en/of de spotpagina met de uurtabel
                (doorscrollen mag; kies ze allemaal in één keer, beide spots door elkaar). De AI leest de spotnaam en de getallen en koppelt elke
                schermafbeelding aan de juiste spot; controleer ze hieronder. Andere spots worden overgeslagen. Latere uploads op dezelfde dag vullen aan.
              </p>
              {swell.lines && <ul className="text-[11px] font-mono text-slate-700">{swell.lines.map(l => <li key={l}>{l}</li>)}</ul>}
            </div>

            {/* Webcam Maasvlakte: golf aan het strand naast de boei Maasgeul 2. */}
            <WebcamPanel observations={observations} onDownload={download} enabled={canCollectInApp()} spots={spots} />

          </details>

          {/* Uitgebreid: alle bronnen, v1 en v2-nagerekend. Voor analyse; het antwoord staat hierboven. */}
          <details className="rounded-2xl border border-slate-300 p-3 [&[open]]:space-y-5">
            <summary className="text-sm font-black text-slate-800 cursor-pointer min-h-[32px]">Uitgebreid: analyse, filters, export en spotrapporten</summary>

          {/* Kans tegen werkelijkheid: NzSurf nu, test (persoonlijk) en NzSurf v2 tegen het webcamoordeel. */}
          {user && <ChanceTestPanel user={user} spots={spots} audit={forecasts || []} />}

          {/* Status laatste ophaalronde per bron (kapotte uitlezer valt hier op) */}
          {(() => {
            const lastRun = [...new Set(forecasts.map(f => f.runDate))].sort().pop();
            const latest = forecasts.filter(f => f.runDate === lastRun);
            return latest.length ? (
              <details className="rounded-xl border border-slate-200 p-3">
                <summary className="text-xs font-bold text-slate-700 cursor-pointer">Laatste ophaalronde ({lastRun}): {latest.filter(f => f.points?.length).length} van {latest.length} bronnen met data</summary>
                <ul className="mt-2 space-y-0.5 text-[11px] font-mono text-slate-600">
                  {latest.sort((a, b) => a.label.localeCompare(b.label)).map(f => (
                    <li key={f.source}>{f.points?.length ? '✓' : '✗'} {f.label}: {f.points?.length || 0} punten{f.note ? ` — ${f.note}` : ''}</li>
                  ))}
                </ul>
              </details>
            ) : null;
          })()}

          {/* Filters: per regel één keuze, direct zichtbaar (geen uitklaplijsten). */}
          {(() => {
            const short = (l: string) => l.replace(/^Wind ≥ /, '≥ ').replace(/^Golf ≥ /, '≥ ').replace(/^Alle wind$|^Alle golven$|^Alle looptijden$/, 'Alles').replace(/ \(.*\)$/, '');
            const rows: { name: string; value: string; set: (v: string) => void; opts: { v: string; l: string }[] }[] = [
              { name: 'Variabele', value: param, set: v => setParam(v as AuditParam), opts: PARAMS.map(p => ({ v: p.key, l: p.key === 'tpPeak' ? 'Piekperiode' : p.label })) },
              { name: 'Wind', value: String(minWind), set: v => setMinWind(Number(v)), opts: WIND_FILTERS.map(f => ({ v: String(f.key), l: short(f.label) })) },
              { name: 'Golf', value: String(minWave), set: v => setMinWave(Number(v)), opts: WAVE_FILTERS.map(f => ({ v: String(f.key), l: short(f.label) })) },
            ];
            const changed = minWind !== 0 || minWave !== 0;
            return (
              <div className="rounded-2xl border border-slate-200 bg-white p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1 text-[11px] font-bold uppercase tracking-wide text-slate-500"><Filter className="w-3.5 h-3.5" /> Filters</div>
                  {changed && (
                    <button onClick={() => { setBucket('all'); setMinWind(0); setMinWave(0); }}
                      className="text-[12px] underline underline-offset-2 text-slate-600 cursor-pointer">standaard</button>
                  )}
                </div>
                {rows.map(r => (
                  <div key={r.name} className="flex items-start gap-2">
                    <span className="w-[64px] shrink-0 pt-2 text-[12px] font-semibold text-slate-500">{r.name}</span>
                    <div role="radiogroup" aria-label={r.name} className="flex gap-1.5 overflow-x-auto pb-1 -mr-3 pr-3 [scrollbar-width:none]">
                      {r.opts.map(o => {
                        const on = o.v === r.value;
                        return (
                          <button key={o.v} role="radio" aria-checked={on} onClick={() => r.set(o.v)}
                            className={cn('shrink-0 min-h-[36px] px-3 rounded-full border text-[13px] whitespace-nowrap cursor-pointer transition-colors',
                              on ? 'bg-[color:var(--tide-ink)] text-[color:var(--tide-sand)] border-[color:var(--tide-ink)] font-semibold' : 'bg-white text-slate-700 border-slate-300')}>
                            {o.l}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Variabelen tegen de boei: eerlijk vergeleken (zelfde dag vooruit, zelfde raster, zelfde momenten). */}
          <div className="rounded-2xl border border-cyan-200 bg-cyan-50/40 p-3">
            <FairCompare title="Op zee, tegen de boei: eerlijk vergeleken" forecasts={forecasts} observations={observations}
              pairs={condPairs} rule={DEFAULT_RULE} truthFn={fairTruth} labelOf={fairLabel} initialTopic={param} />
            {(minWind || minWave) ? <p className="text-[11px] text-slate-600 mt-2">Filter wind/golf actief: alleen momenten met {minWind ? `gemeten wind ≥ ${minWind} kn` : ''}{minWind && minWave ? ' en ' : ''}{minWave ? `gemeten golf ≥ ${String(minWave).replace('.', ',')} m` : ''} (geldt voor de variabelen, niet voor "Te surfen?").</p> : null}
          </div>


          {/* Export */}
          <div className="flex flex-wrap gap-2">
            <button disabled={!!reportBusy} onClick={() => makeReport('pdf')}
              className="text-xs font-bold px-3 py-2 rounded-xl bg-cyan-600 text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-60">
              {reportBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />} {reportBusy || 'Rapport (PDF)'}</button>
            <button disabled={!!reportBusy} onClick={() => makeReport('html')}
              className="text-xs font-bold px-3 py-2 rounded-xl bg-white border border-cyan-600 text-cyan-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-60"><FileText className="w-3.5 h-3.5" /> Rapport (HTML)</button>
            <button onClick={() => download(`nzsurf-audit-vergelijkingen-${stamp}.csv`, toCsv(exportRows(condPairs)), 'text/csv;charset=utf-8')}
              className="text-xs font-bold px-3 py-2 rounded-xl bg-slate-900 text-white flex items-center gap-1.5 cursor-pointer"><Download className="w-3.5 h-3.5" /> Vergelijkingen (CSV, gefilterd)</button>
            <button onClick={async () => {
              // Webcammetingen (Maasvlakte, alle) erbij: de waarheid aan het strand. Zonder het voorbeeldplaatje.
              let webcam: unknown[] = [], webcamError: string | undefined;
              try { webcam = (await loadWebcamMeasurements()).map(({ thumb, ...m }) => m); } catch (e: any) { webcamError = e?.message || String(e); }
              // Echt ruw: Firestore-documenten zoals opgeslagen (incl. golfrichting en alle extra velden),
              // plus de achteraf nagerekende v2 als aparte, gemarkeerde documenten.
              const raw = rawRef.current;
              const exportForecasts = raw ? [...raw.forecasts, ...raw.v2.map(f => ({ ...f, recomputed: true }))] : forecasts;
              const exportObs = raw ? raw.observations : observations;
              download(`nzsurf-audit-ruw-${stamp}.json`, JSON.stringify({ spotId, exportedAt: new Date().toISOString(), forecasts: exportForecasts, observations: exportObs, webcam, ...(webcamError ? { webcamError } : {}) }, null, 1), 'application/json');
            }}
              className="text-xs font-bold px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-800 flex items-center gap-1.5 cursor-pointer"><Download className="w-3.5 h-3.5" /> Ruwe data (JSON)</button>
          </div>
          <p className="text-[10px] text-slate-500">Het rapport (PDF/HTML) gaat altijd over alle gemeten data van Ouddorp en de Maasvlakte; de periode en filters hierboven gelden alleen voor dit scherm en de CSV-exports.</p>
          <p className="text-[10px] text-slate-500">CSV gebruikt puntkomma's en decimale komma's en opent direct in Excel. In de app opent een export het deelmenu: kies "Opslaan in Bestanden", Drive of mail.</p>

          <SpotReportAudit reports={reports} reportsError={reportsError} auditDocs={forecasts} auditSpotId={AUDIT_SPOT_ID} onDownload={download} />
          </details>
        </>
      )}
    </div>
  );
}
