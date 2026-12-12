import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { generateViaServer } from './aiServer';
import { SecretSwellRead, SECRETSWELL_SPOTS, mergeAuditPoints, secretSwellSpotOf, secretSwellToPoints } from '../utils/siteParsers';
import { AuditPoint } from '../utils/forecastAudit';

/**
 * Secret Swell heeft geen website; de admin maakt een schermafbeelding van het
 * Ouddorp-dashboard in die app. De AI (zelfde server-route als de spotrapport-foto's)
 * leest de getallen eruit; we slaan ze op als bron "secretswell" in auditForecasts.
 */


const PROMPT = `Dit is een schermafbeelding van de surf-app Secret Swell.
Lees de getallen precies af. Verzin niets: laat een veld weg als je het niet zeker ziet.
Geef ALLEEN JSON (geen markdown) met de velden die op dit scherm staan:
{
  "spot": "naam van de GEKOZEN spot, zoals getoond (ook als die is afgekapt, bv. 'BERG...')",
  "current": { "verdict": "GO" | "MAYBE" | "NO-GO", "verdictText": "tekst in het oordeel, bv. 'Te Klein'", "swellM": getal, "periodS": getal, "swellDir": "bv. NNW", "wavesM": getal, "windKt": getal, "windKtBreak": getal, "gustKt": getal, "windDir": "bv. SW", "windAngle": "onshore" | "offshore" | "cross" },
  "days": [ { "label": "zoals getoond, bv. VANDAAG, Morgen, ZO, 'za, okt. 17'", "waveMin": getal, "waveMax": getal, "windMin": getal, "windMax": getal, "verdict": "GO" | "MAYBE" | "NO-GO", "locked": true | false } ],
  "tableDate": "kop boven de uurtabel, bv. 'DONDERDAG 15 OKTOBER'",
  "hours": [ { "time": "HH:MM", "verdict": "GO" | "MAYBE" | "NO-GO", "waveM": getal, "swellM": getal, "periodS": getal, "swellDir": "kompasrichting zoals getoond, bv. WSW", "windKt": getal, "gustKt": getal, "windDir": "bv. SSW" } ]
}
Dashboard (versie december 2026):
- Bovenaan een rij spot-tabs ("1 Ouddorp", "2 Hoek van Holland", …). "spot" = de GEKOZEN tab (omrand/oplichtend, vaak met huisje), NIET de andere tabs.
- Het blok "RIPPLE AI" (lopende tekst) overslaan.
- SWELL "0.9m · 11s NNW" = swellM 0.9, periodS 11, swellDir NNW ("ideale hoek" e.d. overslaan).
- WIND "11 kt → 10 kt" + "Offshore": windKt = het EERSTE getal (11), windKtBreak = het getal na de pijl (10), windAngle uit "Offshore"/"Onshore"/"Cross(-shore)". Regel eronder "SW · vlagen 18 → 14": windDir SW, gustKt = het EERSTE vlaaggetal (18).
- GOLVEN "0.9m" = wavesM. WATER en getij niet nodig.
- Het oordeel staat in de cirkel van het kompas (bv. "Te Klein"): verdictText = die tekst. verdict: rood (of "Te Klein", "Te Groot", "No Go", "Geen GO") = "NO-GO"; oranje/geel = "MAYBE"; groen (of "GO") = "GO".
- "VOORSPELLING": per dag golfbereik in m ("0.8-1.0m") en windbereik in kt ("10-13kt"), met een stip. Een dag met een slotje (ook met een gekleurde stip, bv. turquoise) = "locked": true, zonder verdict en zonder getallen. Alleen dagen zonder slotje: stip rood = "NO-GO", oranje/geel = "MAYBE", groen = "GO".
Dashboard (oudere versie):
- "Huidige condities": "0.7m @ 6s" = swellM en periodS; "0.5m Golven" = wavesM; "5.0kt Onshore" = windKt en windAngle; het gekleurde vak (bv. NO-GO) = verdict.
- "Voorspelling": per dag golfbereik en windbereik; stip rood = "NO-GO", oranje/geel = "MAYBE", groen = "GO"; slotje zonder getallen = "locked": true.
Spotpagina met uurtabel:
- Dagkaarten bovenaan ("Vandaag 1.1 - 1.4m", "Morgen", "za, okt. 17"): label + waveMin/waveMax. De gekleurde balk onderaan de kaart = verdict: rood = "NO-GO", oranje/geel = "MAYBE", groen = "GO" (geen balk/grijs: laat weg).
- Uurtabel per kolom (tijd): het gekleurde vak bovenaan ("GEEN GO", "GO", …) = verdict: rood/"GEEN GO" = "NO-GO", oranje/geel = "MAYBE", groen/"GO" = "GO"; GOLF = waveM; SWELL "1.4m 6s" = swellM en periodS; de rij eronder = swellDir;
  WIND (Kt) "19 24" = windKt 19 en gustKt 24 (het kleine rode getal zijn de vlagen); de rij eronder = windDir. Getij en temperatuur niet nodig.
- Neem alleen kolommen die volledig zichtbaar zijn (geen afgekapte tijd of getallen).`;

