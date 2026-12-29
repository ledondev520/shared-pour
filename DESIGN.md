# Design System: 分杯 · SHARED POUR

Warm paper-and-ceramic coffee craft notebook fused with calm, precision pour-over telemetry. Designed for single-handed mobile brewing alongside a kettle and clean desktop review with friends — zero login friction, zero SaaS clutter.

## 1. Visual Theme & Atmosphere

- **Surface Lightness & Temperature**: Warm unbleached filter-paper canvas (`#f3f1e9`) paired with crisp porcelain-white cards (`#fffef9`) and subtle sage-tinted resting surfaces (`#faf8f2`, `#f8f6ef`). Never cold blue-gray, never harsh pure `#ffffff` full-bleed backgrounds.
- **Physical Metaphor**: A tactile Japanese kissaten tasting logbook meets an analog V60 brew scale. Curves read like ink drawn on cotton paper; SVG rings and pour-stage blocks evoke barista timing cards rather than enterprise analytics dashboards.
- **Hierarchy & Calm Density**: Every viewport enforces a strict **Single Primary Focal Action** rule — at most **one** solid Forest Green (`#385b43`) CTA visible above the fold per screen so newcomers know within 3 seconds where to look and what to tap first. Supporting controls step down cleanly to Sage Wash (`#e6eadf`) or Hairline Porcelain (`#fffef9` with `1px #dbddd2` border).

## 2. Color Palette & Roles

### Primary Foundation
- **Filter Paper (`#f3f1e9`)**: Global page background and recessed tray canvas (`--paper`).
- **Porcelain Card (`#fffef9`)**: Primary elevated card, sheet, and input surface (`--surface`).
- **Warm Linen (`#faf8f2` / `#f8f6ef`)**: Recessed telemetry bands, chart panels, onboarding step tiles, and secondary sidebar cards.
- **Segmented Track (`#e8e6dc` / `#ebe9df`)**: Recessed tab bar track, personal-bar context strip, and subtle hover states.

### Accent & Interactive
- **Forest Matcha (`#385b43`)**: Canonical brand & primary CTA fill, live pour-over curve stroke, active tab text, and primary progress rings (`--green`).
- **Deep Pine (`#2d4b37`)**: Hover/pressed state for primary Forest Matcha actions (`--green-hover`).
- **Sage Wash (`#e6eadf`)**: Active pills, Leon coaching takeaway fill, selected badges, and soft interactive backgrounds (`--soft`), paired with `#c5d2bc` / `#d1dccb` tinted borders.
- **Crema Amber (`#c27d38` / `#8c5432`)**: Secondary warm craft accent — dashed Leon ghost comparison curves, pull-through cut arrows, finish-brew button (`#8c5432`), and mid/low-score coaching highlights.

### Typography & Text Hierarchy
- **Espresso Ink (`#292e25`)**: Primary headlines, body copy, and tabular numeric metrics (`--ink`).
- **Roasted Olive (`#4a5144` / `#3d4438`)**: Secondary paragraphs, Leon coaching bullets, and tasting commentary.
- **Chaff Muted (`#72756a`)**: Eyebrows, timestamps, unit labels, and subtle metadata (`--muted`).
- **Paper Hairline (`#dbddd2`) & Card Edge (`#cfd3c5`)**: Structural `1px` card borders, dividers, and dashed onboarding outlines (`--line`, `--line-strong`).

### Functional Status States
- **Warm Ochre Alert (`#765336` on `#f4ebd9`)**: Missing dose reminders, low daily AI quota pills, stale bean freshness warnings, and latte critique issue boxes (`--warn-ink`, `--warn-bg`).
- **Terracotta Danger (`#a1462e` on `#faece8`)**: Destructive delete actions and form validation errors (`#e2c6be` border).
- **Score Ring Semantic Scale**: `4–5/5` Forest Matcha (`#385b43`), `3/5` Moss Olive (`#7c8a66`), `1–2/5` Crema Amber (`#c27d38`) on `#e4e6dc` track.

## 3. Typography Rules

