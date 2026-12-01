# basketball-data project status and work register

**Checkpoint:** 2026-11-30
**Repository:** standalone `basketball-data` Git repository nested in the application monorepo.
**Status:** the repeatable offline ETL-to-local-D1/API foundation is accepted for the application's nine target leagues. Work is now focused on source/transform fidelity and analysis-grade data. Event-level impact readiness is not accepted uniformly; some league-season capabilities remain blocked.
**Next resume point:** finish the descriptive-rate source/denominator audit, then continue the league-specific PBP and possession queue below.

## 1. Why this repository exists

`basketball-data` is the acquisition and transformation system feeding the sports analysis application. Its job is to obtain provider-native schedules, box scores and event feeds; preserve source evidence; normalize league-specific payloads into canonical game/team/player structures; produce reproducible local SQLite archives; and emit auditable import artifacts for the application API.

The ultimate data goal is not simply “scrape games.” It is to supply verified inputs for explainable player/team traits and, when the source permits, lineup-adjusted impact analysis and predictive game analysis. The important outputs include FIC40 and opponent FIC40 context, Four Factors and other box-score rates, team ratings, player usage/roles, valid lineup exposure, possessions, and eventually RAPM/xRAPM inputs. A successful fetch or a populated database is not by itself evidence that a statistic is correct or suitable for prediction.

The application currently targets nine leagues: NBA, WNBA, EuroLeague, EuroCup, BNXT, Korisliiga, B.League, CBA and NBL. This ETL repository also contains additional league and competition scrapers. Those extra runners are ETL capabilities, not a promise that those leagues are in the product or have passed the product's data-quality gates. The product must not import the obsolete aggregate Europe database; European competitions that are supported by the app have separate database/service boundaries.

## 2. Ownership and data flow

| Layer | Owner | Responsibility |
|---|---|---|
| Provider acquisition | `basketball-data` | League-owned source clients, schedules, source retries, raw response capture and provider IDs. |
| Transformation | `basketball-data` | Schema validation, lifecycle/date/team/player normalization, counts, PBP events and candidate stints. Transformation remains league-specific where provider rules differ. |
| Local source-of-truth staging | `basketball-data` | Per-league/per-competition SQLite files under `data/SQL`; reruns are from retained source captures where possible. Do not assume a similarly named root-level SQLite file is synchronized. |
| Import artifact | ETL Stage 4 | Deterministic, versioned manifest and bounded chunks with checksums, counts, source/transform provenance and explicit local/remote mode. Artifact-only is the default. |
| Serving and analysis | Root Cloudflare services | Validate/apply imports into the matching isolated D1, publish observations/corrections, calculate and serve analysis. Do not import the scraper runtime into Workers. |
| Product clients | Web first; mobile later | Consume versioned API contracts. They do not scrape providers, open SQLite/D1 or implement statistical formulas. |

Required evidence follows each row from provider URL/ID, retrieval time in UTC and immutable bytes/hash through transform version, canonical identities, SQLite result, manifest/import ID, D1/API output, and any analysis `asOf`. Preserve corrections as new observations or explicit dispositions; do not silently overwrite history. Keep absent, zero, not applicable, summary-only, failed fetch, and incomplete data distinguishable.

Raw captures are generally ignored by Git. For any accepted sample, retain the source bytes and a deterministic SHA-256 manifest in the appropriate immutable/access-controlled archive. Never create a manifest inside the directory it inventories. Raw PBP remains in the ETL archive by default; Stage 4 exports only the compact validated data the API needs.

## 3. Pipeline and acceptance status

### Pipeline stages

| Stage | Current standing | What it proves and does not prove |
|---|---|---|
| Stage 1 — extract | Implemented per league | Retrieves/caches provider material where supported. A missing cache may mean no source, failed retrieval, or unattempted retrieval; it is not a zero-stat game. |
| Stage 2 — transform | Implemented per league with scratch/audit tooling | Produces normalized schedule, box, PBP and candidate stint rows. Passing unit or scratch tests does not approve all archive rows. Summary feeds must remain summary-only. |
| Stage 3 — local SQLite load | Accepted for supported offline league flows | Materializes each league into its own schema/database. The game/score/stat reconciliation audit still governs whether rows are suitable for analysis. |
| Stage 4 — import artifact and local D1/API | Offline acceptance passed for all nine app leagues | Deterministic manifests, bounded chunks, idempotent replay, rejection reporting and local API checks have been exercised. Remote D1 write, production import/recovery and live cadence are not implied. |
| Analysis-input readiness | Active | The ETL is being checked against the formulas and exposure data the product actually needs. This is the present priority. |
| Live source acceptance | Fixture-dependent | NBA has real-game acceptance. Non-NBA live refresh must be verified independently during actual games; never substitute a simulation for the real-source gate. |

