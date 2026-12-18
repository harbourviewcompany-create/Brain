"""Verify and preserve an independently downloaded historical backup.

No SQL execution, database connection, extraction to a filesystem tree,
or upload. Stream compressed backups to EOF to verify gzip integrity.
A checksum proves byte identity, not completeness or source authority.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

CHUNK = 1024 * 1024
MAX_COMPRESSED = 2 * 1024**3
MAX_EXPANDED = 8 * 1024**3


class BackupError(ValueError):
    pass


def verify(path: Path, *, max_compressed=MAX_COMPRESSED, max_expanded=MAX_EXPANDED):
    """Use one file descriptor for hashing and gzip validation."""
    with path.open("rb") as source:
        before = os.fstat(source.fileno())
        if before.st_size <= 0 or before.st_size > max_compressed:
            raise BackupError("archive_size_out_of_bounds")
        digest = hashlib.sha256()
        raw_bytes = 0
        while chunk := source.read(CHUNK):
            raw_bytes += len(chunk)
            if raw_bytes > max_compressed:
                raise BackupError("archive_size_out_of_bounds")
            digest.update(chunk)
        source.seek(0)
        expanded = hashlib.sha256()
        expanded_bytes = 0
        prefix = b""
        with gzip.GzipFile(fileobj=source, mode="rb") as stream:
            while chunk := stream.read(CHUNK):
                if not prefix:
                    prefix = chunk[:65536]
                expanded_bytes += len(chunk)
                if expanded_bytes > max_expanded:
                    raise BackupError("expanded_size_limit")
                expanded.update(chunk)
        after = os.fstat(source.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_size, after.st_mtime_ns, after.st_ctime_ns
        ) or before.st_size != raw_bytes:
            raise BackupError("source_changed")
    if not expanded_bytes:
        raise BackupError("empty_expanded_archive")
    if prefix.startswith(b"PGDMP"):
        kind = "postgres_custom_candidate"
    elif b"PostgreSQL database dump" in prefix:
        kind = "postgres_plain_sql_candidate"
    else:
        kind = "unrecognized_gzip_content"
    return {"compressed_bytes": raw_bytes, "compressed_sha256": digest.hexdigest(),
            "expanded_bytes": expanded_bytes, "expanded_sha256": expanded.hexdigest(),
            "format_hint": kind, "gzip_integrity_verified": True,
            "database_restore_verified": False, "source_authority_verified": False,
            "release_verdict": "HOLD"}


def preserve(source: Path, destination: Path, *, max_compressed=MAX_COMPRESSED, max_expanded=MAX_EXPANDED):
    """Stage privately, verify the same bytes, then publish without overwrite."""
    first = verify(source, max_compressed=max_compressed, max_expanded=max_expanded)
    fd, temporary = tempfile.mkstemp(prefix=".brain-backup-", dir=destination.parent)
    try:
        digest = hashlib.sha256()
        total = 0
        with os.fdopen(fd, "wb") as target, source.open("rb") as original:
            while chunk := original.read(CHUNK):
                total += len(chunk)
                if total > max_compressed:
                    raise BackupError("archive_size_out_of_bounds")
                target.write(chunk)
                digest.update(chunk)
            target.flush()
            os.fsync(target.fileno())
        if total != first["compressed_bytes"] or digest.hexdigest() != first["compressed_sha256"]:
            raise BackupError("source_changed_during_copy")
        second = verify(Path(temporary), max_compressed=max_compressed, max_expanded=max_expanded)
        if first != second:
            raise BackupError("preserved_copy_mismatch")
        # Hard link is atomic no-replace; unsupported filesystems fail closed.
        os.link(temporary, destination)
        return second
    finally:
        os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--preserve-as", type=Path, required=True)
    args = parser.parse_args()
    try:
        result = preserve(args.source, args.preserve_as)
    except (OSError, EOFError, BackupError, ValueError):
        print("backup_intake_failed; no database restored", file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
