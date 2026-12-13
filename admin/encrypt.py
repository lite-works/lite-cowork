#!/usr/bin/env python3
"""Administrator-only OpenRouter key encryption and Windows provisioning."""

from __future__ import annotations

import argparse
import ctypes
import getpass
import json
import os
import re
import secrets
import sys
import tempfile
from ctypes import wintypes
from pathlib import Path
from typing import Any

from argon2.low_level import Type, hash_secret_raw
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes


VERSION = "sk-bar-v1"
DEFAULT_PASSWORD = "qwer1234"
_KEY_RE = re.compile(r"\Ask-or-v1-[0-9a-f]{64}\Z")
_CIPHER_RE = re.compile(r"\Ask-bar-v1-([0-9a-f]{64})\Z")
_AAD = VERSION.encode("ascii")
_DPAPI_ENTROPY = b"lile:openrouter:v1"
_ARGON_MEMORY_KIB = 64 * 1024
_ARGON_TIME_COST = 3
_ARGON_PARALLELISM = 4
_KEY_BYTES = 32
_SALT_BYTES = 16
_NONCE_BYTES = 12
_TAG_BYTES = 16


def _effective_password(password: str) -> str:
    if not isinstance(password, str):
        raise ValueError("password must be a string")
    return password if password else DEFAULT_PASSWORD


def _decode_recovery(recovery: dict[str, Any]) -> tuple[bytes, bytes, bytes]:
    if not isinstance(recovery, dict) or set(recovery) != {"version", "salt", "nonce", "tag"}:
        raise ValueError("recovery data must contain exactly version, salt, nonce, and tag")
    if recovery["version"] != VERSION:
        raise ValueError("unsupported recovery data version")
    encoded = (recovery["salt"], recovery["nonce"], recovery["tag"])
    if any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]+", value) for value in encoded):
        raise ValueError("recovery values must use lowercase hexadecimal")
    try:
        salt, nonce, tag = (bytes.fromhex(value) for value in encoded)
    except ValueError as exc:
        raise ValueError("malformed recovery data") from exc
    if len(salt) != _SALT_BYTES or len(nonce) != _NONCE_BYTES or len(tag) != _TAG_BYTES:
        raise ValueError("malformed recovery data lengths")
    return salt, nonce, tag


def encrypt(key: str, password: str) -> tuple[str, dict[str, Any]]:
    """Return an encrypted key and its separate recovery JSON object."""
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise ValueError("key must be sk-or-v1- followed by 64 lowercase hex characters")
    password = _effective_password(password)
    salt = secrets.token_bytes(_SALT_BYTES)
    nonce = secrets.token_bytes(_NONCE_BYTES)
    derived_key = hash_secret_raw(
        secret=password.encode("utf-8"),
        salt=salt,
        time_cost=_ARGON_TIME_COST,
        memory_cost=_ARGON_MEMORY_KIB,
        parallelism=_ARGON_PARALLELISM,
        hash_len=_KEY_BYTES,
        type=Type.ID,
    )
    encryptor = Cipher(algorithms.AES(derived_key), modes.GCM(nonce)).encryptor()
    encryptor.authenticate_additional_data(_AAD)
    ciphertext = encryptor.update(bytes.fromhex(key.removeprefix("sk-or-v1-")))
    ciphertext += encryptor.finalize()
    recovery = {
        "version": VERSION,
        "salt": salt.hex(),
        "nonce": nonce.hex(),
        "tag": encryptor.tag.hex(),
    }
    return f"{VERSION}-{ciphertext.hex()}", recovery


def decrypt(key: str, password: str, recovery: dict[str, Any]) -> str:
    """Decrypt an encrypted key without printing or persisting the result."""
    match = _CIPHER_RE.fullmatch(key) if isinstance(key, str) else None
    if not match:
        raise ValueError("key must be sk-bar-v1- followed by 64 lowercase hex characters")
    salt, nonce, tag = _decode_recovery(recovery)
    derived_key = hash_secret_raw(
        secret=_effective_password(password).encode("utf-8"),
        salt=salt,
        time_cost=_ARGON_TIME_COST,
        memory_cost=_ARGON_MEMORY_KIB,
        parallelism=_ARGON_PARALLELISM,
        hash_len=_KEY_BYTES,
        type=Type.ID,
    )
    decryptor = Cipher(algorithms.AES(derived_key), modes.GCM(nonce, tag)).decryptor()
    decryptor.authenticate_additional_data(_AAD)
    try:
        raw = decryptor.update(bytes.fromhex(match.group(1))) + decryptor.finalize()
    except InvalidTag as exc:
        raise ValueError("decryption failed: password, ciphertext, or recovery data is incorrect") from exc
    recovered = "sk-or-v1-" + raw.hex()
    if not _KEY_RE.fullmatch(recovered):
        raise ValueError("decrypted key is malformed")
    return recovered