### Existing operational checks

- `pnpm` is the documented local JavaScript package manager. Run ETL from this repository with explicit league, season, and steps; prefer cached raw inputs for deterministic transform checks.
- The Stage 4 default is artifact-only. Local D1 application is explicit; remote application is a separate, explicit operation and must not be part of routine audit commands.
- Import manifests and chunks are checksummed and replayable. Snapshot tombstones are only applied after a complete, zero-rejection import; interrupted/rejected imports cannot withdraw rows.
- The latest full sequential nested ETL suite passed **492/492** tests in about 21 seconds. The old `audit_server.test.mjs` delay was caused by scanning every real local SQLite database and starting two real transform/load processes; its fixture now uses an isolated temporary root and a stubbed process. The sandbox also denied local socket binding unless permission was granted. This is not evidence of an OOM event.
- The latest nested-repository code commit is `70ad0b9` (`test: isolate audit server integration fixtures`), following `9da3953` (`feat: audit B.League player rate parity`). Confirm `git status` before starting additional work.

## 4. What has been completed

1. **Repository boundary established.** This repository is separate from the Cloudflare/application repository. It owns provider acquisition and transformation; Cloudflare owns API serving and analysis. The ETL runtime is not a Worker dependency.
2. **League isolation established.** Supported European competitions use distinct database/service targets; `EUROPE.sqlite` is a legacy artifact and must not be treated as current. Per-league schedules, sources, transformations and live jobs do not share mutable runtime state.
3. **Offline ETL/API foundation completed.** All nine product leagues have been through local Stage 1–4 flows and a local Worker/API acceptance path. The imports are manifest-driven and can be replayed without fabricating catalog rows.
4. **Data-quality and reconciliation audits added.** Source lineage, schedule completeness, game lifecycle, team/player IDs, score totals, PBP actor identity, event/stint clocks, player minutes, candidate exposure, provider rates and possession residuals are audited by league-specific scripts.
5. **High-risk ETL defects were corrected or isolated.** Examples include wrong/undated schedule rows, source lifecycle ambiguity, stale or partial NBA box rows, exact-minute precision, NBL missing source captures, BNXT summary-vs-event handling and CBA source/schema contract differences. Candidate fixes are reviewed in scratch before canonical SQLite/D1 updates.
6. **Metric input outputs are connected to analysis.** The root API has versioned box-derived metrics and strict-asOf rolling histories. The ETL's role is to preserve valid raw inputs and precise denominator/source semantics; the API/research layer owns model promotion.
7. **B.League player rate audit completed for an initial full captured season.** Across 232 games, eFG and TS match provider values exactly on eligible rows; AST/TO matches when turnovers are positive. USG is close for normal appearances but unstable at extremely low displayed minutes. The audit script's default path is fixed and regression-tested. Full results are in the monorepo's `docs/analysis-audits/bleague-player-rate-parity-2026-11-30.json`.
8. **Test reproducibility improved.** The audit-server integration no longer depends on the developer's full local database archive or real child pipeline execution.

## 5. Current league-by-league ETL and analysis-input status

This table is an operational summary, not blanket league acceptance. Detailed, dated evidence and exact audit denominators live in the monorepo's `docs/analysis-source-feasibility.md`, `docs/basketball-data-integration.md`, and `docs/analysis-audits/`.

