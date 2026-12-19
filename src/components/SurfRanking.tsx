import React, { useMemo, useState } from 'react';
import { cn } from '../lib/utils';
import type { AuditForecastDoc, AuditObsDoc } from '../utils/forecastAudit';
import type { SurfRule, TruthFn } from '../utils/surfVerdict';
import type { UserProfile } from '../types';
import { LIVE, PERSONAL_MIN, RANK_MIN_EACH, RANK_MIN_MOMENTS, surfRanking, type RankMode, type RankRow } from '../utils/surfRanking';
import { SKILL_LABEL } from '../utils/surfProfile';

/**
 * Ranglijst "Is er te surfen?" in twee metingen: algemeen (de zee) en persoonlijk (jouw profiel).
 * Elke bron met dezelfde regel en dezelfde vertaling als de meting; uitkomsten als tellingen.
 */

const MODES: { v: RankMode; t: string; help: string }[] = [
  { v: 'algemeen', t: 'Algemeen: de zee', help: 'De regel "te surfen" (golf, periode, wind) op de cijfers van elke bron, en dezelfde regel op de meting.' },
  { v: 'persoonlijk', t: 'Persoonlijk: jouw profiel', help: `De cijfers van elke bron door de NzSurf-vertaling naar het strand en jouw surfvenster (kans ≥ ${PERSONAL_MIN}% = gaan); de meting door precies dezelfde vertaling. Een spotrapport gaat voor.` },
];

function Pills<T extends string | number>({ value, options, onChange, label }: { value: T; options: { v: T; t: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(o => (
        <button key={String(o.v)} role="radio" aria-checked={o.v === value} onClick={() => onChange(o.v)}
          className={cn('min-h-[40px] px-3 rounded-full border text-[13px] cursor-pointer',
            o.v === value ? 'bg-[color:var(--tide-ink)] text-[color:var(--tide-sand)] border-[color:var(--tide-ink)] font-semibold' : 'bg-white text-slate-700 border-slate-300')}>
          {o.t}
        </button>
      ))}
    </div>
  );
}

const nl = (x: number, d = 2) => x.toFixed(d).replace('.', ',');
const sgn = (x: number) => (x > 0 ? `+${x}` : String(x));

function Card({ r, rank, showRank, mode }: { r: RankRow; rank: number; showRank: boolean; mode: RankMode }) {
  const live = r.source === LIVE;
  const yes = r.tp + r.fn, no = r.fp + r.tn;
  const verdict = r.lo !== undefined && r.hi !== undefined
    ? r.lo > 0 ? { t: 'aantoonbaar beter dan NzSurf', c: 'text-emerald-800' } : r.hi < 0 ? { t: 'aantoonbaar slechter dan NzSurf', c: 'text-rose-800' } : { t: 'verschil niet aangetoond', c: 'text-slate-500' }
    : undefined;
  return (
    <li className={cn('rounded-2xl border p-3 bg-white', live ? 'border-orange-300' : 'border-slate-200')}>
      <div className="flex items-baseline gap-2">
        {showRank && <span className="text-[13px] font-bold text-slate-400 tabular-nums w-5">{rank}</span>}
        <span className="text-[15px] font-black text-slate-900 truncate">{r.label}</span>
        {live && <span className="text-[11px] font-bold px-2 rounded-full border border-orange-300 text-orange-800">in de app</span>}
        <span className="ml-auto text-[15px] font-black tabular-nums">{r.score}</span>
      </div>
      {/* Score 0–100; 50 = altijd hetzelfde zeggen */}
      <div className="relative h-2.5 mt-2 rounded-full bg-slate-100" aria-hidden>
        <div className={cn('absolute inset-y-0 left-0 rounded-full', live ? 'bg-orange-600' : 'bg-slate-700')} style={{ width: `${r.score}%` }} />
        <div className="absolute inset-y-[-3px] w-px bg-slate-400" style={{ left: '50%' }} />
      </div>
      <ul className="mt-2 space-y-0.5 text-[13px] text-slate-700 tabular-nums">
        <li><b>{r.tp}</b> van {yes} surfbare momenten gezien{r.fn ? <span className="text-slate-500"> · {r.fn}× gemist</span> : null}</li>
        <li><b>{r.fp}×</b> vals alarm <span className="text-slate-500">op {no} niet-surfbare momenten</span></li>
        {r.delta !== undefined && (
          <li>t.o.v. NzSurf: <b>{sgn(r.delta)}</b>{r.lo !== undefined ? <span className="text-slate-500"> ({sgn(r.lo)} tot {sgn(r.hi!)})</span> : null}
            {verdict && <span className={cn('ml-1', verdict.c)}>· {verdict.t}</span>}</li>
        )}
        {r.bias && <li className="text-[12px] text-slate-500">gecorrigeerd: golf {r.bias.hs >= 0 ? '−' : '+'}{nl(Math.abs(r.bias.hs))} m, wind {r.bias.windKn >= 0 ? '−' : '+'}{nl(Math.abs(r.bias.windKn), 1)} kn</li>}
      </ul>
      {mode === 'persoonlijk' && live && <p className="text-[11px] text-slate-500 mt-1">Op zijn zeewaarden, door dezelfde vertaling als de rest.</p>}
    </li>
  );
}