const generate = generateViaServer;


/** Afbeelding verkleinen naar JPEG (max 1600 px) en als base64 teruggeven. */
async function toJpegBase64(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = url; });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  } finally { URL.revokeObjectURL(url); }
}

/** Eén schermafbeelding (JPEG, base64) laten aflezen. */
async function readJpeg(jpeg: string): Promise<SecretSwellRead> {
  const text = await generate({
    model: 'gemini-3.7-flash',
    contents: [{ inlineData: { data: jpeg, mimeType: 'image/jpeg' } }, { text: PROMPT }],
  });
  return JSON.parse(text.replace(/```json|```/g, '').trim()) as SecretSwellRead;
}

/**
 * Beelden die NzSurf zelf heeft gemaakt tijdens het meekijken met de Secret Swell-app
 * (zie secretSwellAppScan): zelfde aflezing en opslag als schermafbeeldingen.
 */
export async function importSecretSwellFrames(frames: { jpeg: string; at: number }[], onStep?: (s: string) => void) {
  return importItems(frames.map((f, i) => ({ name: `beeld ${i + 1}`, at: f.at, read: () => { onStep?.(`Beeld ${i + 1} van ${frames.length} aflezen…`); return readJpeg(f.jpeg); } })),
    { label: 'Secret Swell (meegekeken)', note: 'tijdens scrollen in de Secret Swell-app door NzSurf vastgelegd en door AI afgelezen', sequential: true });
}

/**
 * Een of meer schermafbeeldingen (dashboard en/of uurtabel, eventueel doorgescrold), van
 * Ouddorp en/of de Maasvlakte door elkaar: elke schermafbeelding gaat naar de spot die
 * erop staat en wordt samengevoegd met wat er vandaag al voor die spot staat.
 */
export async function importSecretSwellScreenshots(files: File[]): Promise<{ points: number; summary: string[] }> {
  return importItems(files.map(f => ({ name: f.name, at: f.lastModified, read: async () => readJpeg(await toJpegBase64(f)) })),
    { label: 'Secret Swell (schermafbeelding)', note: 'uit schermafbeeldingen gelezen door AI (dashboard en/of uurtabel)' });
}

async function importItems(items: { name: string; at: number; read: () => Promise<SecretSwellRead> }[], meta: { label: string; note: string; sequential?: boolean }): Promise<{ points: number; summary: string[] }> {
  // Tijdstip van de verwachting = wanneer het (eerste) beeld gemaakt is, anders nu.
  const first = Math.min(...items.map(f => (f.at && Date.now() - f.at < 36 * 3600e3 ? f.at : Date.now())));
  const shotAt = new Date(first);
  const summary: string[] = [];
  const bySpot = new Map<string, SecretSwellRead[]>();
  const unknown: { file: { name: string }; read: SecretSwellRead }[] = [];
  let lastSpot: string | undefined;
  for (const file of items) {
    let read: SecretSwellRead;
    try { read = await file.read(); } catch (e) { summary.push(`✗ ${file.name}: niet af te lezen (${e instanceof Error ? e.message.slice(0, 60) : e})`); continue; }
    const spotId = secretSwellSpotOf(read);
    if (spotId === null) { summary.push(`✗ ${file.name}: "${read.spot}" is geen Ouddorp of Maasvlakte — overgeslagen`); continue; }
    // Beelden op volgorde (meekijken): doorgescrold zonder spotnaam = de laatst geziene spot.
    const sid = spotId ?? (meta.sequential ? lastSpot : undefined);
    if (sid === undefined) { unknown.push({ file, read }); continue; }
    lastSpot = sid;
    if (!bySpot.has(sid)) bySpot.set(sid, []);
    bySpot.get(sid)!.push(read);
  }
  // Naam niet leesbaar (bv. doorgescrolde uurtabel): bij de spot van de rest van deze upload,
  // als dat er precies één is; anders overslaan (niet gokken).
  for (const u of unknown) {
    if (bySpot.size === 1) bySpot.get([...bySpot.keys()][0])!.push(u.read);
    else summary.push(`✗ ${u.file.name}: spotnaam niet leesbaar${bySpot.size > 1 ? ' en de upload bevat meerdere spots' : ''} — overgeslagen (zorg dat de spotnaam bovenaan in beeld is)`);
  }
  if (!bySpot.size) throw new Error(summary.join(' | ') || 'Geen bruikbare schermafbeelding.');

  const r = await saveSecretSwellReads(bySpot, shotAt, { label: meta.label, note: meta.note }, summary);
  if (!r) throw new Error(summary.join(' | ') || 'Geen bruikbare getallen gevonden op de schermafbeelding(en).');
  return { points: r, summary };
}

