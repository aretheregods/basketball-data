# Basketball-Data Core

This project implements a modular, high-performance ETL pipeline to scrape, clean, process, load, and sync basketball player and team-level statistics across various international leagues and continents.

---

## Supported Leagues & Competitions

The scraper list below describes ETL runner coverage, not product inclusion or analysis acceptance. The application currently targets NBA, WNBA, EuroLeague, EuroCup, BNXT, Korisliiga, B.League, CBA, and NBL. A league appearing below may still be outside the application scope or blocked for particular metrics. Likewise, “includes PBP” means a provider adapter exists; actual detailed-feed coverage varies by league, season, and game, and period-score summaries are not event-level PBP. See [`docs/project-status.md`](docs/project-status.md) before treating any source as analysis-ready.

The ETL pipeline supports box scores, play-by-play (PBP) events, and advanced statistical computations across **11 global league categories**:

1. **NBA (`nba`)**: North American Men's Professional Basketball (includes Play-by-Play and 5-on-5 stint tracking).
2. **WNBA (`wnba`)**: Women's National Basketball Association (includes Play-by-Play and 5-on-5 stint tracking).
3. **Europe (`europe`)**: European continental and domestic competitions (EuroLeague `E`, EuroCup `U`, Basketball Champions League `B`, Spanish Liga ACB `A`, French LNB `L`, Italian LBA `I`, Greek GBL `G`, German BBL `D`, Lithuanian LKL `K`, Adriatic ABA `V`, Turkish BSL `S`, Israeli Winner League `Y`) (includes Play-by-Play and 5-on-5 stint tracking).
4. **Mexico (`mexico`)**: Liga Nacional de Baloncesto Profesional (LNBP).
5. **Canada (`canada`)**: Canadian Elite Basketball League (CEBL).
6. **Puerto Rico (`puertorico`)**: Baloncesto Superior Nacional (BSN).
7. **South America (`southamerica`)**: South American competitions (Basketball Champions League Americas `bcla`, Liga Sudamericana `lsb`, NBB Brazil `nbb`, LNB Argentina `lnb`, LUB Uruguay `lub`).
8. **Australia NBL (`nbl`)**: Australian National Basketball League (includes Play-by-Play and 5-on-5 stint tracking).
9. **Asia (`asia`)**: Asian continental and domestic competitions (East Asia Super League `easl`, WASL `wasl`, BCL Asia `bcl_asia`, FIBA Asia CC `fiba_asia_cc`, KBL South Korea `kbl`, PBA Philippines `pba`, TPBL Taiwan `tpbl`).
10. **Japan B.League (`bleague`)**: Japan's B.LEAGUE PREMIER (B1) top tier, harvested from the official `bleague.jp` schedule feed and S3 game payloads (2021 onwards) (includes Play-by-Play and 5-on-5 stint tracking).
11. **China CBA (`cba`)**: Chinese Basketball Association regular season and playoffs (2015-16 onwards), harvested from the official `data-server.cbaleague.com` schedule feeds and `data-count` box score payloads with Chinese-native team/player identity.

---

## Quick Terminal Usage Guide

All ETL operations are coordinated through the central CLI runner `run.js`.

### Source Capture Integrity

Raw source captures are intentionally excluded from Git. Before using a capture bundle for a reproducible ETL run, generate its deterministic SHA-256 manifest outside the capture directory and verify the bundle after acquisition:

```bash
node scripts/source_capture_manifest.mjs create --root data/raw --output /secure/capture-bundle/manifest.json
node scripts/source_capture_manifest.mjs verify --root data/raw --manifest /secure/capture-bundle/manifest.json
```

The verifier checks the exact file set, byte sizes, and SHA-256 values; symlinks and unsupported filesystem entries are rejected. Keep the manifest and raw bundle in immutable, access-controlled artifact storage, and record the bundle ID and manifest digest with the ETL acceptance run. Do not place the manifest inside the directory it inventories.

### Running the Full Pipeline

Execute all pipeline stages (`extract` -> `transform` -> `load` -> `sync`) for target leagues and season years:

```bash
# Default execution (WNBA for current year)
node run.js

# Specific league and season years
node run.js --league=nba --years=2024,2025

# Multiple leagues and sub-competitions
node run.js --league=asia --competitions=easl,kbl --years=2024
node run.js --league=bleague --years=2024
node run.js --league=cba --years=2024
node run.js --league=southamerica --competitions=all --years=2024
```

### Supported CLI Flags

