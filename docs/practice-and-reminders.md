# Practice and reminders

## Practice selection and sessions

- The Practice tab, Today's **Start workout** button, and all manual exercise modes draw **only from the month selected in Library** for the active language. Empty months never silently fall back to another month.
- **Streaks** count after three exercises in any mode before local midnight, or fewer if your daily goal is lower. The 8 AM refresh applies to the study plan. The seven-day activity strip counts every day with practice, even after a gap.
- **Quick round** offers just the exercises left for today’s streak. It prioritizes due words and can use resting words without changing their review dates. A small notebook can repeat a word as typed recall. Streak reminders open this round.
- Default daily goal is **20 exercises** (a progress target, not a cap). Workouts contain up to the configured session size (`5–50`, default `20`), each spelling appearing at most once without repeat padding. Submitted answers count immediately toward daily progress, and **Continue practice** remains available while more words are due.
- Due FSRS-6 reviews fill sessions first; recently recalled reliable words rest until scheduled. **Weak Words** targets unresolved mistakes while respecting retry timers—past recovered errors do not trap a word there.
- Ranking prioritizes unresolved mistakes, recent error rate, recall days, recall strength, timing, lateness, and forgetting risk (optionally adjusted by validated personal context calibration), with deterministic tie-breaking and no post-ranking shuffle in Practice, Listen & Spell, or Choose Word.
- When enough selected words have images, main Practice blends ~70% typed recall and ~30% Visual Match (falling back to typing if an image is missing or fails to load).
- Each word retains lifetime counts, a bounded 20-outcome window, recall/recognition/assisted history, and timing totals on the vocabulary record (kept out of Library cards and summarized in Progress). Drive sync merges learning snapshots independently of metadata edits. See [FSRS scheduling](fsrs-scheduling.md).

## Android reminders

Reminders are **Android-only** (hidden on macOS and web, which retain daily goal, batch size, and sound settings).

- Opt in via **Settings → Android notifications** (or **Routine & sound**). The dialog reports permission, notification channel, pending alarm count, and exact-alarm status, with shortcuts to Android notification settings and Alarms & reminders.
- **Test streak alert** sends an immediate notification; **Test with app closed** schedules a 1-minute native background test.
- Uses a dedicated **Practice reminders** channel (skipped cleanly on Android 7/7.1 where channel APIs do not exist) and [Capacitor Local Notifications](https://capacitorjs.com/docs/apis/local-notifications) exactness controls—falling back to idle-safe inexact alarms without nagging when exact-alarm permission is off.
- **Smart timing** computes the median of recent study starts rounded to 15 minutes (`08:00–21:30`), splitting weekdays and weekends once ≥3 samples exist in each group; fixed timing uses the chosen clock time.
- Schedules seven rolling days ahead and refreshes on activity, settings changes, focus/resume, and local midnight. Completing an exercise clears today's pending and delivered reminders.
- When a streak is active, at most one evening rescue fires for the next unprotected day (`20:30–22:00`, ≥90 min after the primary nudge; omitted if the primary nudge is late). Maximum two routine reminders per day; nudges stop after 7 days of inactivity until the app is reopened.