export function SurfRanking({ forecasts, observations, rule, truthFn, reportFn, user, spotId, labelOf }: {
  forecasts: AuditForecastDoc[]; observations: AuditObsDoc[]; rule: SurfRule; truthFn: TruthFn; reportFn?: TruthFn;
  user?: UserProfile; spotId: string; labelOf: (s: string) => string;
}) {
  const [mode, setMode] = useState<RankMode>('algemeen');
  const [day, setDay] = useState(1);
  const [removeBias, setRemoveBias] = useState(false);
  const canPersonal = !!user;
  const res = useMemo(() => (mode === 'persoonlijk' && !canPersonal) ? null : surfRanking(forecasts, observations, {
    mode, leadDay: day, rule, truthAt: truthFn, reportAt: reportFn, user, spotId, removeBias, labelOf,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [forecasts, observations, mode, day, rule, truthFn, reportFn, user, spotId, removeBias]);
  const help = MODES.find(m => m.v === mode)!.help;

  return (
    <div className="space-y-3">
      <div className="text-[15px] font-black text-slate-900">Wie zegt terecht "ga surfen"?</div>
      <div className="rounded-2xl border border-slate-200 bg-white p-3 space-y-2">
        <Pills<RankMode> label="Meting" value={mode} onChange={setMode} options={MODES.map(m => ({ v: m.v, t: m.t }))} />
        <p className="text-[12px] text-slate-600">{help}</p>
        <Pills<number> label="Vooruit" value={day} onChange={setDay} options={[1, 2, 3].map(d => ({ v: d, t: `Dag ${d}` }))} />
        <label className="flex items-center gap-2 text-[13px] min-h-[40px] cursor-pointer">
          <input type="checkbox" checked={removeBias} onChange={e => setRemoveBias(e.target.checked)} className="w-5 h-5" />
          Vaste afwijking eruit <span className="text-slate-500">(meet het verloop, niet de vaste fout)</span>
        </label>
      </div>

      {mode === 'persoonlijk' && !canPersonal && <p className="text-[13px] text-slate-600">Log in met je profiel om de persoonlijke meting te zien.</p>}
      {mode === 'persoonlijk' && user && (
        <p className="text-[12px] text-slate-600">Jouw profiel: {SKILL_LABEL[user.skillLevel || 'intermediate']}, {user.weight || 75} kg, {user.boards?.length || 0} board(s){user.surfPreferences ? ', eigen voorkeuren' : ''}.</p>
      )}

      {res && (
        <>
          <p className="text-[13px] text-slate-700">
            {res.moments
              ? <>Alle bronnen op <b>dezelfde {res.moments} momenten</b> ({res.days} dagen, overdag, per 3 uur): <b>{res.surfable}</b> surfbaar, {res.notSurfable} niet.</>
              : <>Nog geen {RANK_MIN_MOMENTS} gezamenlijke momenten voor dag {day}.</>}
          </p>
          {res.moments > 0 && !res.enough && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-[13px] text-amber-900">
              <b>Nog geen winnaar.</b> Daarvoor zijn minstens {RANK_MIN_EACH} surfbare én {RANK_MIN_EACH} niet-surfbare momenten nodig. Tot die tijd geen plaatsnummers; de volgorde is alleen een richting.
            </div>
          )}
          {res.rows.some(r => r.lo !== undefined) && (() => {
            const better = res.rows.filter(r => r.lo !== undefined && r.lo > 0).map(r => r.label);
            const worse = res.rows.filter(r => r.hi !== undefined && r.hi < 0).map(r => r.label);
            return (
              <p className="text-[13px] text-slate-800">
                {!better.length && !worse.length ? <><b>Geen bron is aantoonbaar beter of slechter dan NzSurf.</b> De verschillen vallen binnen de onzekerheid.</>
                  : <>{better.length ? <><b>Aantoonbaar beter dan NzSurf:</b> {better.join(', ')}. </> : null}{worse.length ? <><b>Aantoonbaar slechter:</b> {worse.join(', ')}.</> : null}</>}
              </p>
            );
          })()}
          <ol className="space-y-2">
            {res.rows.map((r, i) => <Card key={r.source} r={r} rank={i + 1} showRank={res.enough} mode={mode} />)}
          </ol>
          {res.dropped.length > 0 && <p className="text-[12px] text-slate-500">Niet meegeteld: {res.dropped.map(d => `${d.label} (${d.reason})`).join(' · ')}.</p>}
          <p className="text-[12px] text-slate-500">
            Score = gemiddelde van "gezien" en "terecht nee". Wie altijd hetzelfde zegt, scoort 50 (streepje).
            NzSurf v1 en de nagerekende v2 doen niet mee; Open-Meteo ook niet (kopie). Dagoordelen (Wompy) en sites zonder golfhoogte vallen af.
          </p>
        </>
      )}
    </div>
  );
}