| Flag | Format | Default | Description |
|---|---|---|---|---
| `--league` | `--league=nba,europe` | `wnba` | Comma-separated target leagues (`nba`, `wnba`, `europe`, `mexico`, `canada`, `puertorico`, `southamerica`, `nbl`, `asia`, `bleague`, `cba`). |
| `--competitions` | `--competitions=easl,kbl` | `euroleague` (Europe), `bcla` (South America), `bcl_asia` (Asia) | Comma-separated list or `all` for sub-competitions within Europe, South America, or Asia. (`bleague` and `cba` are standalone leagues; use `--league=bleague` / `--league=cba`.) |
| `--years` | `--years=2024,2025` | Current Year | Comma-separated list of target season years. |
| `--step` | `--step=extract,transform` | `extract,transform,load,sync` | Comma-separated pipeline stages (`extract`, `transform`, `load`, `sync`, `audit`). Stage 4 is artifact-only unless a target mode is explicit. |
| `--refresh` | `--refresh=true` | `false` | Refetches cached Stage 1 source records instead of skipping valid cache files; use for corrected mapper/source audits. |
| `--database` | `--database=my_d1_db` | Registry target | Optional D1 name override for Stage 4. Prefer the registered league target. |
| `--local` | `--local=true` | `false` | Explicitly applies the generated SQL to the registered Worker config's local D1. Leaves ETL rows eligible for a later remote sync. |
| `--remote` | `--remote=true` | `false` | Explicitly invokes Wrangler against the configured remote D1. Remote execution is never the default. |
| `--config` | `--config=cloudflare/services/nba/wrangler.jsonc` | Registry Worker config | Optional Wrangler config override, relative to monorepo root. |
| `--dryRun` / `--dry-run` | `--dry-run=true` | `true` | Backward-compatible artifact-only mode. Without `--local=true` or `--remote=true`, Stage 4 writes retained SQL and manifest files and does not apply them. |
| `--boxscore-type` / `--type` | `--type=pbp` | `traditional` | Boxscore type (`traditional`, `advanced`, `pbp`). |
| `--game` / `--games` | `--game=0022400123` | None | Filters extraction and processing to specific game IDs or slug substrings. |

---

## Database & Migrations

To avoid native C++ compilation issues and GLIBC version mismatches, the project uses a custom, zero-dependency migrations engine powered by Node.js's built-in `node:sqlite` (`DatabaseSync`) module.

SQLite staging files are stored per service/league in `data/SQL/` (for example `NBA.sqlite`, `WNBA.sqlite`, `EUROLEAGUE.sqlite`, `EUROCUP.sqlite`, `MEXICO.sqlite`, `CANADA.sqlite`, `PUERTORICO.sqlite`, `SOUTHAMERICA.sqlite`, `NBL.sqlite`, `ASIA.sqlite`, `BLEAGUE.sqlite`, and `CBA.sqlite`). Europe shares an ETL runner and raw-data area, but each registered competition has its own SQLite database. `EUROPE.sqlite` is a legacy aggregate artifact only; do not use it for current ETL or API delivery.

### Running Migrations Manually via CLI

To run or check migrations manually across any local database, set the `LEAGUE` environment variable:

```bash
# Migrate WNBA (default)
node src/db/migrate.mjs

# Migrate NBA
LEAGUE=nba node src/db/migrate.mjs

# Migrate Europe
LEAGUE=europe node src/db/migrate.mjs

# Migrate Australia NBL
LEAGUE=nbl node src/db/migrate.mjs

# Migrate Asia
LEAGUE=asia node src/db/migrate.mjs
```

### Programmatic Migrations in the ETL

When running the loader stage of the ETL:

```bash
node run.js --step=load
```

The loader automatically executes any pending migrations dynamically on database initialization, ensuring the target database schema is fully up-to-date.

---

## Play-by-Play Data Ingestion (NBA, WNBA, NBL, Europe, & B.League)

The pipeline supports play-by-play (PBP) event feeds, shot locations, and 5-on-5 stint interval tracking for NBA, WNBA, Australia NBL, Europe, and Japan's B.League via the `--type=pbp` flag:

```bash
# WNBA Play-by-Play
node run.js --league=wnba --years=2024 --type=pbp --step=extract,transform,load

# NBA Play-by-Play
node run.js --league=nba --years=2024,2025 --type=pbp --step=extract,transform,load

# Australia NBL Play-by-Play
node run.js --league=nbl --years=2024 --type=pbp --step=extract,transform,load

# Europe Play-by-Play (EuroLeague, ACB, LNB, etc.)
node run.js --league=europe --competitions=euroleague,acb --years=2024 --type=pbp --step=extract,transform,load

# Japan B.League Play-by-Play
node run.js --league=bleague --years=2026 --type=pbp --step=extract,transform,load
```

NBA PBP extraction tries the NBA play-by-play webpage, live CDN, and Stats API in order. Each source has a 15-second timeout covering the request and response body. Failed, invalid, or empty sources are logged before trying the next source. If all sources fail, extraction continues with the next game; failed games remain uncached so a later run can retry them. Stats API PBP is saved based on its plays rather than box-score player statistics.

B.League PBP is decoded from the same official S3 `v2_genius_contexts` payload used for box scores, so a box-score run fully seeds the raw payload side-cache and a later `--type=pbp` run reuses it without extra network requests.

Leagues without a PBP implementation (e.g. `cba`, `asia`, `mexico`) fail immediately with a `--type=pbp is not supported` error before any schedule request is made, instead of fetching a full season and writing nothing.

---

## ETL Local Health Audit & Web Dashboard

You can run automated database sanity checks (detecting score mismatches, low minutes anomalies, missing boxscores, and pending sync counts) via the CLI or web dashboard UI:

```bash
# Run CLI health report & launch web dashboard server on http://localhost:3000
node run.js --step=audit
```
