"""
Consent re-grant contract (audit finding 16).
"""
import pytest

import main
from tests.conftest import MockSupabaseClient


@pytest.mark.privacy
def test_decline_then_grant_updates_the_same_consent_row(mock_supabase: MockSupabaseClient):
    mock_supabase.reset()
    tenant_id = "ten-consent-regrant"
    subject_id = "usr-consent-regrant"
    session_id = "ses-consent-regrant"
    scope = "CAMERA_LOCAL_PROCESSING"

    declined = main.consent_service.record_consent_grant(
        tenant_id=tenant_id,
        subject_id=subject_id,
        scope=scope,
        grant=False,
        session_id=session_id,
    )
    granted = main.consent_service.record_consent_grant(
        tenant_id=tenant_id,
        subject_id=subject_id,
        scope=scope,
        grant=True,
        session_id=session_id,
    )

    rows = mock_supabase.table("consent_records").select("*").execute().data
    assert len(rows) == 1
    assert granted["consent_id"] == declined["consent_id"]
    assert rows[0]["grant_or_decline"] == "GRANT"
    assert rows[0]["withdrawn_at"] is None
    assert (
        main.consent_service.is_scope_granted(tenant_id, subject_id, scope, session_id)
        is True
    )
