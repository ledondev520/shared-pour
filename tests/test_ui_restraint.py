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
        # Hero card must appear BEFORE brew-params-card in DOM order
        hero_pos = html.index('class="stage-card hero-card"')
        params_pos = html.index('id="brew-params-card"')
        self.assertLess(hero_pos, params_pos, "Hero card must render before brew-params-card")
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


if __name__ == "__main__":
    unittest.main()
