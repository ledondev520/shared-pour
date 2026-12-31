"""Guardrails enforcing Shared Pour's minimalist UI copy & single-focus layout budget."""
import re
import unittest
from pathlib import Path

WEB_DIR = Path(__file__).resolve().parents[1] / "server" / "web"
BANNED_MODIFIERS = ("一键", "立即", "点击查看", "马上", "点击此处")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
BUTTON_VAR_RE = re.compile(r"(?:^btn$|btn$|btnlbl$|button$|buttonlbl$)", re.I)


def _active_web_js_files():
    return sorted(p for p in WEB_DIR.glob("*.js") if p.name != "sw.js")


def _collect_button_dom_ids(html: str) -> set[str]:
    ids = set()
    for m in re.finditer(r"<button\b([^>]*)>(.*?)</button>", html, re.S):
        attrs, inner = m.group(1), m.group(2)
        for idm in re.finditer(r'id="([^"]+)"', attrs + " " + inner):
            ids.add(idm.group(1))
    return ids


def _skip_js_string(src: str, idx: int) -> int:
    quote = src[idx]
    i = idx + 1
    n = len(src)
    while i < n:
        ch = src[i]
        if ch == "\\":
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and src[i + 1] == "{":
            i += 2
            depth = 1
            while i < n and depth > 0:
                c = src[i]
                if c in ("'", '"', "`"):
                    i = _skip_js_string(src, i)
                    continue
                if c == "{":
                    depth += 1
                elif c == "}":
                    depth -= 1
                i += 1
            continue
        if ch == quote:
            return i + 1
        i += 1
    return n


def _split_call_args(src: str, open_paren_idx: int) -> list[str]:
    args = []
    n = len(src)
    i = open_paren_idx + 1
    start = i
    depth_paren = 1
    depth_brace = 0
    depth_bracket = 0
    while i < n and depth_paren > 0:
        ch = src[i]
        if ch in ("'", '"', "`"):
            i = _skip_js_string(src, i)
            continue
        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren -= 1
            if depth_paren == 0:
                arg = src[start:i].strip()
                if arg:
                    args.append(arg)
                break
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace -= 1
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket -= 1
        elif ch == "," and depth_paren == 1 and depth_brace == 0 and depth_bracket == 0:
            args.append(src[start:i].strip())
            start = i + 1
        i += 1
    return args


def _extract_balanced_block(src: str, open_idx: int, open_ch: str, close_ch: str) -> str:
    n = len(src)
    i = open_idx + 1
    depth = 1
    while i < n and depth > 0:
        ch = src[i]
        if ch in ("'", '"', "`"):
            i = _skip_js_string(src, i)
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
        i += 1
    return src[open_idx:i]


def _extract_js_expr_until(src: str, start_idx: int, stop_chars: str) -> str:
    n = len(src)
    i = start_idx
    depth_paren = 0
    depth_brace = 0
    depth_bracket = 0
    while i < n:
        ch = src[i]
        if ch in ("'", '"', "`"):
            i = _skip_js_string(src, i)
            continue
        if depth_paren == 0 and depth_brace == 0 and depth_bracket == 0 and ch in stop_chars:
            break
        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            if depth_paren == 0:
                break
            depth_paren -= 1
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            if depth_brace == 0:
                break
            depth_brace -= 1
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            if depth_bracket == 0:
                break
            depth_bracket -= 1
        i += 1
    return src[start_idx:i].strip()


def _iter_static_string_literals(expr: str):
    """Yield static text from JS string/template literals with ${...} interpolations stripped."""
    n = len(expr)
    i = 0
    while i < n:
        ch = expr[i]
        if ch in ("'", '"'):
            quote = ch
            i += 1
            buf = []
            while i < n:
                c = expr[i]
                if c == "\\" and i + 1 < n:
                    buf.append(expr[i + 1])
                    i += 2
                    continue
                if c == quote:
                    i += 1
                    break
                buf.append(c)
                i += 1
            yield "".join(buf)
        elif ch == "`":
            i += 1
            buf = []
            while i < n:
                c = expr[i]
                if c == "\\" and i + 1 < n:
                    buf.append(expr[i + 1])
                    i += 2
                    continue
                if c == "$" and i + 1 < n and expr[i + 1] == "{":
                    i += 2
                    depth = 1
                    while i < n and depth > 0:
                        ic = expr[i]
                        if ic in ("'", '"', "`"):
                            i = _skip_js_string(expr, i)
                            continue
                        if ic == "{":
                            depth += 1
                        elif ic == "}":
                            depth -= 1
                        i += 1
                    continue
                if c == "`":
                    i += 1
                    break
                buf.append(c)
                i += 1
            yield "".join(buf)
        else:
            i += 1