- **Primary UI Sans**: `-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", sans-serif` (`font-synthesis: none`, `-webkit-font-smoothing: antialiased`).
- **Editorial Telemetry Serif**: `Georgia, "Songti SC", serif` reserved exclusively for high-glance numeric readouts (brew duration, total water weight, ratio, live timer clock, SVG ring numerals, latte overall score badges) with `font-variant-numeric: tabular-nums`.
- **Monospace Code**: `ui-monospace, Menlo, monospace` at `11px` for personal-bar slug URLs.
- **Type Scale**:
  - **Timer Clock Display**: `38px / 1.0`, Georgia `400`, `tabular-nums`.
  - **Hero Title (`h2`)**: `22px` desktop / `20px` mobile, weight `600`, `-0.4px` tracking, `1.22` line-height.
  - **Metric Readout**: `21px` desktop / `19px` mobile, Georgia `400`, `tabular-nums`.
  - **Card / Section Heading (`h3`)**: `14px`, weight `600`.
  - **Body & Coaching Summary**: `13px–14px`, weight `400–600`, `1.5–1.58` line-height.
  - **Eyebrow / Wordmark**: `10px`, weight `600`, `1.6px–1.8px` tracking, Chaff Muted (`#72756a`).
  - **Micro Labels & Meta**: `11px–12px`, `tabular-nums`.

## 4. Component Stylings

- **Primary Action Button (`.primary`)**: Solid Forest Matcha (`#385b43`) fill, `#ffffff` text, `8px–10px` radius, `38px–44px` min-height, `0 2px 8px rgba(56, 91, 67, 0.18)` subtle elevation. **Strict rule: max one solid `.primary` visible per viewport; demote secondary or sidebar triggers to quiet or sage-tinted buttons.**
- **Quiet Secondary Button (`.quiet-btn`)**: Porcelain (`#fffef9`) fill, `1px solid #dbddd2` border, `8px` radius, `36px` min-height; hovers to Sage Wash (`#e6eadf`) with `#c5d2bc` border.
- **Stage Cards (`.stage-card` / `.hero-card`)**: Porcelain (`#fffef9`), `1px solid #dbddd2` (`#cfd3c5` for hero), `14px` radius (`12px` mobile), `18px 20px` padding (`14px 13px` mobile); hero adds whisper-soft `0 6px 24px rgba(41, 46, 37, 0.055)` shadow.
- **Navigation Tabs (`.tabs`)**: 3-column segmented control (`冲煮 / 拉花 / 豆子`) inside `#e8e6dc` track (`10px` radius, `3px` padding) on desktop sidebar; transforms into a `44px`-target fixed bottom tab bar on mobile (`<=760px`).
- **Telemetry Curves & Rings**: Inline SVG weight/flow charts on `#f8f6ef` panel with `#385b43` (`2.4px`) solid actual curve + vertical green gradient wash (`0.18 -> 0.01`), overlaid with `#c27d38` (`2px`, dashed `5 4`) Leon recommended ghost curve. Score rings (`38px–42px`) use `3.6px` rounded strokes with Georgia centered numerals.
- **Scale-Free Timer Sheet (`.timer-sheet`)**: Bottom-anchored mobile sheet / centered desktop dialog (`460px` max-width, `16px 16px 0 0` radius) featuring a `196px` SVG progress ring (`9px` stroke), numeric stepper (`-10 / input / +10 / +20`), and sticky/always-visible bottom primary action row (`开始计时` / `记这一段` / `冲完收杯`) that must never clip below the fold.
- **Inputs & Forms**: `#fffefb` fill, `1px solid #dbddd2`, `8px` radius, `15px` desktop / guaranteed `16px!important` across `@media(max-width:760px),(hover:none) and (pointer:coarse)` + `touch-action:manipulation` (prevents iOS Safari auto-zoom even when class/ID selectors set smaller desktop font sizes), `2px solid #385b43` focus-visible outline with `2px` offset.

## 5. Layout Principles