| Target league | Acquisition/box baseline | Event/PBP and identity state | Main ETL/data task still open |
|---|---|---|---|
| NBA | Broad official schedule/box archive; local 2026 raw rebuild corrected six stale/partial games. | Official gamebooks and raw feeds support narrow event semantics. A separate GameRotation candidate has strong checks, but canonical lineup data is not accepted. Possession archive has 1,404/1,579 games resolved and 175 unresolved. | Review correction candidate v2 before local canonical application; continue provider possession response/source review and residual adjudication; keep source-conflicted `0012600059` excluded. |
| WNBA | 2026 source-to-transform audit covers 373 scheduled finals; mapped source fields reconcile. Integration notes distinguish three final games without usable box stats from schedule/PBP coverage. | Official PBP and scratch transform exist. A historical candidate has 45 positive-duration lineup intervals quarantined across two games; current canonical transform provenance is not sufficient to overwrite it. | Record provenance and review the candidate; keep those intervals excluded. Verify live acquisition during the next WNBA season. |
| EuroLeague | Official 2026 box/PBP capture and isolated transforms cover 140 completed games. | Scores/stint points reconcile 140/140; 5,058/5,150 positive-duration intervals have valid five-player lineups (98.21%). Provider identity crosswalk is available for sampled rows. | Exclude incomplete lineups, finish season-wide identity/API transport and possession validation; audit shot-context fields before xRAPM. |
| EuroCup | Official 2026 sample/season archive includes 128 games with same-sample provider IDs. | Score/stint checks pass; 4,839/4,966 positive-duration stints resolve. 127 incomplete stints stay excluded. | Preserve exclusions; complete identity publication and possession/shot-context checks. |
| BNXT | Separate 2026 and 2027 season catalogs/box sources are available; lifecycle evidence and summary-only disposition have been improved. | Current 2027 archive mixes 14 detailed `fiba_livestats` games, 42 period summaries, and 8 completed catalog games without cached PBP. Six official candidate captures pass score, matched player fields and exact-five duration checks. | Expand only detailed feeds; investigate unmatched source player row; keep summaries/no-feed games out of lineup analysis; validate possession semantics independently. |
| Korisliiga | 196 dated schedule entries and 71 final box-backed games in the documented 2026 local catalog; undated placeholders are excluded from served schedule. | Legacy cache contains 71 period summaries, not event PBP. Official widget multi-game capture provides real event PBP, starters, actor links and event-stat checks. Candidate exposure is diagnostic; substitution and clock anomalies remain. | Continue fixture expansion and local harvester verification; quarantine the invalid substitution groups, reversal and same-clock scoring boundaries; obtain independent possession evidence. |
| B.League | 232 official 2026 games/464 team rows/5,467 player rows audited for player rates. Provider-native team rating series is retained separately from estimates. | PBP score/stint/clock reconciles 232/232 and in-catalog actor IDs map, but five normalized games lack retained raw event payloads; some same-clock scores have no defensible time exposure. | Restore missing raw captures if possible; audit all remaining rate denominators; keep candidate possession and lineup exposure unaccepted. |
| CBA | Current captured 2026 schedule has 120 completed games plus Club Cup; all 120 box/PBP pairs reconcile to the official schedule. | PBP/stint score and observed clock spans reconcile 120/120, but substitution aliases, non-five-player intervals and player-minute overcoverage remain. Box possession residual MAE is 5.37 (max 13.28), against a proxy rather than independent truth. | Recheck six player/roster gaps against official source, trace overcovered intervals without synthesizing exits, and validate possessions independently. |
| NBL | 2026 archive has 85 completed games and complete box-score API coverage for those finals. Two missing raw PBP files were retrieved for scratch reconciliation. | Scratch candidate covers 85/85 final games, actor IDs resolve, exact-five exposure 99.939%; two separate 57s/69s substitution windows are quarantined. Rosetta `possession` values repeat as team-state markers and are not unique possession IDs. | Inspect both lineup gaps against official rotations; establish provider marker semantics across possession-ending edge cases; keep estimated possessions/RAPM blocked meanwhile. |

**Global interpretation:** all nine remain supported for eligible box-score features. No league is disapproved. PBP availability is not uniform, and none of the listed scratch candidates can be called RAPM-ready solely because a formula-derived possession count is close to a box estimate.

## 6. Ordered work still to do

### A. Finish box-score rate and denominator acceptance (next ETL work)

1. Expand the current B.League provider comparison to other source captures and seasons where native rate values exist.
2. Audit and freeze formulas, units, required inputs, valid denominators, minute/game-length convention, and null-versus-zero behavior for ORB%, DRB%, TRB%, AST%, STL%, BLK%, TOV%, FT/FGA, STL/TO, HOB, PPS, PPR, total shooting percentage, and requested threshold/technical-foul counts.
3. For each metric, report required-field coverage, eligible rows, source-provider comparison rows/error, exclusions and test fixtures. If the provider does not publish the rate, hand-check the formula from counts and label it derived; do not call this provider parity.
4. Verify team/opponent denominator inputs, opponent FIC40 aggregation rules, and team ORtg/DRtg/net rating. Preserve provider-native `POSS`/ratings as separate fields from estimates.
5. Keep very short-minute and precision-sensitive rows visible. Never clamp implausible-looking rates or manufacture exposure to make provider and ETL outputs agree.

**Close condition:** metric-by-metric report documents source mapping, formula version, denominator, null policy, season coverage, and independent tests. Only metrics meeting their own criteria are marked accepted.

### B. Finish season and source lineage

