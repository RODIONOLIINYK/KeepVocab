# FSRS-6 review scheduling

KeepVocab uses the 21-parameter FSRS-6 scheduler from [ts-fsrs 5.4.2](https://github.com/open-spaced-repetition/ts-fsrs/tree/v5.4.2) (pinned browser bundle, ~21 KB; no model download or API required).

## Evidence streams and grading

- Each meaning tracks separate **recall**, **recognition**, and **assisted** memory states.
- Recognition and hinted answers never extend established unaided-recall intervals; image prompts count as assistance.
- Correct answers remain `Good` even when slow; speed alone cannot produce `Hard` or `Easy`. Failures schedule `Again` (1 min new / 10 min relearning), hints or explicit low confidence can yield `Hard`, and explicit high confidence with unaided evidence can yield `Easy`.
- Settings → Review timing controls desired retention (`80–97%`, default `90%`) and automatic/manual fitting. Changing retention affects future reviews; fitting preserves existing due dates.

## Daily study plan (8:00 AM–8:00 AM)

- The local study day runs from **8:00 AM to the next 8:00 AM** (DST-safe). Its first evaluation locks up to the configured session size (`5–50` distinct spellings, default `20`) from the month selected in Library.
- When both reviewed and new words exist, ~30% of slots are reserved for new words and the rest for revision, backfilling unused slots from the other group.
- Priority ranks due status, predicted recall, unresolved mistakes, recent errors, and lateness (tie-broken by due time, prior answer time, and stable word ID).
- **Learn today** = planned spelling with no prior history; **Revise today** = planned spelling with prior practice or missed today; **Revise tomorrow** = distinct spellings with any practiced meaning due in the next 8:00 AM–8:00 AM window.
- Only ready words become exercises; short learning cooldowns (e.g., 10 min for a new `Good` card) stay pending until due. After a recognition or assisted answer, the next workout prefers typed recall.

## Local personal fitting

- A bounded coordinate-search worker fits all 21 FSRS-6 weights within official bounds using four decreasing-step passes and an L2 anchor to current weights. Same-day repeats update state without counting as spaced observations.
- Minimum data per stream: 400 spaced observations, 50 distinct meanings, and 30 remembered + 30 forgotten outcomes (capped at 1,000 meanings / 6,000 events; 60 s timeout).
- Earliest 80% trains; remaining chronological tail validates (≥60 observations, ≥5 per outcome). Adoption requires ≥1% (and ≥0.002) log-loss improvement with Brier regression ≤0.001 on uncalibrated predictions.
- A separate regularized 23-feature pre-answer logistic residual (clamped to `±0.5` logit) adjusts review priority only, never intervals, and must pass its own held-out gate.
- Auto-fit runs after 30 s of inactivity once ≥100 new events accumulate.

## Storage, sync, and validation

- IndexedDB stores up to 50,000 dated review events (lazy-loaded; excludes raw answers and API keys), with a 1,000-event fallback warning if IndexedDB is unavailable.
- Google Drive sync writes device-owned review-history files, unions event IDs across devices, and replays matching histories chronologically while preserving metadata edits.
- Controlled synthetic validation (4,200 events) moved 15 coefficients (L2 delta `4.699`), improving later-review log loss `0.3035 → 0.2694` and Brier `0.0885 → 0.0822`. This verifies the pipeline rather than proving real-world retention gain.
