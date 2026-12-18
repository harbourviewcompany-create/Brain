import gzip

import pytest

from tools.verify_historical_backup import BackupError, preserve, verify


def test_copy_hashes_and_no_overwrite(tmp_path):
    raw = b"-- PostgreSQL database dump\nCREATE TABLE fixture(id integer);"
    source, target = tmp_path / "source.gz", tmp_path / "preserved.gz"
    source.write_bytes(gzip.compress(raw))
    result = preserve(source, target)
    assert result["format_hint"] == "postgres_plain_sql_candidate"
    assert result["expanded_bytes"] == len(raw)
    assert result["release_verdict"] == "HOLD"
    assert target.read_bytes() == source.read_bytes()
    assert target.stat().st_mode & 0o077 == 0
    with pytest.raises(FileExistsError):
        preserve(source, target)
    assert not list(tmp_path.glob(".brain-backup-*"))


def test_truncated_and_oversized_gzip_rejected(tmp_path):
    source, target = tmp_path / "bad.gz", tmp_path / "copy.gz"
    payload = gzip.compress(b"x" * 10000)
    source.write_bytes(payload[:-4])
    with pytest.raises((OSError, EOFError)):
        preserve(source, target)
    assert not target.exists()
    source.write_bytes(payload)
    with pytest.raises(BackupError, match="expanded_size_limit"):
        preserve(source, target, max_expanded=100)
    with pytest.raises(BackupError, match="archive_size_out_of_bounds"):
        verify(source, max_compressed=10)
    assert not target.exists()


def test_unknown_content_not_misrepresented(tmp_path):
    source = tmp_path / "unknown.gz"
    source.write_bytes(gzip.compress(b"unrelated content"))
    assert verify(source)["format_hint"] == "unrecognized_gzip_content"
    assert verify(source)["database_restore_verified"] is False