class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def _dpapi_protect(data: bytes) -> bytes:
    if os.name != "nt":
        raise OSError("provisioning requires Windows DPAPI")
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    protect = crypt32.CryptProtectData
    protect.argtypes = [
        ctypes.POINTER(_DataBlob), wintypes.LPCWSTR,
        ctypes.POINTER(_DataBlob), ctypes.c_void_p, ctypes.c_void_p,
        wintypes.DWORD, ctypes.POINTER(_DataBlob),
    ]
    protect.restype = wintypes.BOOL
    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p

    input_buffer = ctypes.create_string_buffer(data)
    entropy_buffer = ctypes.create_string_buffer(_DPAPI_ENTROPY)
    input_blob = _DataBlob(len(data), ctypes.cast(input_buffer, ctypes.POINTER(ctypes.c_byte)))
    entropy_blob = _DataBlob(
        len(_DPAPI_ENTROPY), ctypes.cast(entropy_buffer, ctypes.POINTER(ctypes.c_byte))
    )
    output_blob = _DataBlob()
    if not protect(
        ctypes.byref(input_blob), "Lite Cowork OpenRouter credential",
        ctypes.byref(entropy_blob), None, None, 0, ctypes.byref(output_blob),
    ):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(output_blob.pbData, output_blob.cbData)
    finally:
        local_free(output_blob.pbData)


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_name: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", prefix=".openrouter-", suffix=".tmp", dir=path.parent, delete=False
        ) as stream:
            temp_name = stream.name
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, path)
    finally:
        if temp_name and os.path.exists(temp_name):
            os.unlink(temp_name)


def provision(
    dir_path: str | os.PathLike[str],
    key: str,
    password: str,
    recovery: dict[str, Any],
) -> Path:
    """Decrypt, DPAPI-protect, and atomically write the current-user cache."""
    recovered = decrypt(key, password, recovery)
    protected = _dpapi_protect(recovered.encode("ascii"))
    destination = Path(dir_path) / "openrouter.dpapi"
    _atomic_write(destination, protected)
    return destination


def _load_recovery(path: str) -> dict[str, Any]:
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("could not read recovery JSON") from exc
    if not isinstance(value, dict):
        raise ValueError("recovery JSON must be an object")
    return value


def _write_recovery(path: Path, recovery: dict[str, Any]) -> Path:
    """Create a recovery file without replacing an existing file."""
    descriptor = _exclusive_open(path)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            descriptor = -1
            json.dump(recovery, stream, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        if descriptor >= 0:
            os.close(descriptor)
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        raise
    return path


def _exclusive_open(path: Path) -> int:
    if os.name != "nt":
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        return os.open(path, flags, 0o600)

    class SecurityAttributes(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", ctypes.c_void_p),
            ("bInheritHandle", wintypes.BOOL),
        ]

    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    descriptor = ctypes.c_void_p()
    convert = advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW
    convert.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    convert.restype = wintypes.BOOL
    if not convert("D:P(A;;FA;;;OW)", 1, ctypes.byref(descriptor), None):
        raise ctypes.WinError(ctypes.get_last_error())
    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p
    try:
        attributes = SecurityAttributes(
            ctypes.sizeof(SecurityAttributes), descriptor, False
        )
        create_file = kernel32.CreateFileW
        create_file.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
            ctypes.POINTER(SecurityAttributes), wintypes.DWORD, wintypes.DWORD,
            wintypes.HANDLE,
        ]
        create_file.restype = wintypes.HANDLE
        handle = create_file(
            str(path.resolve()), 0x40000000, 0, ctypes.byref(attributes),
            1, 0x80, None,
        )
        invalid_handle = ctypes.c_void_p(-1).value
        if handle == invalid_handle:
            error = ctypes.get_last_error()
            if error in (80, 183):
                raise FileExistsError(error, "recovery file already exists", str(path))
            raise ctypes.WinError(error)
        import msvcrt

        try:
            return msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_BINARY)
        except BaseException:
            kernel32.CloseHandle(handle)
            raise
    finally:
        local_free(descriptor)


