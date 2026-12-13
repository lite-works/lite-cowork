import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import encrypt


TEST_KEY = "sk-or-v1-" + "a" * 64


class EncryptionTests(unittest.TestCase):
    def test_empty_and_explicit_default_password_interoperate(self):
        encrypted, recovery = encrypt.encrypt(TEST_KEY, "")
        self.assertEqual(encrypt.decrypt(encrypted, "qwer1234", recovery), TEST_KEY)

        encrypted, recovery = encrypt.encrypt(TEST_KEY, "qwer1234")
        self.assertEqual(encrypt.decrypt(encrypted, "", recovery), TEST_KEY)

    def test_wrong_password_and_tampering_reject(self):
        encrypted, recovery = encrypt.encrypt(TEST_KEY, "custom test password")
        with self.assertRaisesRegex(ValueError, "decryption failed"):
            encrypt.decrypt(encrypted, "wrong password", recovery)

        altered = encrypted[:-1] + ("0" if encrypted[-1] != "0" else "1")
        with self.assertRaisesRegex(ValueError, "decryption failed"):
            encrypt.decrypt(altered, "custom test password", recovery)

        altered_recovery = dict(recovery, tag="00" * 16)
        with self.assertRaisesRegex(ValueError, "decryption failed"):
            encrypt.decrypt(encrypted, "custom test password", altered_recovery)

    def test_recovery_file_creation_is_exclusive(self):
        recovery = {"version": "sk-bar-v1", "salt": "00" * 16, "nonce": "00" * 12, "tag": "00" * 16}
        with tempfile.TemporaryDirectory() as temp_dir:
            output = Path(temp_dir) / "portable.recovery.json"
            encrypt._write_recovery(output, recovery)
            self.assertEqual(json.loads(output.read_text(encoding="utf-8")), recovery)
            with self.assertRaises(FileExistsError):
                encrypt._write_recovery(output, recovery)
            self.assertEqual(json.loads(output.read_text(encoding="utf-8")), recovery)
            if os.name != "nt":
                self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)

            automatic = encrypt._create_recovery_file(recovery, Path(temp_dir))
            self.assertRegex(automatic.name, r"\Alile-[0-9a-f]{16}\.recovery\.json\Z")
            self.assertNotEqual(automatic, output)

    def test_reveal_requires_terminal_and_is_opt_in(self):
        encrypted, recovery = encrypt.encrypt(TEST_KEY, "custom test password")
        with tempfile.TemporaryDirectory() as temp_dir:
            recovery_path = Path(temp_dir) / "key.recovery.json"
            recovery_path.write_text(json.dumps(recovery), encoding="utf-8")

            class TerminalOutput(io.StringIO):
                def isatty(self):
                    return True

            terminal = TerminalOutput()
            with (
                mock.patch("sys.argv", ["encrypt.py", "decrypt", "--recovery", str(recovery_path)]),
                mock.patch.object(encrypt.sys.stdin, "isatty", return_value=True),
                mock.patch.object(encrypt.getpass, "getpass", side_effect=[encrypted, "custom test password"]),
                mock.patch.object(encrypt.sys, "stdout", terminal),
            ):
                self.assertEqual(encrypt.main(), 0)
            self.assertNotIn(TEST_KEY, terminal.getvalue())

            terminal = TerminalOutput()
            with (
                mock.patch("sys.argv", ["encrypt.py", "decrypt", "--recovery", str(recovery_path), "--reveal"]),
                mock.patch.object(encrypt.sys.stdin, "isatty", return_value=True),
                mock.patch.object(encrypt.getpass, "getpass", side_effect=[encrypted, "custom test password"]),
                mock.patch.object(encrypt.sys, "stdout", terminal),
            ):
                self.assertEqual(encrypt.main(), 0)
            self.assertIn(TEST_KEY, terminal.getvalue())

            redirected = io.StringIO()
            with (
                mock.patch("sys.argv", ["encrypt.py", "decrypt", "--recovery", str(recovery_path), "--reveal"]),
                mock.patch.object(encrypt.sys.stdin, "isatty", return_value=True),
                mock.patch.object(encrypt.getpass, "getpass") as getpass_mock,
                mock.patch.object(encrypt.sys, "stdout", redirected),
                mock.patch.object(encrypt.sys, "stderr", io.StringIO()),
            ):
                self.assertEqual(encrypt.main(), 2)
            getpass_mock.assert_not_called()

    def test_encrypt_cli_writes_recovery_file_and_prints_no_recovery_json(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "selected.recovery.json"

            class TerminalOutput(io.StringIO):
                def isatty(self):
                    return True

            terminal = TerminalOutput()
            with (
                mock.patch("sys.argv", ["encrypt.py", "encrypt", "--out", str(output_path)]),
                mock.patch.object(encrypt.sys, "stdin", mock.Mock(isatty=lambda: True)),
                mock.patch.object(
                    encrypt.getpass,
                    "getpass",
                    side_effect=[TEST_KEY, "custom test password", "custom test password"],
                ),
                mock.patch.object(encrypt.sys, "stdout", terminal),
            ):
                self.assertEqual(encrypt.main(), 0)
            printed = terminal.getvalue()
            self.assertIn(str(output_path), printed)
            self.assertRegex(printed, r"sk-bar-v1-[0-9a-f]{64}")
            self.assertNotIn(TEST_KEY, printed)
            self.assertNotIn("custom test password", printed)
            self.assertNotIn('"version"', printed)
            self.assertEqual(json.loads(output_path.read_text(encoding="utf-8"))["version"], "sk-bar-v1")

    @unittest.skipUnless(encrypt.os.name == "nt", "current-user DPAPI is Windows-only")
    def test_failed_provision_does_not_replace_existing_cache(self):
        encrypted, recovery = encrypt.encrypt(TEST_KEY, "custom test password")
        with tempfile.TemporaryDirectory() as temp_dir:
            cache = encrypt.provision(temp_dir, encrypted, "custom test password", recovery)
            before = Path(cache).read_bytes()
            with self.assertRaisesRegex(ValueError, "decryption failed"):
                encrypt.provision(temp_dir, encrypted, "wrong password", recovery)
            self.assertEqual(Path(cache).read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
