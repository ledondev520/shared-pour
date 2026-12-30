"""Guardrails enforcing Shared Pour's minimalist UI copy & single-focus layout budget."""
import re
import unittest
from pathlib import Path

WEB_DIR = Path(__file__).resolve().parents[1] / "server" / "web"
BANNED_MODIFIERS = ("一键", "立即", "点击查看")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")


class UIRestraintTests(unittest.TestCase):
    def test_no_banned_modifiers_in_web_chrome(self):
        targets = [
            WEB_DIR / "index.html",
            WEB_DIR / "beans.js",
            WEB_DIR / "coach_viz.js",
            WEB_DIR / "space_ui.js",
            WEB_DIR / "latte.js",
            WEB_DIR / "brew_timer.js",
        ]
        for path in targets:
            text = path.read_text("utf-8")
            for word in BANNED_MODIFIERS:
                self.assertNotIn(word, text, f"Banned modifier '{word}' found in {path.name}")

    def test_static_buttons_and_labels_stay_within_four_cjk_chars(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        for tag in ("button", "label"):
            for m in re.finditer(rf"<{tag}\b([^>]*)>(.*?)</{tag}>", html, re.S):
                attrs, inner = m.group(1), m.group(2)
                if 'class="sr-only"' in attrs:
                    continue
                # Strip nested tags like <svg>, <input>, <select>, <em>, <span class="tm-param-text">
                cleaned = re.sub(r"<(svg|select|em)\b[^>]*>.*?</\1>", "", inner, flags=re.S)
                cleaned = re.sub(r'<span[^>]*id="(?:tm-param-summary-text|params-fold-summary|active-bean-label|desk-bean-label)"[^>]*>.*?</span>', "", cleaned, flags=re.S)
                cleaned = re.sub(r'<span[^>]*class="(?:active-bean-eyebrow|entry-mob-txt|tm-param-edit)"[^>]*>.*?</span>', "", cleaned, flags=re.S)
                cleaned = re.sub(r"<[^>]+>", " ", cleaned)
                text = re.sub(r"\s+", " ", cleaned).strip()
                cjk_count = len(CJK_RE.findall(text))
                self.assertLessEqual(
                    cjk_count, 4,
                    f"<{tag}> copy '{text}' ({cjk_count} CJK chars) exceeds 4-char minimalist budget",
                )

    def test_single_focus_layout_and_primary_button_restraint(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        # Brew params card must appear FIRST (before hero-card) in barista mode so users tune bean/dose/temp/grind first;
        # taster mode hides #brew-params-card via CSS so tasters still see hero-card first.
        hero_pos = html.index('class="stage-card hero-card"')
        params_pos = html.index('id="brew-params-card"')
        self.assertLess(params_pos, hero_pos, "brew-params-card must render before hero-card in DOM order")
        barista_js = (WEB_DIR / "barista_ux.js").read_text("utf-8")
        self.assertIn("const needsTuning = !data.practice && data.status !== 'running' && (!hasTemp || !hasGrind);", barista_js)
        # Space owner panel must have only one solid primary button (save, not copy)
        self.assertIn('id="sp-share-copy-btn" class="quiet-btn copy-btn"', html)
        self.assertNotIn('class="sp-muted-note"', html)
        # Empty latte wall & empty beans hide duplicate top primary buttons and redundant chrome
        latte_js = (WEB_DIR / "latte.js").read_text("utf-8")
        self.assertIn("$('latte-upload-btn').hidden = latteList.length === 0", latte_js)
        self.assertIn("$('latte-toolbar').hidden = latteList.length === 0", latte_js)
        beans_js = (WEB_DIR / "beans.js").read_text("utf-8")
        self.assertIn("$('beans-toolbar').hidden = beanList.length === 0", beans_js)
        # Main bar removes duplicate quick-start banner; brew picker sheet has drag handle
        self.assertNotIn('id="onboard-strip"', html)
        brew_sheet_chunk = html[html.index('id="brew-sheet"'):html.index('id="latte-sheet-backdrop"')]
        self.assertIn('class="sheet-handle"', brew_sheet_chunk)
        # Empty bar scan button triggers camera/file picker directly instead of focus-only
        app_js = (WEB_DIR / "app.js").read_text("utf-8")
        self.assertIn("openBeanCardScanner('home_empty')", app_js)
        # Grind rail renders 5 particle SVGs + white sugar benchmark, no inline +-15g nudge buttons
        self.assertEqual(html.count('class="grind-swatch"'), 5)
        self.assertIn('▲ 白砂糖', html)
        self.assertIn('id="weight-used-input"', html)
        self.assertIn('center-modal-backdrop', html)
        self.assertNotIn('+15g', beans_js)
        self.assertNotIn('−15g', beans_js)
        self.assertTrue((WEB_DIR / "pinyin_slug.js").is_file())
        # Share refresh button must not steal .sheet-close; BLE unavailable has timer fallback
        self.assertIn('id="share-sheet-refresh" class="icon-btn sheet-act-btn"', html)
        self.assertIn('id="ble-fallback-timer-btn"', html)
        self.assertIn('id="tm-finish-card"', html)
        css = (WEB_DIR / "style.css").read_text("utf-8")
        self.assertIn("body.space-readonly #active-bean-bar.empty-bean", css)
        timer_js = (WEB_DIR / "brew_timer.js").read_text("utf-8")
        self.assertIn("MutationObserver", timer_js)
        self.assertIn("finWater", timer_js)
        self.assertIn("tm-target-water", timer_js)
        self.assertIn("s.end_s <= durS + 1.5", timer_js)
        # Single-bean view hides search/filter bar; shared bean hub enforces blind tasting & short labels
        self.assertIn("const showSearch = beanList.length > 1", beans_js)
        self.assertNotIn("生成推荐配方", beans_js)
        self.assertIn("!hub.viewer_has_tasted", beans_js)
        # Pinyin slug loader recovers from errors, SW caches it, claim sheet exposes read-only owner unlock
        space_js = (WEB_DIR / "space_ui.js").read_text("utf-8")
        sw_js = (WEB_DIR / "sw.js").read_text("utf-8")
        perf_js = (WEB_DIR / "perf_cache.js").read_text("utf-8")
        self.assertIn("_pinyinScriptPromise = null", space_js)
        self.assertIn("pinyin_slug", sw_js)
        self.assertIn('id="sp-claim-unlock-btn"', html)
        self.assertIn("has_beans", space_js)
        self.assertIn("_telemetryHeaders()", perf_js)
        # Coached recipe primary button launches timer/BLE and both canvases plot real timeline timestamps
        coach_js = (WEB_DIR / "coach_viz.js").read_text("utf-8")
        ble_js = (WEB_DIR / "ble_scale.js").read_text("utf-8")
        self.assertIn("launchCoachedTimer", coach_js)
        self.assertIn("_getTimerRecipeTimeline", timer_js)
        self.assertIn("_getTimerRecipeTimeline", ble_js)
        # Bean metadata edit mode stays inside #weight-form and respects read-only spaces
        self.assertIn('id="bean-meta-fields"', html)
        for meta_id in (
            "bean-meta-name",
            "bean-meta-roaster",
            "bean-meta-origin",
            "bean-meta-variety",
            "bean-meta-process",
            "bean-meta-roast-level",
            "bean-meta-notes",
        ):
            self.assertIn(f'id="{meta_id}"', html)
        self.assertIn("bean-meta-edit", beans_js)
        self.assertIn("openBeanSheet(b, 'meta')", beans_js)
        self.assertIn("body.space-readonly .bean-meta-edit", css)
        self.assertNotIn("body.owner-locked .bean-meta-edit", css)

    def test_mobile_params_cascade_hero_rhythm_and_bean_fold_guardrails(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        css = (WEB_DIR / "style.css").read_text("utf-8")
        coach_js = (WEB_DIR / "coach_viz.js").read_text("utf-8")
        beans_js = (WEB_DIR / "beans.js").read_text("utf-8")

        # GitHub link must stay in header
        self.assertIn('id="github-link"', html)

        # Inside @media(max-width:760px), .params-card padding:0 must override .stage-card{padding:14px 13px}
        mobile_start = css.index("@media(max-width:760px){")
        mobile_css = css[mobile_start:]
        stage_pad_pos = mobile_css.index(".stage-card{padding:14px 13px")
        params_pad_pos = mobile_css.index(".stage-card.params-card{padding:0;overflow:hidden}")
        self.assertGreater(
            params_pad_pos, stage_pad_pos,
            ".stage-card.params-card{padding:0} must appear after .stage-card{padding:14px 13px} in mobile media query",
        )

        # Mobile .chart-heading must stay on a single row and .telemetry-band must stay compact side-by-side
        self.assertIn(".chart-heading{flex-wrap:nowrap", mobile_css)
        self.assertIn(".telemetry-band{order:4;grid-template-columns:minmax(0,1fr) auto", mobile_css)

        # Mobile #hero-taste collapses when no taste feedback is active and remains reachable in taster role
        self.assertIn("mobile-collapsed", coach_js)
        self.assertIn(".detail.role-barista .hero-taste.mobile-collapsed{display:none}", mobile_css)
        self.assertIn(".detail.role-taster #hero-taste:not([hidden]){display:grid!important}", mobile_css)

        # Secondary bean card controls fold on mobile while remaining accessible via lightbox, sheet, and recipe toggle
        self.assertIn("bean-recipe-toggle", beans_js)
        self.assertIn("bean-recipe-body", beans_js)
        self.assertIn(".bean-media .media-toggle{display:none}", mobile_css)
        self.assertIn(".bean-recipe:not(.mobile-open) .bean-recipe-body{display:none}", mobile_css)

        # Never use content-visibility:auto on dynamic cards (breaks iOS Safari scroll anchoring on redraw)
        self.assertNotIn("content-visibility", css)
        self.assertIn(".comment-photo{", css)
        self.assertIn("aspect-ratio:4/3", [ln for ln in css.splitlines() if ln.startswith(".comment-photo{")][0])
        self.assertIn("aspect-ratio:4/3", [ln for ln in css.splitlines() if ln.startswith(".comment-guide img{")][0])
        app_js = (WEB_DIR / "app.js").read_text("utf-8")
        self.assertIn("scrollReplyInputIntoView", app_js)
        self.assertIn("dataset.beanId", beans_js)

        # 5D sensory radar & sliders stay directly visible in composer without an extra toggle click
        sensory_js = (WEB_DIR / "sensory_ui.js").read_text("utf-8")
        self.assertNotIn("_sensoryRadarOpen", sensory_js)
        self.assertNotIn("调五维", sensory_js)

    def test_share_poster_replaces_coach_critique_block(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        self.assertNotIn('id="share-link-copy"', html)
        poster_js = (WEB_DIR / "share_poster.js").read_text("utf-8")
        for forbidden in ("Leon 教练点评", "粉床观察："):
            self.assertNotIn(
                forbidden, poster_js,
                f"Brewing critique block string '{forbidden}' must not appear in share_poster.js",
            )
        self.assertIn("风味表现", poster_js)
        for word in BANNED_MODIFIERS:
            self.assertNotIn(word, poster_js, f"Banned modifier '{word}' found in share_poster.js")

    def test_preset_and_recall_strips_are_diff_gated_and_inline_in_headers(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        barista_js = (WEB_DIR / "barista_ux.js").read_text("utf-8")
        app_js = (WEB_DIR / "app.js").read_text("utf-8")

        # #bean-preset-hint sits inline inside .param-bean-head opposite 豆子 (no standalone stacked row)
        bean_head_start = html.index('class="param-bean-head"')
        bean_select_pos = html.index('id="bean-select"')
        bean_head_chunk = html[bean_head_start:bean_select_pos]
        self.assertIn('id="bean-preset-hint"', bean_head_chunk)
        self.assertIn('id="bean-preset-apply"', bean_head_chunk)
        self.assertIn('>套用<', bean_head_chunk)

        # #grind-recall-pills sits inline inside .param-grind-head opposite 研磨度 (not inside .grind-row-shell)
        grind_head_start = html.index('class="param-grind-head"')
        grind_shell_start = html.index('class="grind-row-shell"')
        grind_head_chunk = html[grind_head_start:grind_shell_start]
        self.assertIn('id="grind-recall-pills"', grind_head_chunk)
        grind_shell_chunk = html[grind_shell_start:html.index('id="grind-rail"')]
        self.assertNotIn('id="grind-recall-pills"', grind_shell_chunk)
        self.assertIn('id="grind-history-list"', grind_shell_chunk)

        # barista_ux.js diff-gates preset hint & apply, excludes active brew from both grind lists, and filters recall pills
        self.assertIn("function _getBeanPresetDiff(preset)", barista_js)
        self.assertIn("const diff = _getBeanPresetDiff(preset);", barista_js)
        self.assertIn("const diff = _getBeanPresetDiff(p);", barista_js)
        self.assertIn("if (curId && Number(b.id) === curId) continue;", barista_js)
        self.assertIn("const altPills = pills.filter(g => g !== curVal)", barista_js)

        # app.js live-syncs hints on dose, temp, and grind edits (not just bean)
        self.assertIn("field === 'bean' || field === 'dose' || field === 'temp' || field === 'grind'", app_js)


if __name__ == "__main__":
    unittest.main()
