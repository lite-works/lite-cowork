import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import production_proof_common


class StagingSourceTests(unittest.TestCase):
    def test_missing_origin_staging_does_not_fall_back_to_local_head(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            (repo_root / ".git").mkdir()
            missing_origin = subprocess.CompletedProcess([], 128, "", "missing ref")
            valid_head = subprocess.CompletedProcess([], 0, "a" * 40 + "\n", "")

            with patch.object(
                production_proof_common.subprocess,
                "run",
                side_effect=[missing_origin, valid_head],
            ) as git_run:
                with self.assertRaisesRegex(ValueError, "origin/staging"):
                    production_proof_common.resolve_staging_sha(repo_root, None)

            git_run.assert_called_once()
            self.assertIn("origin/staging", git_run.call_args.args[0][-1])

    def test_explicit_commit_sha_still_resolves(self):
        requested = "B" * 40
        expected = requested.lower()
        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            (repo_root / ".git").mkdir()
            resolved = subprocess.CompletedProcess([], 0, expected + "\n", "")

            with patch.object(
                production_proof_common.subprocess,
                "run",
                return_value=resolved,
            ) as git_run:
                self.assertEqual(
                    production_proof_common.resolve_staging_sha(repo_root, requested),
                    expected,
                )

            git_run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
