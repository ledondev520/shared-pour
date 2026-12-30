import unittest

from scripts.stitch_auto_dispatch import evaluate_candidate, pick_next_candidate


class StitchAutoDispatchTests(unittest.TestCase):
    def _mk_insight(self, iid: str, title: str, priority: str = "P2", state: str = "ACTIVE", loop: str = "Tc-vm7Fatbs", created: str = "2026-12-30T08:00:00Z"):
        return {
            "id": iid,
            "title": title,
            "description": title,
            "state": state,
            "priority": priority,
            "goals": [f"workspaces/ws/goals/{loop}"],
            "createTime": created,
        }

    def _mk_solution(self, sid: str, iid: str, title: str, spec_md: str, rank: int = 1, risk: str = "Low", scope: str = "Small"):
        return {
            "id": sid,
            "title": title,
            "insights": [{"id": iid}],
            "solutionSetInfo": {"recommendedRank": rank},
            "comparisonData": {"risk": risk, "scope": scope},
            "spec": {"summary": title, "specMarkdown": spec_md},
        }

    def test_blocks_redlines_and_protected_files(self):
        ins_grind = self._mk_insight("i1", "Desktop grind rail uses passive swatches")
        sol_grind = self._mk_solution("s1", "i1", "Scrubber", "Replaces the five static grind swatches in server/web/index.html")
        ok, reason = evaluate_candidate(ins_grind, sol_grind, recently_dispatched=set())
        self.assertFalse(ok)
        self.assertIn("redline_match", reason)

        ins_core = self._mk_insight("i2", "Adjust auth spaces")
        sol_core = self._mk_solution("s2", "i2", "Edit spaces", "Update server/spaces.py to enforce owner lock")
        ok2, reason2 = evaluate_candidate(ins_core, sol_core, recently_dispatched=set())
        self.assertFalse(ok2)
        self.assertIn("protected_path:server/spaces.py", reason2)

        ins_ro = self._mk_insight("i3", "Main Bar guests silently mutate the bean catalog")
        sol_ro = self._mk_solution("s3", "i3", "Make Main Bar bean catalog strictly read-only", "Edit server/web/beans.js")
        ok3, _ = evaluate_candidate(ins_ro, sol_ro, recently_dispatched=set())
        self.assertFalse(ok3)

    def test_picks_highest_priority_safe_candidate_and_skips_dispatched(self):
        i_p2 = self._mk_insight("p2a", "Minor copy polish", priority="P2")
        s_p2 = self._mk_solution("sp2", "p2a", "Polish copy", "Touch server/web/app.js")
        i_p1 = self._mk_insight("p1a", "Fix mobile timer header", priority="P1")
        s_p1 = self._mk_solution("sp1", "p1a", "Fix header", "Touch server/web/brew_timer.js and server/web/style.css")

        best_i, best_s, _ = pick_next_candidate([i_p2, i_p1], [s_p2, s_p1], recently_dispatched=set())
        self.assertEqual(best_i["id"], "p1a")
        self.assertEqual(best_s["id"], "sp1")

        # Once p1a is in recently_dispatched, picks p2a next
        best_i2, _, _ = pick_next_candidate([i_p2, i_p1], [s_p2, s_p1], recently_dispatched={"p1a"})
        self.assertEqual(best_i2["id"], "p2a")

    def test_blocks_high_risk_and_large_scope(self):
        ins = self._mk_insight("i9", "Rewrite dashboard")
        sol_big = self._mk_solution("s9", "i9", "Two-pane workbench", "Edit server/web/beans.js", scope="Large")
        ok, reason = evaluate_candidate(ins, sol_big, recently_dispatched=set())
        self.assertFalse(ok)
        self.assertIn("large_scope", reason)


if __name__ == "__main__":
    unittest.main()
