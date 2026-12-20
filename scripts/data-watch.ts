/**
 * Datawacht: komt de data die elke dag binnen moet komen nog binnen? Zo niet: pushbericht.
 *
 * Controleert (Firestore, met de service-account):
 *  - metingen van Rijkswaterstaat (uurlijks): laatste meetuur niet ouder dan 4 uur
 *  - verwachtingen van vandaag per auditspot, voor de bronnen die de workflow zelf ophaalt
 *    (pas na 11:00 NL-tijd: GitHub start de ochtendrun soms uren te laat)
 *  - Surfline (haalt de app op): niet ouder dan 3 dagen
 *  - v2-kalibratie: niet ouder dan 30 uur (anders valt v2 live terug op v1)
 *  - webcammeting Maasvlakte: niet ouder dan 2 dagen
 *
 * Push via ntfy (gratis app, geen account): zet de geheime topicnaam als GitHub-secret
 * NTFY_TOPIC en abonneer je in de ntfy-app op dat topic. Een nieuw probleem geeft meteen een
 * bericht, een probleem dat blijft één herinnering per dag, en een opgelost probleem een
 * "weer in orde". De toestand staat in Firestore (monitor/dataWatch).
 */
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || 'ai-studio-remixremixnoordz-046b6585-a0c1-4903-b816-9b6f82aa9b10';
const TOPIC = process.env.NTFY_TOPIC || '';
const DRY = process.env.WATCH_DRY_RUN === '1';
// Wacht voor de wacht: na elke run een levensteken naar healthchecks.io (secret HEALTHCHECK_URL).
// Blijft dat uit (run gestart noch geslaagd), dan stuurt healthchecks.io zelf een melding.
const HC_URL = process.env.HEALTHCHECK_URL || '';
async function heartbeat(ok: boolean, msg: string) {
  if (DRY || !HC_URL) return;
  try { await fetch(`${HC_URL.replace(/\/$/, '')}${ok ? '' : '/fail'}`, { method: 'POST', body: msg.slice(0, 10_000), signal: AbortSignal.timeout(10_000) }); }
  catch (e) { console.log(`healthchecks.io niet bereikt: ${String(e).slice(0, 120)}`); }
}
const H = 3600e3;

const SPOTS = [
  { id: 'ouddorp-p-noordweg', name: 'Ouddorp', suffix: '' },
  { id: 'maasvlakte', name: 'Maasvlakte', suffix: '_maasvlakte' },
];
// Bronnen die de audit-workflow zelf elke dag vastlegt.
const DAILY = [
  ['nzsurf', 'NzSurf v1'], ['nzsurf-v2-live', 'NzSurf v2 live'], ['dwd', 'DWD'], ['meteofrance', 'Météo-France'],
  ['gfs', 'GFS'], ['knmi', 'KNMI'], ['ecmwf', 'ECMWF'], ['windfinder', 'Windfinder'], ['wompy', 'Wompy'], ['surfnerd', 'surfnerd'],
] as const;

const nlNow = () => {
  const p = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).reduce<Record<string, string>>((a, x) => ({ ...a, [x.type]: x.value }), {});
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
};
const ago = (ms: number) => { const h = Math.round(ms / H); return h < 48 ? `${h} uur` : `${Math.round(h / 24)} dagen`; };

