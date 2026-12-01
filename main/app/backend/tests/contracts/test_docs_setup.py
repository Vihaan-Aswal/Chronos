"""Setup documentation contracts."""
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[5]


@pytest.mark.contract
def test_readme_documents_the_private_supabase_storage_bucket():
    readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")

    assert "chronos-artifacts" in readme
    assert "private" in readme.lower()
