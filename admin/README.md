# Lite Cowork administrator key utility

This standalone utility is for Lite Cowork administrators who manage the OpenRouter key.
It belongs only in `admin/`; it is not part of the installer or client and
should only be distributed to administrators. It changes no machine-wide
Python configuration. It writes a recovery file when `encrypt` runs and the
DPAPI cache when `provision` runs. Recovery files are ignored by the local
Git rules; keep them with the encrypted key and protect both as credential
material.

## Prerequisites

- Windows 10 or newer, for current-user DPAPI provisioning.
- Python 3.10 or newer.
- The packages in `requirements.txt`: `cryptography` and `argon2-cffi`.
- An interactive terminal. Keys and passwords are read with hidden input; the
  commands do not accept secrets as command-line arguments or piped input.

Install the packages into an administrator-managed Python environment, then
run from the repository root:

```powershell
py -m pip install -r admin/requirements.txt
py admin/encrypt.py encrypt
```

Choose a specific recovery file path with `--out`; it must not already exist:

```powershell
py admin/encrypt.py encrypt --out "C:\secure\lile-key.recovery.json"
```

Without `--out`, the command creates a unique `lile-<random>.recovery.json`
file in the current directory. Creation is exclusive, so an existing file is
never replaced. The file is created with restrictive permissions for the
current user. The script prints only the recovery file path and encrypted key;
the recovery JSON contents are not printed. Keep the recovery file separate
from the encrypted key.

The `encrypt` command prompts for the raw `sk-or-v1-` key and password twice.
Pressing Enter at both password prompts selects the public default `qwer1234`.
The command prints a warning because this default is weak and known to anyone
who reads this documentation; use a custom password where possible. The
client accepts the same default only when its password input is empty and
never retries a failed custom password with the default.

The recovery file contains only `version`, `salt`, `nonce`, and `tag`. The
encrypted `sk-bar-v1-` output contains exactly 64 lowercase hexadecimal
characters after its prefix. The password is never printed or included in
recovery data. The format uses Argon2id (64 MiB, 3 passes, 4 lanes), a fresh 16-byte salt,
AES-256-GCM, a fresh 12-byte nonce, the fixed `sk-bar-v1` additional-authenticated
data value, and a detached 16-byte tag. The ciphertext is 32 bytes, represented
by exactly 64 lowercase hexadecimal characters.

To verify decryption without displaying or storing the raw key, run:

```powershell
py admin/encrypt.py decrypt --recovery "C:\secure\lile-key.recovery.json"
```

Enter the encrypted key and password as hidden input. If `--recovery` is
omitted, the command prompts for its path. The command reports success without
revealing the raw key by default. An administrator can explicitly recover the
raw key into an interactive terminal with `--reveal`:

```powershell
py admin/encrypt.py decrypt --recovery "C:\secure\lile-key.recovery.json" --reveal
```

`--reveal` is refused when stdout is redirected or is not a terminal. A wrong
password or modified/malformed ciphertext or recovery data is rejected. The
script does not retry with the public default.

To decrypt and store the key for the current Windows user, run:

```powershell
py admin/encrypt.py provision "C:\Users\<user>\AppData\Local\Lile" --recovery "C:\secure\lile-key.recovery.json"
```

This writes `openrouter.dpapi` in that app data directory using current-user
DPAPI protection and atomic replacement. The `internal/vault` package reads
that cache through `vault.Load(dir)` and can import ciphertext directly through
`vault.Import(dir, encryptedKey, password, recoveryJSON)`. There is no raw key
fallback. To roll back provisioning, remove `openrouter.dpapi` from the app data
directory; this does not remove the separately stored encrypted key or recovery
JSON.

## Agent-side example

**Caller and request:** A Lite Cowork administrator prepares a synthetic key.

**Invocation:** Run `py admin/encrypt.py encrypt --out <temporary-recovery-file>`,
enter a synthetic key in the required format, and supply a custom password (or
press Enter twice to exercise the public default). Then run
`py admin/encrypt.py provision <temporary-app-data-directory> --recovery
<temporary-recovery-file>` and enter the encrypted key/password.

**Expected result:** The first command prints the ciphertext and recovery file
path; the raw key, password, and recovery JSON contents are absent. Provisioning
writes a DPAPI blob at `openrouter.dpapi`. Independently check it with
`vault.Load(tempDir)`; wrong passwords, tampering, and malformed data must fail
without replacing an existing cache. Run `decrypt --reveal` only when an admin
intentionally needs to see the recovered raw key in the terminal.

To roll back the local Python package install, uninstall the two packages from
the same Python environment. Delete the recovery file and `openrouter.dpapi`
when they are no longer needed; the encrypted key remains a separate item to
manage.
