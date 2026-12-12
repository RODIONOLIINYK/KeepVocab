# Image screening

## Current SigLIP2 eligibility gate

- KeepVocab screens candidate photos locally with quantized 768-dimensional SigLIP2 embeddings (`js/ml/clipConfig.js`).
- Eligibility requires a minimum meaning-similarity score of `0.06327517532812867` (validation best-F1 operating point on the definition-only cohort), a target score exceeding the unwanted-content score, and explicit visual-contrast checks.
- A local personal preference MLP (`1539 → 32 → 16 → 1`, trained in a background worker from confirmed/replaced choices) orders surviving candidates, but **cannot** rescue a candidate rejected by the semantic gate.
- Automatic selection enforces stricter requirements than the manual chooser; passing the gate makes a photo eligible for review.
- If enabled screening fails, no unverified photos are returned; disabling the local model falls back to manual metadata search.

## Sources and fallback order

- Fresh installations default to keyless public catalogs (Wikimedia Commons, Openverse, NASA).
- When a user configures a Pexels API key in Settings, Pexels searches run first; public catalogs are skipped once ≥30 distinct, non-rejected Pexels candidates are collected, and otherwise fill the remaining pool.
- API keys stay on the local device and are never bundled into source or release assets.

## Historical MobileCLIP findings

Earlier experiments with frozen MobileCLIP S0 (512D embeddings, `0.19` meaning gate, `<0.20` unwanted-content gate) informed the current design:

| Historical MobileCLIP evaluation | Suitable kept | Wrong accepted |
|---|---:|---:|
| Original validation corpus | 70 / 133 | 4 / 475 |
| Original test corpus | 79 / 120 | 6 / 456 |
| Configured-Pexels UI pilot (40 consensus photos) | 16 / 19 | 6 / 21 |
| Keyless UI pilot (86 consensus photos) | 4 / 5 | 9 / 81 |

Key lessons carried forward into SigLIP2:
- **Domain gap:** offline corpus thresholds did not transfer reliably to live search galleries; difficult action/relationship distinctions still produce false positives.
- **No synthetic preference labels:** UI evaluation datasets stay evaluation-only and never train the user's personal preference MLP. Unchosen gallery photos are not assumed to be negative semantic examples.
- **Frozen-embedding augmentation:** mild brightness (`×0.85`) and saturation (`×0.90`) variants on 24 training photos had median cosine similarity `0.9961` to originals, adding little signal for a frozen-encoder head and risking invalidating lighting/color meanings.
- **Validation-gated personalization:** old weight layouts are never applied across dimension changes, and new personal models replace incumbents only after passing held-out ranking checks.
