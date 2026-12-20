import React, { useEffect, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { aiProviderLabel, generateViaServer } from '../services/aiServer';
import { SUMMARY_PROMPT } from '../utils/auditDigest';

/**
 * AI-samenvatting van de audit, bovenaan de Beta-pagina. Wordt pas gemaakt als je op de
 * knop drukt (kost een AI-aanroep). De laatste samenvatting per spot en periode blijft op
 * dit toestel bewaard, met het moment waarop hij gemaakt is.
 */
interface Summary { kop: string; punten: string[]; actie?: string; at: string; via: string }
const KEY = (spotId: string, period: string) => `nzs_audit_summary_${spotId}_${period}`;

/**
 * Antwoord van de AI omzetten. Ruim: andere sleutelnamen, punten als tekst, of helemaal geen
 * JSON (dan de tekst zelf, in alinea's). Leeg antwoord → duidelijke fout met wat er terugkwam.
 */
export function parseSummary(text: string): Summary {
  const base = { at: new Date().toISOString(), via: aiProviderLabel() };
  const clean = (text || '').replace(/```(?:json)?/gi, '').trim();
  if (!clean) throw new Error('De AI gaf een leeg antwoord. Probeer het opnieuw.');
  const m = clean.match(/\{[\s\S]*\}/);
  let j: any = null;
  if (m) { try { j = JSON.parse(m[0]); } catch { j = null; } }
  if (j && typeof j === 'object') {
    const o = j.samenvatting && typeof j.samenvatting === 'object' ? j.samenvatting : j;
    const kop = o.kop ?? o.titel ?? o.headline ?? o.oordeel ?? (typeof j.samenvatting === 'string' ? j.samenvatting : undefined);
    let punten = o.punten ?? o.bevindingen ?? o.points ?? o.bullets;
    if (typeof punten === 'string') punten = punten.split(/\n+|(?<=\.)\s+(?=[A-Z])/).map((x: string) => x.replace(/^[-•*\d.)\s]+/, '').trim()).filter(Boolean);
    const actie = o.actie ?? o.volgende_stap ?? o.advies ?? o.action;
    if (kop || Array.isArray(punten)) {
      return { kop: String(kop || 'Samenvatting'), punten: (Array.isArray(punten) ? punten : []).map(String).slice(0, 6), actie: actie ? String(actie) : undefined, ...base };
    }
  }
  // Geen bruikbare JSON: toon de tekst zelf.
  const lines = clean.split(/\n+/).map(l => l.replace(/^[-•*#\s]+/, '').trim()).filter(Boolean);
  if (!lines.length) throw new Error(`Onverwacht antwoord van de AI: ${clean.slice(0, 160)}`);
  return { kop: lines[0], punten: lines.slice(1, 7), ...base };
}

export function AuditSummary({ spotId, periodKey, makeDigest }: {
  spotId: string; periodKey: string; makeDigest: () => Promise<unknown>;
}) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    try { const s = localStorage.getItem(KEY(spotId, periodKey)); setSum(s ? JSON.parse(s) : null); } catch { setSum(null); }
  }, [spotId, periodKey]);

  const run = async () => {
    setBusy(true); setError(null);
    try {
      const digest = await makeDigest();
      const text = await generateViaServer({
        contents: [{ text: SUMMARY_PROMPT(digest) }],
        config: { responseMimeType: 'application/json', temperature: 0.2 },
      });
      const s = parseSummary(text);
      setSum(s);
      try { localStorage.setItem(KEY(spotId, periodKey), JSON.stringify(s)); } catch { /* geen opslag */ }
    } catch (e: any) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const when = sum ? new Date(sum.at).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <section aria-labelledby="ai-sum-t" className="rounded-2xl border border-slate-300 bg-[color:var(--tide-ink)] text-[color:var(--tide-sand)] p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Sparkles className="w-4 h-4 shrink-0" aria-hidden />
        <h4 id="ai-sum-t" className="text-[15px] font-black">Samenvatting</h4>
        {sum && <span className="ml-auto text-[11px] opacity-70">{when}</span>}
      </div>

      {busy && <p className="flex items-center gap-2 text-[14px]" role="status"><Loader2 className="w-4 h-4 animate-spin" /> De AI leest de cijfers…</p>}
      {!busy && sum && (
        <div className="space-y-2" aria-live="polite">
          <p className="text-[16px] font-bold leading-snug">{sum.kop}</p>
          <ul className="space-y-1.5 text-[14px] leading-snug list-disc pl-5">{sum.punten.map((p, i) => <li key={i}>{p}</li>)}</ul>
          {sum.actie && <p className="text-[14px]"><b>Volgende stap:</b> {sum.actie}</p>}
          <p className="text-[11px] opacity-70">Gemaakt met {sum.via} uit de cijfers op deze pagina. Controleer belangrijke conclusies in de tabellen hieronder.</p>
        </div>
      )}
      {!busy && !sum && !error && <p className="text-[14px] opacity-85">Nog geen samenvatting voor deze spot en periode. Een AI vat de cijfers hieronder samen in een paar zinnen.</p>}
      {error && <p className="text-[13px] rounded-lg bg-rose-50 text-rose-800 p-2" role="alert">Samenvatting mislukt: {error}</p>}

      <button onClick={run} disabled={busy}
        className="min-h-[44px] px-4 rounded-xl bg-[color:var(--tide-sand)] text-[color:var(--tide-ink)] text-[14px] font-bold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60">
        <Sparkles className="w-4 h-4" aria-hidden /> {sum ? 'Opnieuw samenvatten' : 'Maak samenvatting'}
      </button>
    </section>
  );
}
