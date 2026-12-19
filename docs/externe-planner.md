# Externe planner: runs op tijd, en een wacht voor de wacht

GitHub start geplande runs (`schedule:`) naar eigen zeggen "best effort": bij drukte uren te laat
of helemaal niet, en na 60 dagen zonder activiteit in een openbare repo zet GitHub ze uit. Een
**handmatige start via de API** (`workflow_dispatch`) gaat niet door die rij en begint meestal
binnen een minuut. Daarom:

1. **cron-job.org** start de workflows via de GitHub-API (elk uur / 4× per dag).
2. **healthchecks.io** krijgt na elke datawacht-run een levensteken; blijft dat uit, dan meldt
   healthchecks.io dat zelf. Zo merk je het ook als de datawacht niet meer draait.

De `schedule:`-regels in de workflows blijven staan als reserve. Een dubbele run is onschuldig
(de audit slaat bronnen die er al zijn over; de datawacht onthoudt wat hij al meldde).

---

## Stap 1 — GitHub-token (alleen deze repo, alleen workflows starten)

GitHub → profielfoto → **Settings** → **Developer settings** → **Personal access tokens** →
**Fine-grained tokens** → **Generate new token**

| Veld | Waarde |
|---|---|
| Token name | `cron-job.org NzSurf` |
| Expiration | 1 jaar (zet een herinnering in je agenda) |
| Repository access | **Only select repositories** → `BASBRWS/Nzsurf` |
| Permissions → Repository → **Actions** | **Read and write** |

Verder niets. Kopieer het token (begint met `github_pat_`); je ziet het maar één keer.

## Stap 2 — cron-job.org (gratis account)

Account → **Settings**: tijdzone **Europe/Amsterdam**. Maak dan drie cronjobs (**Create cronjob**).
Bij elk: tab **Advanced**:

- Request method: **POST**
- Headers:
  - `Authorization` = `Bearer github_pat_…` (je token)
  - `Accept` = `application/vnd.github+json`
  - `X-GitHub-Api-Version` = `2022-11-28`
  - `Content-Type` = `application/json`
- Notifications: zet **"execution fails"** aan (mail bij een fout).

GitHub antwoordt bij succes met **204 No Content**.

| Titel | URL | Schema | Request body |
|---|---|---|---|
| NzSurf snelle audit | `https://api.github.com/repos/BASBRWS/nzsurf/actions/workflows/forecast-audit.yml/dispatches` | elk uur, minuut **17** | `{"ref":"main","inputs":{"quick":"true"}}` |
| NzSurf volle audit | `https://api.github.com/repos/BASBRWS/nzsurf/actions/workflows/forecast-audit.yml/dispatches` | dagelijks om **06:30, 12:30, 18:30, 23:45** | `{"ref":"main"}` |
| NzSurf datawacht | `https://api.github.com/repos/BASBRWS/nzsurf/actions/workflows/data-watch.yml/dispatches` | elk uur, minuut **41** | `{"ref":"main"}` |

Test elke job met **Test run**: verwacht status 204, en in GitHub → Actions verschijnt binnen
een minuut een run met "workflow_dispatch".

## Stap 3 — healthchecks.io (gratis account)

1. **Add Check** → naam `NzSurf datawacht`, schema **Simple**: Period **1 hour**, Grace **1 hour**.
2. Kopieer de **ping-URL** (`https://hc-ping.com/…`).
3. GitHub → repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**:
   naam `HEALTHCHECK_URL`, waarde de ping-URL.
4. healthchecks.io → **Integrations** → **ntfy**: server `https://ntfy.sh`, topic
   `nzsurf-wacht-kfaroziq7ndt` (hetzelfde als de datawacht). Dan komt ook déze melding als push.

Werking: elke geslaagde datawacht-run stuurt een levensteken (ook als hij dataproblemen vond;
die meldt hij zelf via ntfy). Een run die crasht stuurt `/fail`. Komt er 2 uur niets, dan stuurt
healthchecks.io een melding.

## Stap 4 — ntfy (als nog niet gedaan)

- ntfy-app (Play Store) → abonneren op `nzsurf-wacht-kfaroziq7ndt`.
- GitHub-secret `NTFY_TOPIC` = `nzsurf-wacht-kfaroziq7ndt`.

## Onderhoud

- Token verloopt na een jaar: nieuw token maken en in de drie cronjobs vervangen. Tot dan
  merk je het aan foutmails van cron-job.org én aan healthchecks.io.
- Workflow hernoemd? Pas de URL in cron-job.org aan.
