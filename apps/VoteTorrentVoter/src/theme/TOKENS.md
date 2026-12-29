# VoteTorrentVoter Design Tokens — Reconciliation Table

**Source of truth:** Figma file `egzbAF1w71hJVPxLQEfZKL`, page `0:1`, Home `2761:1125` /
Ballot `2764:1181` frames, transcribed in `.planning/phases/38-figma-design-tokens-gating/38-FIGMA-EXTRACT.md`.

**Policy (D-01..D-07):** Figma values win for every semantic role. Authority's 18 shared
`ExtendedTheme.colors` key *names* are kept (D-02) so later-phase component code ports 1:1 —
only the *values* change. Every token — including MATCH tokens — gets a flag here and a
matching inline comment in `themes.ts` (D-04/D-05), kept in sync.

**Flags:** `MATCH` = value coincides with Authority's equivalent role · `DIVERGE` = shared role,
different value (Figma wins per D-01) · `NEW` = role Authority doesn't have.

## Light theme (Figma-derived, D-01)

| Token | Value | Figma node | Flag | Notes |
|---|---|---|---|---|
| `primary` | `#2196f3` | 2761:1125 / 2764:1181 | DIVERGE | Header banner, "Vote now"/"Continue Voting"/"Review & Submit" buttons, active links. Authority `primary` = `#007AFF` (iOS system blue) vs Figma's Material Blue 500. |
| `background` | `#fbfbfb` | 2761:1125 / 2764:1181 | DIVERGE | Screen background (Home + Ballot). Authority `background` = `#FFFFFF`; Figma's off-white is a deliberate, distinct near-white. |
| `surface` | `#fcfcfc` | 2761:1125 | DIVERGE | Home election card surface. Authority `surface` = `#FFFFFF`. |
| `card` | `#ffffff` | 2764:1181 | MATCH | Ballot office cards, sticky header, footer bg. Authority `card` = `#FFFFFF`. |
| `text` | `#000000` | 2761:1125 / 2764:1181 | MATCH | Body/title text. Authority `text` = `#000000`. |
| `textSecondary` | `#7d7d7d` | 2761:1125 / 2764:1181 | DIVERGE | Tab labels, "2/15 questions completed". Authority `textSecondary` = `#3F3F3F`. |
| `border` | `#e5e5e5` | 2761:1125 | DIVERGE | Home progress-bar track border. Authority `border` = `#D0D0D0`. (Home footer top border is a distinct `rgba(114,114,126,0.25)` — that's a footer-chrome value, not this general `border` role; footer shadow/elevation is handled byte-identically in `styles.ts` per D-16, not via this token.) |
| `notification` | `#FF3B30` | — (no in-frame value) | MATCH-by-fallback | No notification/badge UI visible in Home/Ballot frames; reused verbatim from Authority per D-02 (keep the key, sensible fallback, no invented hue). |
| `secondary` | `#000000` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority (mirrors `text`, as Authority's own light theme also does). |
| `accent` | `#d9d9d9` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `error` | `#971d1d` | — (no in-frame value) | MATCH-by-fallback | No error state visible in Home/Ballot frames; reused verbatim from Authority. |
| `warning` | `#bcb600` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `contrast` | `#262626` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `success` | `#4caf50` | 2764:1181 | DIVERGE | Ballot selected-candidate value ("Voter's selection", Inter SemiBold). Authority `success` = `#096904`. See Open Q1 below — kept distinct from `progressFill`. |
| `dark` | `#000000` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `light` | `#ffffff` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `important` | `#e8e3ad` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `muted` | `#9e9e9e` | — (no in-frame value) | MATCH-by-fallback | Reused verbatim from Authority. |
| `link` | `#2196f3` | 2764:1181 | NEW | "Learn about this election" link affordance. See Open Q1 below. |
| `progressFill` | `#34c759` | 2761:1125 / 2764:1181 | NEW | Election/ballot progress-bar fill (iOS green). See Open Q1 below. |
| `progressTrack` | `#e5e5e5` | 2761:1125 | NEW | Election/ballot progress-bar track. See Open Q1 below. |
| `secondaryButtonSurface` | `#f5f5f5` | 2761:1125 | NEW | "Save & Exit" outline-button background (paired with `primary` border). |

## Dark theme (light-derived, D-11 — NO Figma dark frames exist per Plan 01's D-10 verdict: 12 Mode=Light variants, 0 Mode=Dark)

**Transform (base):** HSL-lightness-invert + partial desaturation —
`newL = clamp(100 - lightL, 8, 92)`, `newS = max(0, lightS - 20)` (Material Design guidance: ~20pt
less saturation in dark mode), clamped away from pure black (`8`) / pure white (`92`). Computed
once during authoring, pasted as literal hex into `themes.ts` (no runtime computation). Does **not**
reuse any Authority dark value (Pitfall 2 — Authority's dark theme is a hand-tuned, non-formulaic
mix and its light values differ from Voting's Figma-derived ones anyway).

**D-11-OVERRIDE (2026-07-13, `dark-mode-contrast-fixes`):** on-device dark-mode review found the
pure mechanical transform produced two usability failures, so 8 tokens are now hand-tuned exceptions
(marked ⬆ below), NOT outputs of the formula:
1. **Absolute anchors `light`/`dark` must not invert.** `light` is consumed as the foreground ON
   saturated/branded fills (header/CTA/pill/registration-card text + icons, 20 sites); inverting it
   to `#141414` rendered them near-black-on-color (failed contrast). Restored to `#ffffff` / `#000000`.
2. **Elevation collapse.** `background`/`surface`/`card` all floored to `#141414` (all near-white in
   light → same `L=8` clamp), and `border`/`progressTrack` to `#1a1a1a` — cards were invisible against
   the page. Replaced with a visible dark elevation ramp + raised interactive/track surfaces.

| Token | Light source | Dark value | Notes |
|---|---|---|---|
| `primary` | `#2196f3` | `#237ec7` | |
| `background` | `#fbfbfb` | `#0d0d0d` ⬆ | OVERRIDE: base layer of the dark elevation ramp (darkest). Was `#141414`. |
| `surface` | `#fcfcfc` | `#1c1c1c` ⬆ | OVERRIDE: elevated surface. Was `#141414`. |
| `card` | `#ffffff` | `#1e1e1e` ⬆ | OVERRIDE: cards read above the page. Was `#141414` (collapsed onto background → invisible cards). |
| `text` | `#000000` | `#ebebeb` | |
| `textSecondary` | `#7d7d7d` | `#828282` | Near self-inverse — source lightness is already mid-range. |
| `border` | `#e5e5e5` | `#333333` ⬆ | OVERRIDE: dividers/outlines/progress-track border. Was `#1a1a1a` (invisible on `#141414`). |
| `notification` | `#FF3B30` | `#ba1e15` | |
| `secondary` | `#000000` | `#ebebeb` | |
| `accent` | `#d9d9d9` | `#262626` | |
| `error` | `#971d1d` | `#d07a7a` | |
| `warning` | `#bcb600` | `#ece756` | |
| `contrast` | `#262626` | `#d9d9d9` | |
| `success` | `#4caf50` | `#699a6b` | |
| `dark` | `#000000` | `#000000` ⬆ | OVERRIDE: absolute anchor — must NOT invert (fixed on-color foreground/background). Was wrongly inverted to `#ebebeb`. |
| `light` | `#ffffff` | `#ffffff` ⬆ | OVERRIDE: absolute anchor — foreground ON saturated fills (header/CTA/pill/registration text + icons). Was wrongly inverted to `#141414` → near-black-on-color. |
| `important` | `#e8e3ad` | `#474421` | |
| `muted` | `#9e9e9e` | `#616161` | |
| `link` | `#2196f3` | `#237ec7` | Same source hex as `primary` (Open Q1 canonicalization), so shares its derived dark value. |
| `progressFill` | `#34c759` | `#51b269` | |
| `progressTrack` | `#e5e5e5` | `#2a2a2a` ⬆ | OVERRIDE: unfilled track. Was `#1a1a1a` (invisible on `#141414`). |
| `secondaryButtonSurface` | `#f5f5f5` | `#2a2a2a` ⬆ | OVERRIDE: filled interactive surface (outline buttons / Registration update block / unselected language pill). Was `#141414` (indistinguishable from bg). |

**WCAG AA contrast verification (D-12, substitutes for a Figma dark screenshot since none exists):**
measured in `__tests__/themes.test.ts` via a W3C relative-luminance `contrastRatio` helper —
`contrastRatio(dark.text #ebebeb, dark.background #0d0d0d)` ≈ **16.4:1** and
`contrastRatio(dark.text #ebebeb, dark.card #1e1e1e)` ≈ **14.1:1**, both well above the
4.5:1 AA threshold for body text.

## Open Q1 — resolved Figma internal inconsistencies

1. **Link color** — Home uses `#0088d8`, Ballot uses `#2196f3` for the same "Learn about this…"
   affordance. **Resolved:** canonicalize to Ballot's `#2196f3` (= `primary`) — it's the more
   frequently used value across both frames (also the primary-button color) and avoids minting a
   near-duplicate blue. Home's `#0088d8` is treated as an authoring inconsistency, not a second role.
2. **Green ×2** — selected-candidate value `#4caf50` vs progress-bar fill `#34c759`. **Resolved:**
   treated as **two separate roles**, not canonicalized to one — `success` (`#4caf50`, selection
   feedback) and `progressFill` (`#34c759`, iOS-green progress bar) serve visually distinct purposes
   in the same screens and both are legitimately present.
3. **Progress track** — Home's track fill `#e5e5e5` vs Ballot's `#7d7d7d` border. **Resolved:**
   `progressTrack` = `#e5e5e5` (the track *fill* color, consistently used for the progress bar's
   background in Home); Ballot's `#7d7d7d` is the track's *border* stroke, already covered by the
   shared `border`/`textSecondary` roles, not a second fill value.

## Type scale (revised 2026-12-28, text + spacing pass)

The Figma sizes (40 / 32 / 28 / 24 / 20 / 16 / 16) had no step below 16 and jumped 16 -> 20 -> 28 -> 32,
so secondary text was the same size as body and titles were oversized on a phone. The scale now
follows the platform scales (Material 3 type scale, iOS text styles). **DIVERGE from Figma, deliberate.**

| Step | fontSize | lineHeight | Used for | Closest platform style |
|---|---|---|---|---|
| `display` | 40 | 48 | Countdown digits only | M3 display small (36/44) |
| `displaySmall` | 28 | 34 | Countdown digits when a group has more than 2 digits (the old `h2` value) | - |
| `h1` | 24 | 32 | Screen title: network name, form and page headings | M3 headline small 24/32 |
| `h2` | 20 | 28 | Section heading, main card title, dialog title | iOS Title 3 (20), M3 title large (22/28) |
| `h3` | 16 | 24 | Row / list-card title, bar label (used semibold) | M3 title medium 16/24 |
| `body` | 16 | 24 | Reading text | M3 body large 16/24 |
| `caption` | 14 | 20 | Supporting text, links under a title | M3 body medium 14/20 |
| `captionSmall` | 12 | 16 | Countdown unit labels, badges | M3 body small / iOS Caption 1 12/16 |

`h4` no longer exists: its sites moved to `h2` (same 20px, line height 26 -> 28), except the office
row title and the "N% complete" label, which moved to `h3`.

`fonts.semibold` (600) was added for headings and button labels.

## Colours changed in the same pass

| Token | Light before -> after | Dark before -> after | Why |
|---|---|---|---|
| `background` | `#fbfbfb` -> `#f5f6f8` | unchanged `#0d0d0d` | Cards lost their shadow; a tinted page plus a hairline separates a white card. Dark already had the tonal step. |
| `textSecondary` | `#7d7d7d` -> `#5f6368` | `#828282` -> `#9a9a9a` | Secondary text went 16 -> 14px; the old greys were 4.0:1 / 4.3:1, below WCAG AA 4.5:1. Now 5.6:1 / 5.9:1. |
| `link` | `#2196f3` -> `#1769c9` | `#237ec7` -> `#4d9fe6` | Links went 16 -> 14px; the old blues were 3.1:1 / 3.9:1. Now 5.4:1 / 5.9:1. `primary` is unchanged. |

All other colours are unchanged by decision (2026-12-28): several still fall below AA (white on
`primary`, white on the registration cards, the "Valid through" badge) and are tracked as open.

## Cards, shadows and spacing (same pass)

- `globalStyles.cardSurface`: no shadow; 1px `rgba(128,128,128,0.22)` hairline; radius 12; margin
  6 vertical / 0 horizontal (two stacked cards sit 12 apart, edges line up with the 16 screen padding).
- Shadows are kept only for surfaces that float: `InfoDialog`, `Toast`, dropdown sheets.
- `globalStyles.footer`: top hairline instead of a shadow. Still the same values as Authority's.
- `globalStyles.section` 24 below; `sectionTitle` 8 below.

## Component radii (promoted from SC2 review — Phase 38 Plan 02 Task 3)

Corner-radius scale added to `themes.ts` as a sibling token to `type` (exposed on
`ExtendedTheme.radii`) so Phase 39-43 style radii from `theme/` and never inline a corner radius
(SC4/D-07). All **NEW** — Authority has no radii scale (its `cardSurface` radius `16` exists only as
an inline style value in `styles.ts`). RN clamps `borderRadius` to half the shorter side, so `pill`
fully-rounds any height.

| Token | Value | Figma node | Flag | Notes |
|---|---|---|---|---|
| `radii.sm` | `8` | — | NEW | Small chips / insets; general small-radius step. |
| `radii.md` | `12` | 2764:1181 | NEW | Outline buttons — "Save & Exit" rounded rectangle. |
| `radii.lg` | `16` | 2761:1125 / 2764:1181 | NEW | Dialogs, sheets, the header's bottom corners. Cards moved to `radii.md` (12) on 2026-12-28. |
| `radii.pill` | `999` | 2761:1125 / 2764:1181 | NEW | Fully-rounded — progress bars (Home/Ballot) and primary CTAs ("Vote now" / "Continue Voting" / "Review & Submit Ballot"). RN clamps to half-height: the 8px progress bar renders 4px, CTAs render as pills. |

*Origin:* the SC2 parity render initially drew square progress bars/buttons; the reviewer flagged the
mismatch against Figma's rounded pills (blocking checkpoint). Rather than leave those radii to die
with the discarded scratch render (D-14), they were promoted to these tokens (D-07: add to `theme/`,
never inline in screens).

## Typography family (D-09)

`fonts` block mirrors Authority's shape exactly (`System` family, weights 400/500/700/900).
**DIVERGE (accepted):** Figma specifies **Inter** (Regular/Medium/SemiBold/Bold) — no custom font
bundling/linking is done this phase (D-09); native font-linking work is explicitly out of scope
until a dedicated typography phase, if ever pursued.

## Spacing / shadow reuse (TOKEN-02, handled in `styles.ts` — for reference only)

`globalStyles.footer` and `globalStyles.cardSurface` in `theme/styles.ts` (Plan 01) reuse
Authority's byte-identical elevation/shadow values per D-16 — Figma cannot render the Android
gesture bar, so those two blocks are copied/diffed, not re-derived from Figma. Not repeated here;
see `apps/VoteTorrentVoter/src/theme/styles.ts` and its `__tests__/styles.test.ts`.