class UIRestraintTests(unittest.TestCase):
    def test_no_banned_modifiers_in_web_chrome(self):
        targets = [WEB_DIR / "index.html", *_active_web_js_files()]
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
        self.assertIn("_reconcileFinishStages", timer_js)
        self.assertNotIn("s.end_s <= durS + 1.5", timer_js)
        self.assertIn("_syncFinishInputsFromStages", timer_js)
        self.assertIn("_onFinishInputsChanged", timer_js)
        fin_card_chunk = html[html.index('id="tm-finish-card"'):html.index('id="tm-stage-ctrl"')]
        self.assertIn('id="tm-curve-toggle"', fin_card_chunk)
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
        sensory_js = (WEB_DIR / "sensory_ui.js").read_text("utf-8")
        for forbidden in ("Leon 教练点评", "粉床观察："):
            self.assertNotIn(
                forbidden, poster_js,
                f"Brewing critique block string '{forbidden}' must not appear in share_poster.js",
            )
        self.assertIn("风味表现", poster_js)
        self.assertIn("虚线为建议轨迹", poster_js)
        self.assertIn("五维风味雷达", sensory_js)
        for word in BANNED_MODIFIERS:
            self.assertNotIn(word, poster_js, f"Banned modifier '{word}' found in share_poster.js")

    def test_grind_rail_preserves_five_sugar_svg_swatches(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        rail_start = html.index('id="grind-rail"')
        ref_end = html.index('id="grind-ref-note"', rail_start)
        chunk = html[rail_start:ref_end]
        for grade in ("极细", "偏细", "中细", "偏粗", "粗"):
            self.assertIn(f'data-grind="{grade}"', chunk)
        self.assertEqual(chunk.count('class="grind-swatch"'), 5)
        self.assertIn('class="grind-step-btn is-sugar-ref"', chunk)
        self.assertIn('id="grind-ref-bar"', chunk)
        for ref_lbl in ("细盐", "白砂糖", "粗海盐"):
            self.assertIn(ref_lbl, chunk)

    def test_dynamic_js_buttons_stay_within_four_cjk_chars(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        button_ids = _collect_button_dom_ids(html)
        violations = []

        def check_expr(path: Path, src: str, offset: int, expr: str):
            lineno = src.count("\n", 0, offset) + 1
            for literal in _iter_static_string_literals(expr):
                cjk_count = len(CJK_RE.findall(literal))
                if cjk_count > 4:
                    violations.append(
                        f"{path.name}:{lineno} dynamic button copy '{literal}' "
                        f"({cjk_count} CJK chars) exceeds 4-char minimalist budget"
                    )

        for path in _active_web_js_files():
            src = path.read_text("utf-8")

            # 1. element('button', classExpr, labelExpr)
            for m in re.finditer(r"\belement\(\s*['\"]button['\"]\s*,", src):
                open_paren = src.index("(", m.start())
                args = _split_call_args(src, open_paren)
                if len(args) >= 3:
                    check_expr(path, src, m.start(), args[2])

            # 2. Lightbox action label: entries inside openLightbox / openPairLightbox
            for m in re.finditer(r"\bfunction\s+openLightbox\b[^{]*\{", src):
                block_start = m.end() - 1
                block = _extract_balanced_block(src, block_start, "{", "}")
                for lm in re.finditer(r"\blabel\s*:", block):
                    expr = _extract_js_expr_until(block, lm.end(), ",}\n")
                    check_expr(path, src, block_start + lm.start(), expr)

            for m in re.finditer(r"(?<!function\s)\bopenPairLightbox\s*\(", src):
                open_paren = m.end() - 1
                call_src = _extract_balanced_block(src, open_paren, "(", ")")
                for lm in re.finditer(r"\b(?:label|toAlt|toMain)\s*:", call_src):
                    expr = _extract_js_expr_until(call_src, lm.end(), ",}\n")
                    check_expr(path, src, open_paren + lm.start(), expr)

            # 3. setHeroPrimary(labelExpr, ...)
            for m in re.finditer(r"(?<!function\s)\bsetHeroPrimary\s*\(", src):
                open_paren = m.end() - 1
                args = _split_call_args(src, open_paren)
                if args:
                    check_expr(path, src, m.start(), args[0])

            # 4. Button .textContent = <expr> assignments
            for m in re.finditer(r"\$\(\s*['\"]([^'\"]+)['\"]\s*\)\.textContent\s*=(?!=)", src):
                if m.group(1) in button_ids:
                    expr = _extract_js_expr_until(src, m.end(), ";}\n")
                    check_expr(path, src, m.start(), expr)

            for m in re.finditer(r"\b([A-Za-z_$][\w$]*)\.textContent\s*=(?!=)", src):
                if BUTTON_VAR_RE.search(m.group(1)):
                    expr = _extract_js_expr_until(src, m.end(), ";}\n")
                    check_expr(path, src, m.start(), expr)

        self.assertEqual(violations, [], "\n".join(violations))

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

    def test_no_empty_src_assignment_in_web_js(self):
        empty_src_re = re.compile(
            r"\.src\s*=\s*(?:''|\"\"|``)|"
            r"\bsetAttribute\s*\(\s*['\"]src['\"]\s*,\s*(?:''|\"\"|``)\s*\)"
        )
        violations = []
        for path in _active_web_js_files():
            src = path.read_text("utf-8")
            for m in empty_src_re.finditer(src):
                lineno = src.count("\n", 0, m.start()) + 1
                violations.append(f"{path.name}:{lineno} assigns empty src: {m.group(0)}")
        self.assertEqual(violations, [], "\n".join(violations))

        latte_js = (WEB_DIR / "latte.js").read_text("utf-8")
        m = re.search(r"\bfunction\s+closeLatteSheet\s*\([^)]*\)\s*\{", latte_js)
        self.assertIsNotNone(m, "closeLatteSheet() not found in latte.js")
        block = _extract_balanced_block(latte_js, m.end() - 1, "{", "}")
        self.assertIn("removeAttribute('src')", block)
        self.assertIsNone(empty_src_re.search(block))

    def test_mobile_timer_ring_and_finish_header_restraint(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        css = (WEB_DIR / "style.css").read_text("utf-8")
        timer_js = (WEB_DIR / "brew_timer.js").read_text("utf-8")

        # .tm-curve-toggle must never wrap vertically on 390px screens
        curve_toggle_lines = [ln for ln in css.splitlines() if ln.startswith(".tm-curve-toggle{")]
        self.assertEqual(len(curve_toggle_lines), 1)
        self.assertIn("white-space:nowrap", curve_toggle_lines[0])
        self.assertIn("flex-shrink:0", curve_toggle_lines[0])

        # .tm-phase-label stays comfortably inside the 164px ring track
        phase_label_lines = [ln for ln in css.splitlines() if ln.startswith(".tm-phase-label{")]
        self.assertEqual(len(phase_label_lines), 1)
        self.assertIn("max-width:112px", phase_label_lines[0])

        # Ring card has id="tm-ring-card" and is hidden during finish confirmation
        self.assertIn('<div id="tm-ring-card" class="tm-ring-card">', html)
        m = re.search(r"\bfunction\s+_syncTimerControls\s*\([^)]*\)\s*\{", timer_js)
        self.assertIsNotNone(m, "_syncTimerControls() not found in brew_timer.js")
        sync_block = _extract_balanced_block(timer_js, m.end() - 1, "{", "}")
        self.assertIn("$('tm-ring-card').hidden = timerFinishing", sync_block)

        # Finish header title and hint remain concise
        fin_card_chunk = html[html.index('id="tm-finish-card"'):html.index('id="tm-stage-ctrl"')]
        self.assertIn('<span class="tm-stage-lbl">确认总量与时长</span>', fin_card_chunk)
        self.assertIn('<span id="tm-fin-hint" class="tm-stage-suggest">可微调</span>', fin_card_chunk)
        self.assertIn("'已按参考预填'", timer_js)
        self.assertIn("`已含 ${timerStages.length} 段`", timer_js)
        self.assertIn("'可微调'", timer_js)
        self.assertNotIn("不足 15 秒，已按参考时长预填可改", timer_js)

        # Ring phase labels remain concise so they do not clip against the dashed ring
        self.assertIn("`参考 ${_fmtClock(targetS * 1000)}`", timer_js)
        self.assertIn("'冲完点收杯'", timer_js)
        self.assertIn("`已记 ${timerStages.length} 段`", timer_js)
        self.assertIn("'已暂停'", timer_js)
        self.assertNotIn("冲完直接收杯", timer_js)
        self.assertNotIn("点圆环可暂停", timer_js)
        self.assertNotIn("点圆环继续", timer_js)

    def test_idle_direct_log_footer_button_and_finish_card_flow(self):
        html = (WEB_DIR / "index.html").read_text("utf-8")
        timer_js = (WEB_DIR / "brew_timer.js").read_text("utf-8")

        # Keep only 2 timer mode tabs (计时 and 蓝牙秤)
        tabs_start = html.index('class="tm-mode-tabs"')
        tabs_end = html.index('</div>', tabs_start)
        tabs_chunk = html[tabs_start:tabs_end]
        self.assertIn('id="tm-tab-live"', tabs_chunk)
        self.assertIn('id="tm-tab-ble"', tabs_chunk)
        self.assertNotIn('id="tm-tab-quick"', tabs_chunk)

        # Idle sticky footer keeps #tm-start-btn as single primary button and adds secondary #tm-direct-log-btn (已冲好)
        footer_start = html.index('id="tm-sticky-footer"')
        footer_end = html.index('id="space-claim-backdrop"', footer_start)
        footer_chunk = html[footer_start:footer_end]
        self.assertIn('<button id="tm-start-btn" class="primary tm-main-btn" type="button">开始计时</button>', footer_chunk)
        self.assertIn('<button id="tm-direct-log-btn" class="quiet-btn tm-stage-sec-btn" type="button">已冲好</button>', footer_chunk)

        # Wire direct-log button to _enterFinishConfirm, hide ring card in finish confirm, toggle resume label & hint, and send source='manual' when elapsed is 0
        self.assertIn("$('tm-direct-log-btn')?.addEventListener('click', _enterFinishConfirm);", timer_js)
        self.assertIn("$('tm-ring-card').hidden = timerFinishing;", timer_js)
        self.assertIn("if ($('tm-direct-log-btn')) $('tm-direct-log-btn').hidden = started || timerFinishing;", timer_js)
        self.assertIn("$('tm-resume-btn').textContent = timerElapsedMs > 0 ? '继续计时' : '开始计时';", timer_js)
        self.assertIn("rawDurS === 0", timer_js)
        self.assertIn("'已按参考预填'", timer_js)
        self.assertIn("source: timerElapsedMs > 0 ? 'web_timer' : 'manual'", timer_js)

    def test_ios_pagehide_abort_and_localized_sync_retry(self):
        app_js = (WEB_DIR / "app.js").read_text("utf-8")
        perf_js = (WEB_DIR / "perf_cache.js").read_text("utf-8")

        # app.js aborts active polls on pagehide and resets unloading flag on pageshow/visible
        self.assertIn("window.addEventListener('pagehide'", app_js)
        self.assertIn("_pageUnloading = true", app_js)
        self.assertIn("_pageUnloading = false", app_js)

        # perf_cache.js suppresses suspending telemetry, retries 1st transient sync error silently, and localizes copy
        self.assertIn("function _isPageSuspending()", perf_js)
        self.assertIn("function _formatNetworkError(error)", perf_js)
        self.assertIn("suppressNetworkReport: true", perf_js)
        self.assertIn("_syncFailStreak === 1", perf_js)
        self.assertIn("网络暂时中断，稍后自动重试", perf_js)
        self.assertIn("_formatNetworkError(error)", perf_js)

    def test_direct_log_syncs_drawer_edits_and_collapses_mobile_curve(self):
        timer_js = (WEB_DIR / "brew_timer.js").read_text("utf-8")

        # Direct-log finish card tracks manual overrides and syncs drawer edits
        self.assertIn("let timerFinishWaterDirty = false;", timer_js)
        self.assertIn("let timerFinishTimeDirty = false;", timer_js)
        self.assertIn("function _syncDirectLogFinishFromDrawer(", timer_js)
        self.assertIn("_syncDirectLogFinishFromDrawer({resetDirty: Boolean(forceOverride)});", timer_js)
        self.assertIn("_syncDirectLogFinishFromDrawer();", timer_js)

        # Mobile live curve collapses cleanly across timer transitions without new chrome
        for fn in ("_startOrResumeTimer", "_resetTimerState", "setTimerMode", "closeBrewTimerSheet"):
            m = re.search(rf"\bfunction\s+{fn}\s*\([^)]*\)\s*\{{", timer_js)
            self.assertIsNotNone(m, f"{fn}() not found in brew_timer.js")
            block = _extract_balanced_block(timer_js, m.end() - 1, "{", "}")
            self.assertIn("_setMobileLiveCurve(false)", block, f"{fn}() must reset mobile curve pane")
        self.assertIn("if (window.innerWidth < 760) _setMobileLiveCurve(selectedCurveIdx >= 0);", timer_js)


if __name__ == "__main__":
    unittest.main()