- **Desktop Grid (`1280px` standard, `1320px` max-width)**: `56px` sticky/top header bar + 2-column workspace (`252px` sticky left rail + `minmax(0, 1fr)` fluid main stage, `22px` column gap, `18px 24px 40px` padding).
- **Hero & Below-Hero Architecture**: In `调参复盘` (`role-barista`), `#brew-params-card` MUST stay **first** above `.hero-card` so baristas confirm bean / dose / water temperature / grind immediately after a pour (auto-expanding when `temp_c` or `grind_eval` is missing, and collapsing to a 40px summary bar once filled); `口味品鉴` (`role-taster`) hides `#brew-params-card` via CSS so tasters see `.hero-card` first. Two-column `.hero-grid` (`1fr : 1.08fr`, `20px` gap) pairs concise brew identity & single CTA on the left with the interactive SVG curve on the right; collapses cleanly to single column at `<=1100px`. Below-hero splits Leon coaching and friend tasting (`1.08fr : 1fr`, `14px` gap).
- **Responsive Breakpoints**:
  - `<=1100px`: Hero grid, below-hero grid, bean cards, and featured latte card stack to 1 column.
  - `<=920px`: Sidebar narrows to `218px`, outer padding tightens to `16px`.
  - `<=760px` (Mobile-first `390px` target): Left rail converts into fixed bottom navigation bar + compact 3-slot top `.mobile-bar`; header compacts to `46px`; generous `40px–44px` single-hand touch targets.
- **Spacing Rhythm**: `4px` micro-unit / `8px` standard rhythm (`6px–8px` control gaps, `12px–14px` card gaps, `18px–22px` section gutters).

## 6. Design System Notes for Stitch Generation

- **Atmosphere Keywords**: Warm Japanese kissaten paper notebook, unbleached Filter Paper (`#f3f1e9`), Porcelain cards (`#fffef9`), Forest Matcha (`#385b43`), Crema Amber (`#c27d38`), tactile hand-crafted SVG telemetry, calm uncluttered whitespace, zero neon, zero generic SaaS dark chrome.
- **Core UX Guardrails for All New Prototypes**:
  1. **3-Second First-Impression Clarity**: First-time visitors immediately see *what 分杯 is* and *1 unmistakable primary next step* (either start a scale-free brew timer or explore/copy a pour recipe) without decoding 10 simultaneous widgets.
  2. **Strict Single-Primary-CTA Budget**: Only ONE solid Forest Matcha (`#385b43`) CTA button per viewport. Demote peripheral buttons (`开吧台`, `吧台管理`, sidebar timers, taste calibration pills) to subtle outline or Sage Wash states.
  3. **Zero-Scroll Critical Controls**: In the Scale-Free Brew Timer (`记一杯手冲`), keep the SVG timer ring, cumulative gram stepper, and primary `记这一段` / `冲完收杯` buttons pinned inside the viewport with zero scrolling required while pouring with one hand.
  4. **Minimalist Button & Copy Discipline (极简克制文案)**: Button labels must be direct **2–4 Chinese characters** (`复制`, `保存`, `分享`, `收进豆库`, `去计时`, `看大家`, `起昵称`). Strictly ban verbose filler prefixes (`一键`, `立即`, `点击此处`), redundant object nouns when context already makes it obvious (`复制同款链接` -> `复制`), and explanatory instruction paragraphs on cards or modals.
  5. **Independent Blind Tasting First**: Before a user submits their own sensory score on a brew (or while actively dragging sliders), hide other tasters' polygons and scores by default, revealing multi-person overlay immediately upon submit (with a compact `看大家` opt-in).
- **Component Prompts**:
  - *Hero Focus Card*: A calm Porcelain (`#fffef9`) card on Filter Paper (`#f3f1e9`) pairing Georgia tabular metrics (`2:24`, `242g`, `1:16.1`), a single concise Leon one-liner in Sage Wash (`#e6eadf`), ONE Forest Matcha (`#385b43`) primary CTA button, and an interactive dual-line weight/flow SVG curve with Crema Amber (`#c27d38`) dashed coaching guide.
  - *3-Second Guided Entry Strip*: A lightweight dismissible welcome bar for first-time guests offering 3 clear tactile paths — 「无秤计时冲一杯」(primary), 「拍豆卡生成配方」, 「30秒开我的吧台」 — without crowding the brew detail stage.
  - *One-Handed Brew Timer*: A compact `460px` bottom sheet with a `168px` Forest Matcha SVG progress ring, side-by-side target guidance pill, tactile `-10 / +10 / +20` gram stepper, and pinned sticky footer with large `48px` Forest Matcha `记这一段` + Crema Brown (`#8c5432`) `冲完收杯` buttons.
