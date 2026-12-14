# Basketball ETL Pipeline Documentation

Welcome to the documentation for the **LikelyHigh Basketball ETL Pipeline**. This pipeline is designed to scrape, clean, process, load, and sync team and player-level statistics from various global basketball leagues.

The pipeline architecture is structured into decoupled, sequential stages coordinated by a root CLI runner (`run.js`). This layout ensures modularity, testability, and isolated failure domains.

---

## Table of Contents

- [Pipeline Architecture Overview](#pipeline-architecture-overview)
- [Supported Leagues & Sub-Competitions](#supported-leagues--sub-competitions)
- [CLI Entry Point & Options](#cli-entry-point--options)
- [Stage 1: Extract (`1-extract.mjs`)](#stage-1-extract-1-extractmjs)
- [Stage 2: Transform (`2-transform.mjs`)](#stage-2-transform-2-transformmjs)
- [Stage 3: Load (`3-load.mjs`)](#stage-3-load-3-loadmjs)
- [Stage 4: Sync (`4-sync.mjs`)](#stage-4-sync-4-syncmjs)
- [Data Models & Schema Definitions](#data-models--schema-definitions)
- [In-Depth Execution Examples](#in-depth-execution-examples)
- [Troubleshooting & FAQs](#troubleshooting--faqs)

---

## Pipeline Architecture Overview

The ETL pipeline operates on a sequential 4-stage flow designed to go from network extraction to public edge synchronization.

```
┌──────────────┐     ┌───────────────┐     ┌─────────────┐     ┌──────────────┐
│  1. EXTRACT  │ ──> │ 2. TRANSFORM  │ ──> │   3. LOAD   │ ──> │   4. SYNC    │
└──────────────┘     └───────────────┘     └─────────────┘     └──────────────┘
  Fetch Raw APIs        Clean & Compute      Batch Insert to     Push Delta to
  Validate Schemas     Advanced Metrics      Local SQLite DB     Cloudflare D1
```

Each stage performs a highly targeted task:
1. **Extract**: Pulls game-level JSON payloads directly from source APIs or HTML pages, validates them against JSON schemas, and stores them unmodified as raw assets on disk.
2. **Transform**: Parses raw payloads, handles character normalizing, cleans whitespace, calculates advanced performance metrics (e.g., TS%, eFG%, Game Score), and caches processed outputs as structured JSON.
3. **Load**: Boots up local isolated SQLite databases (per league) via Node's built-in `node:sqlite` module, executes schemas/migrations, cleans existing historical records for idempotency, and performs transaction-bound batch operations.
4. **Sync**: Detects local unsynced delta rows, compiles target INSERT OR REPLACE SQL command files, spawns Wrangler CLI to update production databases in Cloudflare D1, and marks rows as synchronized.

---

## Supported Leagues & Sub-Competitions

The pipeline supports 11 major league categories and numerous domestic and international sub-competitions:

| League Code (`--league`) | Description & Included Competitions | Database File |
|---|---|---|
| `nba` | North American NBA Men's Professional Basketball (Traditional, Advanced, Play-by-Play). | `data/SQL/NBA.sqlite` |
| `wnba` | Women's National Basketball Association (Traditional, Advanced, Play-by-Play). | `data/SQL/WNBA.sqlite` |
| `europe` | Shared European extraction/transform runner and raw archive for EuroLeague (`E`), EuroCup (`U`), Basketball Champions League (`B`), Spanish Liga ACB (`A`), French LNB (`L`), Italian LBA (`I`), Greek GBL (`G`), German BBL (`D`), Lithuanian LKL (`K`), Adriatic ABA (`V`), Turkish BSL (`S`), Israeli Winner League (`Y`), and other registered competitions. | One `data/SQL/<COMPETITION>.sqlite` per registered league, resolved by `europe_league_registry.mjs` (for example `EUROLEAGUE.sqlite`, `EUROCUP.sqlite`). `EUROPE.sqlite` is a legacy aggregate artifact only; do not use it for current loads or API imports. |
| `mexico` | Liga Nacional de Baloncesto Profesional (LNBP). | `data/SQL/MEXICO.sqlite` |
| `canada` | Canadian Elite Basketball League (CEBL). | `data/SQL/CANADA.sqlite` |
| `puertorico` | Baloncesto Superior Nacional (BSN). | `data/SQL/PUERTORICO.sqlite` |
| `southamerica` | South American Basketball: BCLA (`bcla`), LSB (`lsb`), NBB Brazil (`nbb`), LNB Argentina (`lnb`), LUB Uruguay (`lub`). | `data/SQL/SOUTHAMERICA.sqlite` |
| `nbl` | Australian National Basketball League (Traditional, Play-by-Play). | `data/SQL/NBL.sqlite` |
| `asia` | Asian Basketball: East Asia Super League (`easl`), WASL (`wasl`), BCL Asia (`bcl_asia`), FIBA Asia CC (`fiba_asia_cc`), KBL South Korea (`kbl`), PBA Philippines (`pba`), TPBL Taiwan (`tpbl`). | `data/SQL/ASIA.sqlite` |
| `bleague` | Japan B.League B1 (B.LEAGUE PREMIER top tier), harvested from the official `bleague.jp` schedule feed with official S3 game payloads and same-source HTML embed fallback (2021 onwards). | `data/SQL/BLEAGUE.sqlite` |
| `cba` | China CBA regular season (`matchTypeId` 1) and playoffs (`matchTypeId` 2), harvested from the official `data-server.cbaleague.com` schedule feeds (`/schedules/month` + `/schedules/day`) with POST `data-count` box score payloads and `baseInfo` metadata fallback (2015-16 onwards). | `data/SQL/CBA.sqlite` |

---

## CLI Entry Point & Options

The global ETL execution is triggered via the root command-line script:

```bash
node run.js [options]
```

### Supported Flags & Options

| Flag | Format | Default | Description |
|---|---|---|---|
| `--league` | `--league=wnba` or `--league=asia,southamerica` | `wnba` | Comma-separated list of target leagues to process (`nba`, `wnba`, `europe`, `mexico`, `canada`, `puertorico`, `southamerica`, `nbl`, `asia`, `bleague`, `cba`). |
| `--competitions` | `--competitions=easl,kbl` | Default competition for targeted league (`euroleague`, `bcla`, `bcl_asia`) | Comma-separated list or `all` for sub-competitions within Europe, South America, or Asia. (`bleague` and `cba` are standalone leagues; use `--league=bleague` / `--league=cba`.) |
| `--years` | `--years=2023` or `--years=2024,2025` | Current Year | Comma-separated list of target season years to process. |
| `--step` | `--step=extract,transform` | `extract,transform,load,sync` | Comma-separated list of pipeline stages to run (`extract`, `transform`, `load`, `sync`, `audit`). |
| `--database` | `--database=my_d1_db` | Per-league target from `config/d1_targets.json` | Optional D1 override. Explicit local/remote apply rejects unregistered fallback targets unless an override is provided. |
| `--local` | `--local=true` | `false` | Explicitly apply the generated artifact to the selected Worker's local D1. The config is selected from the monorepo registry; local import does not mark source rows synced. |
| `--remote` | `--remote=true` | `false` | Explicitly apply to remote D1. Never the default; reserve for a separately approved deployment task. |
| `--config` | `--config=cloudflare/services/nba/wrangler.jsonc` | Registry entry | Optional Wrangler config override, relative to the monorepo root. |
| `--dryRun` / `--dry-run` | `--dryRun=true` or `--dry-run=true` | `true` | Artifact-only mode. Stage 4 always writes retained SQL plus a SHA-256 manifest; without `--local=true` or `--remote=true`, it performs no D1 operation. |
| `--boxscore-type` / `--type` | `--boxscore-type=advanced` or `--type=pbp` | `traditional` | Scraper configuration type (`traditional`, `advanced`, `pbp`). |
| `--game` / `--games` | `--game=0022400123` | None | Filter pipeline execution to matching game ID or slug substring. |
| `--published` | `--published=data/context/published.json` | None | Names what the published databases already hold, so a runner with no local state does not re-download it. `scripts/published_context.mjs` writes the file from each league's season schedule; every game the API serves as `final` or `forfeit` is skipped before its page is opened. A league whose read failed contributes no skips, so an unread league costs a download, never a dropped game. |
| `--since` | `--since=2026-12-13` | None (every game in the season) | Game window. Only games dated on or after this date are downloaded, transformed and rewritten; a game whose schedule date cannot be read stays eligible, so a league without a readable schedule still runs the whole season. The extract pass writes the fetched ids to `data/raw/<league>/<season>/_window.json`, and a later `--step=transform` reads the same window. Use it for a refresh; leave it off for a backfill. `scripts/refresh_all_leagues.mjs` sets it per league from the league's newest settled date in the `--published` catalog when no `--since` is given, so a refresh starts where the database stops instead of at today's date. |

A windowed pass can find no new stat row: every game it looked at was already settled and
published, or had not started. The load then writes the catalog rows it does have and says
`No new stat rows in this window`, instead of failing. A pass without a window that finds no
row is an empty season and still fails.

---

## Stage 1: Extract (`1-extract.mjs`)

**Extract Stage** manages HTTP requests and persists the unmodified raw source data to local disk files.

### Key Operations
1. Queries the target scraper client for season game slugs (e.g., `nyl-vs-con-0012300001` or `ryukyu-vs-seoul-EASL2024_10001`).
2. Extracts unique game IDs or codes from game slugs.
3. Downloads the game's full boxscore or play-by-play payload from the API or webpage with retry-safe HTTP clients.
4. Asserts that the received response matches the JSON Schema (e.g. `schemas/wnba/boxscore.json`, `schemas/asia/boxscore.json`, or `schemas/cba/boxscore.json`).
5. Saves the validated raw JSON directly to disk under `data/raw/<league>/<year>/` (or `data/raw/<league>/pbp/<year>/` for play-by-play).

### Directory Structure & Paths
- **Raw boxscore output directory**: `data/raw/<league>/<year>/`
- **Raw play-by-play output directory**: `data/raw/<league>/pbp/<year>/`
- **Filename pattern**: `<gameId>.json` (e.g., `data/raw/wnba/2023/0042300211.json`)

---

## Stage 2: Transform (`2-transform.mjs`)

**Transform Stage** reads raw local JSON files, maps columns, processes player and team names, and computes advanced basketball statistical equations.

### Normalization Logic
- **`BaseNormalizer.cleanString`**: Strips leading/trailing whitespace and compresses multi-space blocks.
- **`BaseNormalizer.normalizeName`**: Normalizes string encoding (decomposes combined characters) and strips all accents and diacritics to provide accent-safe searching/sorting.
  - **Example**: `"Añgêl Špûr̃"` becomes `"Angel Spur"`.
- **Diacritics Preservation**:
  - `player_name` retains the original string (with diacritics intact, after trimming/collapsing spaces).
  - `normalized_name` contains the clean ASCII counterpart with diacritics removed.

### Computed Statistical Formulas
1. **True Shooting Percentage (TS%)**:
   $$\text{TS\%} = \frac{\text{PTS}}{2 \times (\text{FGA} + 0.44 \times \text{FTA})}$$
   *Normalized to 4 decimal places.*
2. **Effective Field Goal Percentage (eFG%)**:
   $$\text{eFG\%} = \frac{\text{FGM} + 0.5 \times \text{FG3M}}{\text{FGA}}$$
   *Normalized to 4 decimal places.*
3. **Game Score (GmSC)**:
   $$\text{GmSC} = \text{PTS} + 0.4 \times \text{FGM} - 0.7 \times \text{FGA} - 0.4 \times (\text{FTA} - \text{FTM}) + 0.7 \times \text{OREB} + 0.3 \times \text{DREB} + \text{STL} + 0.7 \times \text{AST} + 0.7 \times \text{BLK} - 0.4 \times \text{PF} - \text{TOV}$$
   *Normalized to 1 decimal place.*
4. **Team/Bench Points Variance Reconciliation (European & Asian Leagues)**:
   In European and Asian basketball leagues, the sum of individual player points does not always equal the official final team score due to unassigned points (e.g. coach/bench technical free throws, or incomplete source boxscore sheets).
   To maintain mathematical agreement and pass SQL integrity checks, the Transform stage calculates:
   $$\text{Variance} = \text{Team Score} - \sum \text{Individual Player Points}$$
   If $\text{Variance} \neq 0$ and the team score is greater than 0, a virtual `"Team/Bench"` pseudo-player row (using ID `<team_id>_team`) is automatically appended with `pts` set to the variance.

---

## Stage 3: Load (`3-load.mjs`)

**Load Stage** reads transformed structures (either passed directly via memory cache or rehydrated from disk cache files) and saves them to local SQLite database engines.

### Key Operations
1. Initializes a local SQLite instance located at `data/SQL/<LEAGUE>.sqlite` using Node.js native `DatabaseSync` driver.
2. Asserts that SQLite database tables (`player_game_stats`, `team_game_stats`, `game_play_by_play`, `game_stints`) exist or creates them on start via migration scripts.
3. Wraps database write cycles inside an isolated database Transaction (`trx`) block:
   - **Idempotency Clean**: Removes all pre-existing records matching the targeting league and season year to allow clean, hazard-free reruns of the pipeline.
   - **Batch Loading**: Inserts rows in small transaction-safe chunks of **100 rows** to avoid SQLite variables and statement limits.
4. Closes connections gracefully after execution.

---

## Stage 4: Sync (`4-sync.mjs`)

**Stage 4** exports the normalized schedule catalog and unsynchronized stats from local SQLite to a retained SQL artifact plus checksum manifest. Targets are configured in `config/d1_targets.json`, and the owning Worker config is read from the shared monorepo league registry. The safe default performs no D1 operation. `--local=true` applies to the registered local D1; `--remote=true` is a deliberate remote write. An explicit `--database` or `D1_DATABASE_NAME` overrides the D1 name. Explicit apply refuses to use the legacy fallback for unregistered leagues.

For NBA, Stage 2 includes every official scheduled game, including games without a box score yet. Stage 3 loads those canonical game IDs and the team/competition directory locally. Stage 4 publishes competitions and teams first, then idempotently upserts games, followed by player/team statistics. If a game already exists in D1, the catalog update changes identity, schedule, and event metadata while preserving scores and live state owned by the API Worker. Catalog sync is repeatable and reports a deterministic source hash and row counts; unresolved team references are skipped and counted.

Generate and inspect the artifact without executing Wrangler (default behavior):

```bash
node run.js --league=nba --years=2026 --step=sync --dry-run=true
```

Apply to local D1 after its migrations have been applied. Stage 4 leaves the ETL rows eligible for a separate remote import:

```bash
node run.js --league=nba --years=2026 --step=sync --local=true
```

The default full pipeline still runs each configured stage in sequence. Schedule extraction cadence remains league-owned: invoke the ETL independently for each league/season rather than coupling ingestion schedules across services. Never pass a production D1 target for a local verification run.

### Sync Pipeline Workflow

```
┌───────────────────────────┐
│ Local SQLite Staging DB   │  (Schedule catalog + unsynced stats)
└─────────────┬─────────────┘
              │
              ▼
┌───────────────────────────┐
│ Compile ordered SQL batch │  (Competition/team/game catalog, then stats)
└─────────────┬─────────────┘
              │
              ▼
┌───────────────────────────┐
│ Resolve league D1 target  │  (config/d1_targets.json or explicit override)
└─────────────┬─────────────┘
              │
              ▼
┌───────────────────────────┐
│ Stage 4 apply             │  (None by default; explicit local or remote)
└─────────────┬─────────────┘
              │
              ├──────────────────────────────┐
              ▼ (On Success)                 ▼ (On Error)
┌───────────────────────────┐  ┌───────────────────────────┐
│ Mark remote rows synced   │  │ Retain SQL + manifest    │
└───────────────────────────┘  │ for audit & debugging     │
                               └───────────────────────────┘
```

The SQL artifact and manifest remain available after successful applies for audit and replay. Only successful remote apply updates the ETL `synced` fields; local apply is an isolated acceptance target and must not suppress a later remote import.

---

## Data Models & Schema Definitions

### 1. `player_game_stats` Table Schema

| Column Name | Database Type | Primary Key | Description |
|---|---|---|---|
| `game_id` | `VARCHAR` | Yes (Composite) | Unique identifier for the game. |
| `team_id` | `INTEGER` / `VARCHAR` | Yes (Composite) | Unique identifier for the team. |
| `player_id` | `INTEGER` / `VARCHAR` | Yes (Composite) | Unique identifier for the player. |
| `player_name` | `VARCHAR` | No | Original name with preserved diacritics. |
| `normalized_name` | `VARCHAR` | No | ASCII clean version of the name without accents. |
| `team_abbreviation`| `VARCHAR` | No | Short name/code for the team. |
| `team_city` | `VARCHAR` | No | Team's localized city. |
| `start_position` | `VARCHAR` | No | Player starter code (e.g. `F`, `G`, `C`) or blank. |
| `comment` | `VARCHAR` | No | Inactive reasons or notes (e.g. `DND - Coach's Decision`). |
| `min` | `VARCHAR` | No | Game minutes played (formatted as `MM:SS` or `MM`). |
| `fgm` | `INTEGER` | No | Field Goals Made. |
| `fga` | `INTEGER` | No | Field Goals Attempted. |
| `fg_pct` | `FLOAT` | No | Field Goal Percentage. |
| `fg3m` | `INTEGER` | No | Three-Point Field Goals Made. |
| `fg3a` | `INTEGER` | No | Three-Point Field Goals Attempted. |
| `fg3_pct` | `FLOAT` | No | Three-Point Percentage. |
| `ftm` | `INTEGER` | No | Free Throws Made. |
| `fta` | `INTEGER` | No | Free Throws Attempted. |
| `ft_pct` | `FLOAT` | No | Free Throw Percentage. |
| `oreb` | `INTEGER` | No | Offensive Rebounds. |
| `dreb` | `INTEGER` | No | Defensive Rebounds. |
| `reb` | `INTEGER` | No | Total Rebounds. |
| `ast` | `INTEGER` | No | Assists. |
| `stl` | `INTEGER` | No | Steals. |
| `blk` | `INTEGER` | No | Blocks. |
| `tov` | `INTEGER` | No | Turnovers. |
| `pf` | `INTEGER` | No | Personal Fouls. |
| `pts` | `INTEGER` | No | Total Points. |
| `plus_minus` | `FLOAT` | No | Plus/Minus factor. |
| `ts_pct` | `FLOAT` | No | Computed True Shooting Percentage. |
| `efg_pct` | `FLOAT` | No | Computed Effective Field Goal Percentage. |
| `game_score` | `FLOAT` | No | Computed Player Game Score. |
| `season` | `VARCHAR` | No | Target season year. |
| `league` | `VARCHAR` | No | Source league identifier. |
| `synced` | `INTEGER` | No | Local staging state (0 = unsynced, 1 = synced). |

### 2. Play-by-Play & Stint Schemas (`game_play_by_play` and `game_stints`)

#### `game_play_by_play` Table Schema
- `event_id`: Composite synthetic key (`{game_id}_{action_number}_{index}`)
- `game_id`: Game identifier
- `period`: Period / Quarter
- `clock`: Display clock (e.g. `"11:42"` or `"05:30"`)
- `seconds_remaining`: Clock remaining in current period (float seconds)
- `game_seconds_remaining`: Total regulation/game seconds remaining
- `event_type`: EventMsgType code (1=Make, 2=Miss, 3=FT, 4=Reb, 5=TO, 6=Foul, 8=Sub, etc.)
- `sub_type`: ActionType sub-code
- `team_id`: Acting team ID
- `player_id`: Acting player ID
- `secondary_player_id`: Assist/Block/Foul drawer ID
- `description`: Action description string
- `home_score`: Running home score
- `away_score`: Running away score
- `loc_x`: Court X coordinate
- `loc_y`: Court Y coordinate
- `shot_distance`: Shot distance in feet
- `is_scoring_play`: Binary flag (1 if scoring play, 0 otherwise)

#### `game_stints` Table Schema
- `stint_id`: Composite synthetic key (`{game_id}_{period}_{stint_index}`)
- `game_id`: Game identifier
- `period`: Period / Quarter
- `start_clock`: Stint start clock string
- `end_clock`: Stint end clock string
- `duration_seconds`: Stint duration in seconds
- `home_lineup_hash`: JSON array of sorted on-court home player IDs
- `away_lineup_hash`: JSON array of sorted on-court away player IDs
- `home_pts`: Home points scored during stint
- `away_pts`: Away points scored during stint
- `possessions`: Estimated stint possessions (`FGA + 0.44 * FTA - OREB + TOV`)

---

## In-Depth Execution Examples

### 1. Default Pipeline Run (Run All Stages for WNBA - Current Year)
```bash
node run.js
```

### 2. Targeting Specific Asian Competitions
Run the Asian basketball pipeline for EASL and KBL:
```bash
node run.js --league=asia --competitions=easl,kbl --years=2024
```

To run all Asian competitions (`easl`, `wasl`, `bcl_asia`, `fiba_asia_cc`, `kbl`, `pba`, `tpbl`):
```bash
node run.js --league=asia --competitions=all --years=2024
```

Japan's B.League and China's CBA are standalone leagues (not Asia sub-competitions):
```bash
node run.js --league=bleague --years=2024
node run.js --league=cba --years=2024
```

### 3. Play-by-Play Ingestion Examples (NBA, WNBA, NBL, Europe, B.League)
Ingest play-by-play events and calculate 5-on-5 lineups/stints:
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
Leagues without a PBP implementation (e.g. `cba`, `asia`) fast-fail with a clear
`--type=pbp is not supported` error before any request is sent.

### 4. Running Database Loader Independently (Re-loading Cache)
If raw data has already been transformed, re-populate local SQLite databases without making network requests:
```bash
node run.js --league=nbl --years=2024 --step=load
```

### 5. Running Health Audit CLI & Server Dashboard
Execute database integrity checks across all database files under `data/SQL/`:
```bash
node run.js --step=audit
```

---

## Troubleshooting & FAQs

### Q: How can I reset or re-process staging SQLite databases without redownloading raw files?
* Re-run transformation and loading steps for the target league:
  ```bash
  node run.js --league=asia --years=2024 --step=transform,load
  ```
  Stage 3 (`load`) automatically purges existing records for that season/league inside a clean transaction before batch inserting updated records.

### Q: Why did Stage 4 [SYNC] crash with "Wrangler execution failed"?
* Ensure Wrangler CLI is installed, authenticated (`npx wrangler whoami`), and the target `--database` binding matches your Cloudflare account.

### Q: B.League moved out of `asia` — what about legacy `BLEAGUE%` rows in existing databases?
* B.League is now a standalone league (`--league=bleague`), and its rows are written to `data/SQL/BLEAGUE.sqlite` with `league = 'bleague'`. Local `ASIA.sqlite` has already been purged. The production D1 `asia` database may still contain legacy rows; the following cleanup SQL is **documented for later execution** (not run automatically):
  ```sql
  BEGIN;
  DELETE FROM player_game_stats WHERE game_id LIKE 'BLEAGUE%';
  DELETE FROM team_game_stats  WHERE game_id LIKE 'BLEAGUE%';
  COMMIT;
  ```

### Q: CBA moved out of `asia` — what about legacy `CBA%` rows in existing databases?
* CBA is now a standalone league (`--league=cba`), and its rows are written to `data/SQL/CBA.sqlite` with `league = 'cba'` and Chinese-native team/player identity. Local `ASIA.sqlite` has already been purged. The production D1 `asia` database may still contain legacy English-identity rows; the following cleanup SQL is **documented for later execution** (not run automatically):
  ```sql
  BEGIN;
  DELETE FROM player_game_stats WHERE game_id LIKE 'CBA%';
  DELETE FROM team_game_stats  WHERE game_id LIKE 'CBA%';
  COMMIT;
  ```
