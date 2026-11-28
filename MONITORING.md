# NzSurf agenda-monitor (volledig web-only, geen terminal)

Deze monitor draait als **GitHub Actions-taak** (net als je APK-build) en mailt
automatisch een **agenda-uitnodiging (.ics)** naar iedere gebruiker die in zijn
profiel "Agenda-afspraak bij topdagen" aan heeft staan, zodra de surf op zijn
favoriete spot **score ≥ 7,0** haalt. Google Agenda toont dat als afspraakverzoek —
ook als de app/site dicht is. Geen Firebase CLI, geen Blaze nodig.

Je hoeft alleen in **twee websites** wat in te stellen: de Firebase-console en GitHub.

---

## Stap 1 — Firebase-console: service-account-sleutel downloaden

1. Ga naar de [Firebase-console](https://console.firebase.google.com/) → jouw project.
2. ⚙️ (Project settings) → tabblad **Service accounts**.
3. Klik **Generate new private key** → **Generate key**. Er wordt een **JSON-bestand**
   gedownload. Open dat bestand en kopieer de **volledige inhoud** (alles, van `{` tot `}`).

> Deze sleutel geeft de monitor lees/schrijf-toegang tot je database. Bewaar hem veilig;
> plak hem straks alleen als GitHub-secret (komt niet in de code).

---

## Stap 2 — GitHub: secrets toevoegen

Ga naar je repo op GitHub → **Settings** → **Secrets and variables** → **Actions** →
knop **New repository secret**. Voeg deze zes toe:

| Naam | Waarde |
|------|--------|
| `FIREBASE_SERVICE_ACCOUNT` | de volledige JSON-inhoud uit stap 1 |
| `SMTP_HOST` | `smtp.strato.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | `webmaster@noordzeesurf.nl` |
| `SMTP_PASS` | het wachtwoord van die mailbox |
| `MAIL_FROM` | `NzSurf <webmaster@noordzeesurf.nl>` |

(Optioneel, alleen als je database-ID afwijkt: maak onder **Variables** een variabele
`FIRESTORE_DATABASE_ID`. Standaard gebruikt de monitor de app-database uit
`firebase-applet-config.json`.)

---

## Stap 3 — Testen (handmatig, via de website)

1. Repo → tabblad **Actions** → links **"Surf agenda-monitor"**.
2. Knop **Run workflow** → **Run workflow**.
3. Open de run en bekijk het log. Onderaan zie je bijv.:
   `Monitor klaar: 1 gebruikers gescand, 0 invites verstuurd.`
   (`0` verstuurd = er is nu simpelweg geen dag met score ≥ 7,0.)

> Let op: de **automatische 2×/dag-planning werkt pas als dit op de `main`-branch staat.**
> GitHub draait geplande (cron) workflows alleen vanaf de standaardbranch. Merge de
> branch dus naar `main` (via een pull request op github.com) om de dagelijkse runs te
> activeren. De handmatige testknop werkt ook zonder merge.

---

## Hoe het werkt

- **Wanneer:** automatisch om ~07:00 en ~18:00 NL-tijd (cron staat in UTC in
  `.github/workflows/surf-calendar-monitor.yml`), plus handmatig via de Run-knop.
- **Wie:** iedere `users`-record met een e-mailadres én de toggle niet uit (default aan).
- **Welke spot:** de favoriete spot van de gebruiker, anders de eerste standaardspot.
- **Score:** exact dezelfde berekening als de app (`src/utils/dailyForecastUtils.ts`).
- **Ontdubbeling:** max. één uitnodiging per gebruiker/spot/dag
  (Firestore-collectie `calendarAlertsSent`). Wil je opnieuw sturen? Verwijder het
  betreffende document daar.
- **Drempel/horizon:** ≥ 7,0 en dagen tot 5 dagen vooruit
  (`MONITOR_THRESHOLD` / `HORIZON_DAYS` bovenin `scripts/surf-calendar-monitor.ts`).

---

## Aandachtspunten

- **Spam/aflevering:** je verstuurt vanaf je eigen Strato-adres, dat komt meestal netjes
  aan. Landt een testmail in spam, dan helpt een **SPF-record** in de DNS van
  `noordzeesurf.nl` (ik zag er nu geen). Vraag het gerust, dan lever ik de exacte regel.
- **Named database:** de monitor leest `ai-studio-remixremixnoordz-…`. Zie je bij de test
  `0 gebruikers gescand` terwijl je zelf bent ingelogd met de toggle aan, dan staat je
  data in een andere database en pas ik de constante (of de `FIRESTORE_DATABASE_ID`
  variabele) aan.

## Voorspellingsaudit (Ouddorp)

Workflow `.github/workflows/forecast-audit.yml` draait dagelijks om 05:30 UTC
(alleen vanaf `main`) en kan handmatig gestart worden via *Actions → Voorspellingsaudit
→ Run workflow* (vinkje "Alleen testen" = niets opslaan).

- **Verwachtingen** (Firestore `auditForecasts/{datum}_{bron}`), per 3 uur, 7 dagen vooruit:
  NzSurf, ECMWF, DWD, Météo-France, GFS (alleen wind; golfpunt ligt op land),
  KNMI HARMONIE (wind), Open-Meteo best match, Windfinder, Windfinder Superforecast,
  breakfinder.surf, sea-forecast.com, Wompy (dagoordeel; geldt volgens Wompy voor de NL-kust).
  Optioneel Stormglass (secret `STORMGLASS_API_KEY`). De eerste run van de dag legt alles vast;
  latere runs halen alleen bronnen op die die dag nog ontbreken (nieuw of eerder mislukt).
- **Metingen** (Firestore `auditObservations/{datum}`), per uur, Rijkswaterstaat:
  golfhoogte/periode/richting Maasgeul 2 (20 km; terugval Schouwenbank — de posten vlak bij Ouddorp leveren geen actuele golfdata, zie audit-raw-dump "stations"), wind Europlatform, waterstand Lichteiland Goeree.
- **Surfline en surfnerd** weren de GitHub-servers (Cloudflare). Die haalt de
  Android-app van de admin op, via de gewone telefoonverbinding: automatisch 1x per
  dag bij openen, of met de knop in Beta → Voorspellingsaudit. Ruwe opnames staan in
  `auditRaw`; bekijk de opbouw met de workflow *Audit: ruwe opnames bekijken*.
  Vereist de Firestore-regels voor `auditForecasts` (admin mag alleen surfline/surfnerd/
  secretswell schrijven) en `auditRaw` uit `firestore.rules`.
- **Secret Swell** heeft alleen een app: de admin kiest in Beta → Voorspellingsaudit een
  schermafbeelding van het Ouddorp-dashboard; de AI (`/api/gemini/generateContent`, in de
  APK via https://www.noordzeesurf.nl) leest de getallen en slaat ze op als bron `secretswell`.
- **Niet mogelijk**: Windguru (vereist login), surf-forecast.com (geen pagina voor Ouddorp).
- Resultaten: app → Profiel → Beta → Voorspellingsaudit (alleen admin), met filters en export.
- Uitlezers van websites zijn kwetsbaar: breekt er een, dan staat die bron in de
  Beta-pagina bij "Laatste ophaalronde" met ✗.

### Wat er sinds 28-11-2026 extra wordt vastgelegd

- **Golfspectrum per model**: swell, windgolven en tweede swell apart (hoogte, richting,
  periode, piekperiode: `swellHs/swellDir/swellTp/swellTpPeak`, `wwHs/wwDir/…`, `swell2…`,
  `tpPeak`). Apart opgevraagd: levert een model het niet, dan staat er een notitie en blijft
  de totale zee gewoon staan. Nodig om de swellrichting los van de windzee te gebruiken.
- **Rastercel per model** (`grid.wave`, `grid.wind`: lat, lng, hoogte, land-/zeecel). Plus
  bron `ecmwf-sea`: ECMWF-wind uit de zeecel, om de structureel te lage ECMWF-wind
  (0,47× de meting) te verklaren.
- **NzSurf-tussenstappen** per uur: `exp` (berekende blootstelling), `expUsed` (na de
  ondergrens van de spot), `tideLevel`, `tideFactor`, `windQ`, `windType`, naast `why`.
  Regelversies in `algoVersion` (v1 én live v2; nu `…-2026-11b`).
- **Alle RWS-grootheden** van de gebruikte posten (Maasgeul 2, Europlatform, Lichteiland
  Goeree) als ruw uurgemiddelde in `points[].extra`, eenheden in `extraUnits` (max. 60
  extra reeksen per run).
- **Webcam**: gebruikte blootstelling, getij, windtype en regelversie in de snapshot; van de
  AI het model, de aanbieder, de promptversie en het letterlijke antwoord (`aiRaw`).
- **Ruwe export (JSON)** is nu echt ruw: documenten zoals in Firestore (met golfrichting,
  zonder windomrekening); achteraf nagerekende v2 staat erbij met `recomputed: true`.