1. Close provisional league/competition season rules using official sources: regulation period length, overtime, season identity, schedule timezone, game lifecycle, tournament ID, postponements/forfeits and available provider timestamp.
2. Preserve immutable capture manifests, exact provider IDs, retrieval timestamp and schema version for source candidates.
3. Reconcile provider → raw → transformed → SQLite fields and identity exactly, with per-field missingness and a complete scheduled/final-game denominator.
4. Distinguish detailed event feed, period/quarter summary, no feed, fetch failure, and source-confirmed no-box game in data/capability outputs.
5. Optimize full archive audits that currently take too long or produce opaque output; capture elapsed time and peak memory before diagnosing resource issues.

### C. Close PBP and lineup acceptance per league-season

1. Use isolated scratch transforms and reports first. Do not rewrite canonical SQLite or D1 while researching a candidate.
2. Require exact final scores, scoring event/stint reconciliation, valid league clock ordering, actor/team mapping, and complete five-player rosters for every included positive-duration interval.
3. Audit period starts/carries, overtime, simultaneous substitutions, fouls/technical/flagrant free throws, offensive rebounds, team rebounds, jump balls, missing actors and provider corrections. Quarantine contradictions; never infer the “most likely” player or force-balance minutes.
4. Establish whether a provider has explicit possession IDs/boundaries. If not, implement a versioned league-specific event-state candidate, manually adjudicate edge cases against independent evidence, and report error and coverage. A paired box formula is a diagnostic comparator, not truth.
5. Promote only the verified league-season/game coverage to API capability metadata. Keep missing/unresolved feed states visible.

### D. Validate any candidate rebuild and only then update canonical data

1. Regenerate from immutable source captures and record the source/transform hashes.
2. Diff scratch output against canonical SQLite by stable game/team/player/event identity; list inserts, updates, tombstones, exclusions and score/stat deltas.
3. Reject unexplained score changes, guessed identities, invented dates/minutes, or non-idempotent manifests.
4. Run focused regression tests and the full sequential ETL suite; verify exact replay and no unexpected file/database changes.
5. Apply only a reviewed candidate. Generate a new Stage 4 artifact and import to local D1, then verify API results and lineage. Remote D1 is later and separately approved by release readiness.

### E. Support analysis and product beyond the ETL boundary

1. After ETL metric inputs pass, publish accepted box-derived historical profiles and role inputs with denominator/coverage metadata.
2. RAPM requires accepted lineups and possessions. xRAPM further requires validated shot coordinates/context and a frozen model definition. If the required source cannot be obtained after official and fallback audits, disapprove only that capability and season; retain useful box-score features.
3. Predictive model fitting, chronological backtests, IBAMS rule ablations, Cloudflare analysis/API contracts, web/mobile implementation, authentication/paid access, and production deployment are application-level work, not new ETL responsibilities.
4. Revisit each non-NBA live ingestion independently when real fixtures are available. B.League is on the FIBA break and resumes Dec 4, so it falls in the same Dec 3–4 window as other active non-NBA leagues; WNBA resumes at season restart. Do not run scheduled live jobs before that league's gate passes.

## 7. Execution rules for future updates

- When a source audit changes status, update its dated report, this register's relevant row, and the root [current project checkpoint](../../docs/current-project-checkpoint.md) in the same work slice.
- State what changed, why it matters to analysis, test/audit evidence, the remaining uncertainty, and the exact next action. Do not record “done” without identifying its scope and denominator.
- Keep errors as explicit results. A test hang, timeout, failed provider fetch, out-of-memory event, or auth failure must be diagnosed from evidence and assigned to the correct boundary (ETL, OS/runtime, network, Cloudflare credentials, or source provider).
- Never copy secrets into captures, manifests, reports, or logs.
- Commit source/transform fixes in this repository, push them, then update the application repository's `basketball-data` submodule pointer. Keep documentation commits distinct when they express a different change.

## 8. Detailed evidence index

From the monorepo root:

- `docs/current-project-checkpoint.md` — overall product goal, stages, architecture and cross-repository queue.
- `docs/analysis-source-feasibility.md` — acceptance criteria, per-league analysis feasibility, detailed source and PBP findings.
- `docs/basketball-data-integration.md` — ETL-to-D1/API contract and historical per-league offline acceptance.
- `docs/analysis-metric-catalog.md` — formulas, units, denominators and null behavior.
- `docs/analysis-audits/` — dated machine-readable source, formula, lifecycle and possession reports.
- `basketball-data/scripts/audit_*` and `basketball-data/tests/` — repeatable league-specific audits and regression fixtures.

The top-level `README.md` is a usage guide, not an acceptance register; consult this status document before treating a listed scraper as analysis-ready.
