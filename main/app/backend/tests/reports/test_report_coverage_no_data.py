"""
Report coverage and per-participant NO_DATA contracts (audit finding 15).
"""
import pytest

from reports.engine import ReportEngine
from reports.schemas import ReviewPriorityLevel


def _event(event_type, seq, participant_id=None, payload=None, occurred_at="2026-08-20T10:00:00Z"):
    return {
        "event_id": f"e-{seq}",
        "server_sequence": seq,
        "event_type": event_type,
        "participant_id": participant_id,
        "occurred_at": occurred_at,
        "payload": payload or {},
    }


@pytest.mark.unit
def test_expected_windows_come_from_roster_and_session_duration():
    session = {
        "session_id": "ses-coverage",
        "tenant_id": "ten-1",
        "started_at": "2026-08-20T10:00:00Z",
        "ended_at": "2026-08-20T10:02:00Z",
        "policy_id": "CLASSROOM",
    }
    roster = [
        {"session_id": "ses-coverage", "user_id": "p1", "role": "student"},
        {"session_id": "ses-coverage", "user_id": "p2", "role": "student"},
    ]
    events = [
        _event("SESSION_STARTED", 1, occurred_at="2026-08-20T10:00:00Z"),
        _event(
            "WINDOW_FINALIZED",
            2,
            participant_id="p1",
            payload={
                "window_id": "w1",
                "observation_state": "VALID",
                "classification": "VALID_CLEAN",
                "expected_segments": 12,
                "usable_segments": 12,
            },
            occurred_at="2026-08-20T10:00:30Z",
        ),
        _event(
            "WINDOW_FINALIZED",
            3,
            participant_id="p1",
            payload={
                "window_id": "w2",
                "observation_state": "VALID",
                "classification": "VALID_CLEAN",
                "expected_segments": 12,
                "usable_segments": 12,
            },
            occurred_at="2026-08-20T10:01:30Z",
        ),
        _event("SESSION_ENDED", 4, occurred_at="2026-08-20T10:02:00Z"),
    ]

    report = ReportEngine.build_report_read_model(
        session=session, events=events, participants=roster
    )

    assert report.observation_coverage.total_evaluated_windows == 2
    assert report.observation_coverage.total_expected_windows == 4
    assert (
        report.observation_coverage.total_expected_windows
        > report.observation_coverage.total_evaluated_windows
    )


@pytest.mark.unit
def test_no_data_duration_is_per_participant():
    session = {
        "session_id": "ses-gaps",
        "tenant_id": "ten-1",
        "started_at": "2026-08-20T10:00:00Z",
        "ended_at": "2026-08-20T10:02:00Z",
        "policy_id": "CLASSROOM",
    }
    roster = [
        {"session_id": "ses-gaps", "user_id": "p1"},
        {"session_id": "ses-gaps", "user_id": "p2"},
    ]
    events = [
        _event("SESSION_STARTED", 1),
        _event("NO_DATA_ENTERED", 2, "p1", {"technical_reasons": ["CAMERA_UNAVAILABLE"]}),
        _event("NO_DATA_EXITED", 3, "p1", {"duration_ms": 60000}),
        _event("NO_DATA_ENTERED", 4, "p2", {"technical_reasons": ["NETWORK_DEGRADED"]}),
        _event("NO_DATA_EXITED", 5, "p2", {"duration_ms": 20000}),
        _event("SESSION_ENDED", 6),
    ]

    report = ReportEngine.build_report_read_model(
        session=session, events=events, participants=roster
    )

    by_pid = {item.participant_id: item for item in report.review_prioritization}
    assert by_pid["p1"].no_data_duration_sec == 60.0
    assert by_pid["p2"].no_data_duration_sec == 20.0
    assert by_pid["p1"].no_data_duration_sec != by_pid["p2"].no_data_duration_sec
    assert report.technical_uncertainty.total_no_data_duration_sec == 80.0