def _create_recovery_file(recovery: dict[str, Any], directory: Path | None = None) -> Path:
    directory = directory or Path.cwd()
    for _ in range(10):
        path = directory / f"lile-{secrets.token_hex(8)}.recovery.json"
        try:
            return _write_recovery(path, recovery)
        except FileExistsError:
            continue
    raise FileExistsError("could not find a unique recovery filename")


def _read_admin_inputs(recovery_path: Path | None) -> tuple[str, str, dict[str, Any]]:
    encrypted_key = getpass.getpass("Encrypted sk-bar-v1 key (hidden): ")
    password = getpass.getpass("Encryption password (hidden; press Enter for public default): ")
    if not password:
        print(
            "WARNING: using the public default password qwer1234; anyone who knows it can decrypt the key.",
            file=sys.stderr,
        )
    if recovery_path is None:
        recovery_path = Path(input("Path to separate recovery JSON file: ").strip())
    return encrypted_key, password, _load_recovery(str(recovery_path))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    encrypt_parser = subparsers.add_parser("encrypt", help="encrypt a raw OpenRouter key")
    encrypt_parser.add_argument("--out", type=Path, help="new recovery JSON file path")
    decrypt_parser = subparsers.add_parser("decrypt", help="verify/decrypt without displaying the raw key")
    decrypt_parser.add_argument("--recovery", type=Path, help="recovery JSON file path")
    decrypt_parser.add_argument(
        "--reveal", action="store_true", help="display the recovered key in this interactive terminal"
    )
    provision_parser = subparsers.add_parser("provision", help="write the DPAPI-protected user cache")
    provision_parser.add_argument("directory", help="application data directory")
    provision_parser.add_argument("--recovery", type=Path, help="recovery JSON file path")
    args = parser.parse_args()

    if not sys.stdin.isatty():
        print("Run this command from an interactive terminal so secrets stay hidden.", file=sys.stderr)
        return 2
    if args.command == "decrypt" and args.reveal and not sys.stdout.isatty():
        print("--reveal requires an interactive terminal so the raw key is not redirected or logged.", file=sys.stderr)
        return 2
    try:
        if args.command == "encrypt":
            raw_key = getpass.getpass("Raw OpenRouter key (hidden): ")
            password = getpass.getpass(
                "Encryption password (hidden; press Enter for public default): "
            )
            confirmation = getpass.getpass("Confirm encryption password (hidden): ")
            if password != confirmation:
                raise ValueError("passwords did not match")
            if not password:
                print(
                    "WARNING: using the public default password qwer1234; anyone who knows it can decrypt the key.",
                    file=sys.stderr,
                )
            encrypted_key, recovery = encrypt(raw_key, password)
            recovery_path = (
                _write_recovery(args.out, recovery)
                if args.out is not None
                else _create_recovery_file(recovery)
            )
            print(f"Recovery file: {recovery_path}")
            print("Encrypted key:")
            print(encrypted_key)
            return 0

        encrypted_key, password, recovery = _read_admin_inputs(args.recovery)
        # Decrypt fully before any write. No error path falls back to the default.
        recovered = decrypt(encrypted_key, password, recovery)
        if args.command == "decrypt":
            if args.reveal:
                print("Recovered key (handle securely):")
                print(recovered)
            else:
                del recovered
                print("Decryption verified; the raw key was not displayed or stored.")
            if args.reveal:
                print("Decryption verified; the raw key was displayed in this terminal.")
            return 0
        del recovered
        destination = provision(args.directory, encrypted_key, password, recovery)
        print(f"Provisioned the current-user DPAPI cache at {destination}")
        return 0
    except (EOFError, KeyboardInterrupt):
        print("Cancelled.", file=sys.stderr)
        return 2
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
