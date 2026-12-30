import unittest

from scripts.stitch_pr_gate import evaluate_pr_gate


class StitchPrGateTests(unittest.TestCase):
    def test_allows_small_safe_stitch_ui_pr(self):
        res = evaluate_pr_gate(
            branch="stitch/timer-recall-jm1",
            is_fork=False,
            is_draft=False,
            changed_files=["server/web/brew_timer.js", "server/web/style.css", "tests/test_ui_restraint.py"],
            total_changed_lines=140,
            base_restraint_src="def test_a(self):\n  pass\ndef test_b(self):\n  pass\n",
            head_restraint_src="def test_a(self):\n  pass\ndef test_b(self):\n  pass\ndef test_c(self):\n  pass\n",
        )
        self.assertTrue(res["allowed"], res)

    def test_blocks_protected_core_and_workflow_files(self):
        for bad in (".github/workflows/ci.yml", "server/spaces.py", "server/store.py", "firmware/main.ino", "scripts/stitch_pr_gate.py"):
            res = evaluate_pr_gate(
                branch="stitch/touch-core",
                is_fork=False,
                is_draft=False,
                changed_files=[bad],
                total_changed_lines=12,
            )
            self.assertFalse(res["allowed"], f"Should block {bad}")

    def test_blocks_removing_existing_restraint_tests(self):
        res = evaluate_pr_gate(
            branch="stitch/weaken-tests",
            is_fork=False,
            is_draft=False,
            changed_files=["tests/test_ui_restraint.py"],
            total_changed_lines=20,
            base_restraint_src="def test_grind_rail_preserves_five_sugar_svg_swatches(self):\n  pass\n",
            head_restraint_src="def test_something_else(self):\n  pass\n",
        )
        self.assertFalse(res["allowed"])
        self.assertTrue(any("删除了既有红线守卫单测" in r for r in res["reasons"]))

    def test_blocks_destructive_sql_and_oversized_prs(self):
        res_sql = evaluate_pr_gate(
            branch="stitch/db-change",
            is_fork=False,
            is_draft=False,
            changed_files=["server/beans.py"],
            total_changed_lines=15,
            added_server_py_lines=['conn.execute("DROP TABLE beans")'],
        )
        self.assertFalse(res_sql["allowed"])

        res_big = evaluate_pr_gate(
            branch="stitch/giant-rewrite",
            is_fork=False,
            is_draft=False,
            changed_files=["server/web/app.js"],
            total_changed_lines=950,
        )
        self.assertFalse(res_big["allowed"])

    def test_blocks_non_stitch_branch_or_fork(self):
        self.assertFalse(
            evaluate_pr_gate(
                branch="feature/manual",
                is_fork=False,
                is_draft=False,
                changed_files=["server/web/app.js"],
                total_changed_lines=10,
            )["allowed"]
        )
        self.assertFalse(
            evaluate_pr_gate(
                branch="stitch/from-fork",
                is_fork=True,
                is_draft=False,
                changed_files=["server/web/app.js"],
                total_changed_lines=10,
            )["allowed"]
        )


if __name__ == "__main__":
    unittest.main()