@pytest.mark.unit
def test_coverage_denominator_uses_expected_windows():
    session = {
        "session_id": "ses-half-coverage",
        "tenant_id": "ten-1",
        "started_at": "2026-08-20T10:00:00Z",
        "ended_at": "2026-08-20T10:02:00Z",
        "policy_id": "CLASSROOM",
    }
    roster = [{"session_id": "ses-half-coverage", "user_id": "p1", "role": "student"}]
    events = [
        _event("SESSION_STARTED", 1, occurred_at="2026-08-20T10:00:00Z"),
        _event(
            "WINDOW_FINALIZED",
            2,
            participant_id="p1",
            payload={
                "window_id": "w1",
                "observation_state": "VALID",
                "classification": "VALID_CLEAN",
                "expected_segments": 12,
                "usable_segments": 12,
            },
            occurred_at="2026-08-20T10:00:30Z",
        ),
        _event("SESSION_ENDED", 3, occurred_at="2026-08-20T10:02:00Z"),
    ]

    report = ReportEngine.build_report_read_model(
        session=session, events=events, participants=roster
    )
    coverage = report.observation_coverage

    assert coverage.total_expected_windows == 2
    assert coverage.total_evaluated_windows == 1
    assert coverage.overall_coverage_ratio == 0.5
    assert coverage.is_sufficient_for_interpretation is False


@pytest.mark.unit
def test_zero_evaluated_windows_is_zero_coverage_and_not_sufficient():
    session = {
        "session_id": "ses-zero-coverage",
        "tenant_id": "ten-1",
        "started_at": "2026-08-20T10:00:00Z",
        "ended_at": "2026-08-20T10:02:00Z",
        "policy_id": "CLASSROOM",
    }
    roster = [{"session_id": "ses-zero-coverage", "user_id": "p1", "role": "student"}]
    events = [
        _event("SESSION_STARTED", 1, occurred_at="2026-08-20T10:00:00Z"),
        _event("SESSION_ENDED", 2, occurred_at="2026-08-20T10:02:00Z"),
    ]

    report = ReportEngine.build_report_read_model(
        session=session, events=events, participants=roster
    )
    coverage = report.observation_coverage

    assert coverage.total_expected_windows == 2
    assert coverage.total_evaluated_windows == 0
    assert coverage.overall_coverage_ratio == 0.0
    assert coverage.is_sufficient_for_interpretation is False


@pytest.mark.unit
def test_silent_roster_participant_is_reported_everywhere():
    session = {
        "session_id": "ses-silent-roster",
        "tenant_id": "ten-1",
        "started_at": "2026-08-20T10:00:00Z",
        "ended_at": "2026-08-20T10:02:00Z",
        "policy_id": "CLASSROOM",
    }
    roster = [
        {"session_id": "ses-silent-roster", "user_id": "p1", "role": "student"},
        {"session_id": "ses-silent-roster", "user_id": "p2", "role": "student"},
    ]
    events = [
        _event("SESSION_STARTED", 1, occurred_at="2026-08-20T10:00:00Z"),
        _event(
            "WINDOW_FINALIZED",
            2,
            participant_id="p1",
            payload={
                "window_id": "w1",
                "observation_state": "VALID",
                "classification": "VALID_CLEAN",
                "expected_segments": 12,
                "usable_segments": 12,
            },
            occurred_at="2026-08-20T10:00:30Z",
        ),
        _event("SESSION_ENDED", 3, occurred_at="2026-08-20T10:02:00Z"),
    ]

    report = ReportEngine.build_report_read_model(
        session=session, events=events, participants=roster
    )

    assert report.session_overview.total_participants == 2
    assert report.attention_patterns.distribution["UNKNOWN"] >= 1

    review_by_pid = {item.participant_id: item for item in report.review_prioritization}
    assert "p2" in review_by_pid
    assert review_by_pid["p2"].priority_level == ReviewPriorityLevel.TECHNICAL_REVIEW
    assert "TECHNICAL" in review_by_pid["p2"].primary_category

    assert "p2" in report.participant_drilldowns
    assert report.participant_drilldowns["p2"].coverage_ratio == 0.0
    assert report.participant_drilldowns["p2"].technical_reasons == [
        "NO_OBSERVATION_DATA"
    ]