/** Gelezen Secret Swell-schermen per spot opslaan als bron "secretswell" (samengevoegd met vandaag). */
export async function saveSecretSwellReads(bySpot: Map<string, SecretSwellRead[]>, shotAt: Date, meta: { label: string; note: string }, summary: string[]): Promise<number> {
  const first = shotAt.getTime();
  const runDate = shotAt.toISOString().slice(0, 10);
  let total = 0;
  for (const [spotId, reads] of bySpot) {
    const sp = SECRETSWELL_SPOTS.find(x => x.spotId === spotId)!;
    const ref = doc(db, 'auditForecasts', `${runDate}_secretswell${sp.suffix}`);
    const existing = (await getDoc(ref)).data();
    // Eerdere upload vandaag: die vooruitkijktijd houden (verwachting telt vanaf de eerste blik).
    const runAt = existing?.runAt && Date.parse(existing.runAt) < first ? new Date(existing.runAt) : shotAt;
    const sets: AuditPoint[][] = [existing?.points || []];
    summary.push(`── ${sp.name} (${reads.length} schermafbeelding${reads.length === 1 ? '' : 'en'})`);
    for (const read of reads) {
      sets.push(secretSwellToPoints(read, runAt));
      const c = read.current;
      if (c) summary.push(`nu: ${c.verdict ?? '?'}${c.verdictText ? ` (${c.verdictText})` : ''} · swell ${c.swellM ?? '?'} m @ ${c.periodS ?? '?'} s ${c.swellDir ?? ''} · golven ${c.wavesM ?? '?'} m · wind ${c.windKt ?? '?'} kt${c.windKtBreak !== undefined ? ` (bij de break ${c.windKtBreak})` : ''} ${c.windDir ?? ''} ${c.windAngle ?? ''}${c.gustKt !== undefined ? ` · vlagen ${c.gustKt}` : ''}`);
      for (const d of (read.days || []).filter(d => !d.locked)) summary.push(`${d.label}: ${d.verdict ?? ''} ${d.waveMin ?? '?'}–${d.waveMax ?? '?'} m${d.windMin !== undefined ? ` · ${d.windMin}–${d.windMax ?? '?'} kt` : ''}`);
      for (const h of read.hours || []) summary.push(`${read.tableDate ?? ''} ${h.time}: golf ${h.waveM ?? '?'} m · swell ${h.swellM ?? '?'} m ${h.periodS ?? '?'} s ${h.swellDir ?? ''} · wind ${h.windKt ?? '?'}/${h.gustKt ?? '?'} kt ${h.windDir ?? ''}`);
    }
    const points = mergeAuditPoints(...sets);
    if (!points.length) { summary.push(`✗ ${sp.name}: geen bruikbare getallen gevonden`); continue; }
    await setDoc(ref, JSON.parse(JSON.stringify({
      runAt: runAt.toISOString(), runDate, spotId,
      source: 'secretswell', label: meta.label, kind: 'site', points,
      note: meta.note,
      reads: [...(existing?.reads || []), ...reads],
    })));
    total += points.length;
  }
  return total;
}