async function push(title: string, body: string, priority: 'default' | 'high', tags: string) {
  console.log(`PUSH [${priority}] ${title}\n${body}`);
  if (DRY || !TOPIC) return;
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(TOPIC)}`, {
    method: 'POST', body,
    headers: { Title: title, Priority: priority, Tags: tags, Click: 'https://github.com/BASBRWS/Nzsurf/actions' },
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function main() {
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!sa) throw new Error('Ontbrekende env-var: FIREBASE_SERVICE_ACCOUNT');
  if (!TOPIC && !DRY) console.log('::warning title=Datawacht::NTFY_TOPIC ontbreekt: problemen worden alleen gelogd, er gaat geen pushbericht uit.');
  if (process.env.WATCH_TEST_PUSH === '1') {
    if (!TOPIC) throw new Error('NTFY_TOPIC ontbreekt: geen testbericht mogelijk');
    await push('NzSurf: testbericht', 'Als je dit ziet, komen meldingen van de datawacht aan.', 'default', 'white_check_mark');
    console.log('Testbericht verstuurd.');
    return;
  }
  const db = getFirestore(initializeApp({ credential: cert(JSON.parse(sa)) }), DATABASE_ID);
  const now = Date.now(), { day: today, hour } = nlNow();
  const problems = new Map<string, string>();

  // 1. Metingen
  const dates = [0, 1, 2].map(d => new Date(now - d * 86400e3).toISOString().slice(0, 10));
  const obsDocs = (await Promise.all(dates.map(d => db.collection('auditObservations').doc(d).get()))).map(d => d.data()).filter(Boolean) as { points?: { t: string; hs?: number }[] }[];
  const lastObs = Math.max(0, ...obsDocs.flatMap(d => d.points || []).filter(p => typeof p.hs === 'number').map(p => Date.parse(p.t)));
  // Meetuur 10:00 = gemiddelde 10:00–11:00, dus +1 uur.
  if (!lastObs || now - (lastObs + H) > 4 * H) problems.set('obs', `Metingen RWS: laatste golfmeting ${lastObs ? `${ago(now - lastObs - H)} oud` : 'niet gevonden'}`);

  // 2. Verwachtingen van vandaag
  if (hour >= 11) {
    for (const sp of SPOTS) {
      const docs = await Promise.all(DAILY.map(([s]) => db.collection('auditForecasts').doc(`${today}_${s}${sp.suffix}`).get()));
      const missing = DAILY.filter((_, i) => !docs[i].exists || !(docs[i].data()?.points?.length)).map(([, l]) => l);
      if (missing.length) problems.set(`fc_${sp.id}`, `${sp.name}: geen verwachting van vandaag van ${missing.join(', ')}`);
    }
  }

  // 3. Surfline (via de app): laatste ophaaldag
  // Losse documenten per dag (zelfde naam als de app: <dag>_surfline<suffix>); geen samengestelde index nodig.
  const lastDays = Array.from({ length: 8 }, (_, i) => new Date(now - i * 86400e3).toISOString().slice(0, 10));
  for (const sp of SPOTS) {
    const got = await Promise.all(lastDays.map(d => db.collection('auditForecasts').doc(`${d}_surfline${sp.suffix}`).get()));
    const last = lastDays.find((_, i) => got[i].exists && got[i].data()?.points?.length);
    if (!last || now - Date.parse(`${last}T12:00:00Z`) > 3.5 * 86400e3) problems.set(`surfline_${sp.id}`, `${sp.name}: Surfline al ${last ? ago(now - Date.parse(`${last}T12:00:00Z`)) : 'ruim een week'} niet opgehaald (gebeurt via de app)`);
  }

  // 4. Kalibratie v2
  for (const d of (await db.collection('v2Calibration').get()).docs) {
    const asOf = Date.parse(d.data().asOf || '');
    if (!asOf || now - asOf > 30 * H) problems.set(`cal_${d.id}`, `v2-kalibratie ${d.id}: ${asOf ? `${ago(now - asOf)} oud` : 'ontbreekt'} (v2 live valt terug op v1)`);
  }

  // 5. Webcam
  const cams = await db.collection('auditRaw').where('kind', '==', 'webcam').get();
  const lastCam = Math.max(0, ...cams.docs.map(d => Date.parse(d.data().runAt || '')).filter(Number.isFinite));
  if (!lastCam || now - lastCam > 48 * H) problems.set('webcam', `Webcam Maasvlakte: laatste meting ${lastCam ? `${ago(now - lastCam)} oud` : 'niet gevonden'}`);

  // ── Vergelijken met de vorige keer en berichten sturen ──
  const ref = db.collection('monitor').doc('dataWatch');
  const prev = ((await ref.get()).data() || {}) as { active?: Record<string, { since: string; msg: string; reminded?: string }> };
  const active = prev.active || {};
  const next: typeof active = {};
  const fresh: string[] = [], ongoing: string[] = [], solved: string[] = [];
  for (const [k, msg] of problems) {
    const was = active[k];
    if (!was) { fresh.push(msg); next[k] = { since: new Date(now).toISOString(), msg }; continue; }
    const remindDue = (was.reminded || was.since).slice(0, 10) !== today && hour >= 8;
    next[k] = { since: was.since, msg, reminded: remindDue ? today : was.reminded };
    if (remindDue) ongoing.push(`${msg} (sinds ${new Date(was.since).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })})`);
  }
  for (const [k, was] of Object.entries(active)) if (!problems.has(k)) solved.push(was.msg);

  const iso = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '–');
  console.log(`Stand: laatste golfmeting ${iso(lastObs)} UTC · laatste webcam ${iso(lastCam)} UTC · ${cams.size} webcamdocumenten`);
  console.log(problems.size ? `Problemen (${problems.size}):\n- ${[...problems.values()].join('\n- ')}` : 'Alles komt binnen.');
  if (fresh.length) await push(`NzSurf: ${fresh.length === 1 ? 'data komt niet binnen' : `${fresh.length} datastromen haperen`}`, fresh.join('\n'), 'high', 'warning');
  if (ongoing.length) await push('NzSurf: nog steeds geen data', ongoing.join('\n'), 'default', 'hourglass');
  if (solved.length) await push('NzSurf: weer in orde', solved.map(m => `✓ ${m.split(':')[0]}`).join('\n'), 'default', 'white_check_mark');
  if (!DRY) await ref.set({ active: next, checkedAt: new Date(now).toISOString() });
  // Datawacht zelf geslaagd: levensteken (ook als er dataproblemen zijn; die meldt ntfy).
  await heartbeat(true, problems.size ? [...problems.values()].join('\n') : 'Alles komt binnen.');
}

main().catch(async e => { console.error(e); await heartbeat(false, String(e?.stack || e)); process.exit(1); });
