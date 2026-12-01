"""Unit coverage for ChronosDomainRepository against the in-memory Supabase double."""
import pytest

from repository import ChronosDomainRepository
from tests.conftest import MockSupabaseClient


@pytest.fixture
def repo(mock_supabase: MockSupabaseClient):
    return ChronosDomainRepository(mock_supabase)


@pytest.mark.unit
class TestSessionLifecycle:
    def test_tenant_membership_uses_only_tenant_members(self, repo, mock_supabase):
        mock_supabase.table("tenant_members").insert(
            {"user_id": "u1", "tenant_id": "t1", "role": "student"}
        ).execute()
        mock_supabase.table("users").insert(
            {"user_id": "u2", "tenant_id": "t1", "role": "student"}
        ).execute()
        assert repo.verify_tenant_membership("t1", "u1")["user_id"] == "u1"
        # The legacy users fallback was removed; tenant_members is authoritative.
        assert repo.verify_tenant_membership("t1", "u2") is None
        assert repo.verify_tenant_membership("t1", "ghost") is None

    def test_create_session_assigns_id_and_created_at(self, repo):
        created = repo.create_session({"tenant_id": "t1", "teacher_id": "tech"})
        assert created["session_id"]
        assert created["created_at"]

    def test_get_session_uses_session_id_and_tenant_scope(self, repo, mock_supabase):
        mock_supabase.table("sessions").insert(
            {"session_id": "ses-id-only", "tenant_id": "t1", "teacher_id": "tech"}
        ).execute()
        assert repo.get_session("ses-id-only")["session_id"] == "ses-id-only"
        assert repo.get_session("ses-id-only", tenant_id="t1") is not None
        assert repo.get_session("ses-id-only", tenant_id="other") is None
        assert repo.get_session("absent") is None

    def test_start_and_end_session_transitions(self, repo, mock_supabase):
        mock_supabase.table("sessions").insert(
            {"session_id": "s1", "tenant_id": "t1", "status": "SCHEDULED"}
        ).execute()
        started = repo.start_session("s1", "t1", {"policy_id": "CLASSROOM"}, "2026-08-20T10:00:00Z")
        assert started["status"] == "ACTIVE"
        ended = repo.end_session("s1", "t1", "2026-08-20T11:00:00Z")
        assert ended["status"] == "ENDED"

    def test_start_session_requires_the_session_id_column(self, repo, mock_supabase):
        mock_supabase.table("sessions").insert(
            {"id": "s-id", "tenant_id": "t1", "status": "SCHEDULED"}
        ).execute()
        with pytest.raises(ValueError):
            repo.start_session("s-id", "t1", {}, "2026-08-20T10:00:00Z")

    def test_start_and_end_raise_for_unknown_session(self, repo):
        with pytest.raises(ValueError):
            repo.start_session("nope", "t1", {}, "now")
        with pytest.raises(ValueError):
            repo.end_session("nope", "t1", "now")

    def test_admission_is_idempotent_and_fetchable(self, repo):
        first = repo.admit_participant("s1", "u1", "t1")
        second = repo.admit_participant("s1", "u1", "t1", role="teacher")
        assert first["user_id"] == second["user_id"]
        assert repo.get_session_participant("s1", "u1")["role"] == "teacher"
        assert repo.get_session_participant("s1", "ghost") is None

    def test_list_teacher_sessions_filters_tenant(self, repo, mock_supabase):
        mock_supabase.table("sessions").insert(
            [
                {"session_id": "s1", "teacher_id": "tech", "tenant_id": "t1"},
                {"session_id": "s2", "teacher_id": "tech", "tenant_id": "t2"},
            ]
        ).execute()
        assert len(repo.list_teacher_sessions("tech")) == 2
        assert len(repo.list_teacher_sessions("tech", "t1")) == 1


@pytest.mark.unit
class TestEventStore:
    def test_append_event_allocates_monotonic_sequences_and_is_idempotent(self, repo):
        first = repo.append_event({"event_id": "e1", "session_id": "s1", "payload": {}})
        second = repo.append_event({"event_id": "e2", "session_id": "s1", "payload": {}})
        duplicate = repo.append_event({"event_id": "e1", "session_id": "s1", "payload": {}})
        other = repo.append_event({"event_id": "e3", "session_id": "s2", "payload": {}})
        assert (first["server_sequence"], second["server_sequence"]) == (1, 2)
        assert duplicate["server_sequence"] == 1
        assert other["server_sequence"] == 1

    def test_append_event_redacts_sensitive_payload(self, repo):
        stored = repo.append_event(
            {
                "event_id": "e-redact",
                "session_id": "s1",
                "payload": {"raw_frame": "abc", "usable": True},
            }
        )
        assert stored["payload"]["raw_frame"] == "[REDACTED_PRIVACY_SENSITIVE]"
        assert stored["payload"]["usable"] is True

    def test_append_event_accepts_objects_with_dict(self, repo):
        class Envelope:
            def dict(self):
                return {"event_id": "e-obj", "session_id": "s1", "payload": {}}

        assert repo.append_event(Envelope())["event_id"] == "e-obj"

    def test_append_event_does_not_use_legacy_events_table(self, repo, monkeypatch):
        class Boom(Exception):
            pass

        original = repo.db.table
        legacy_calls = []

        def table(name):
            if name == "session_events":
                raise Boom("table unavailable")
            if name == "events":
                legacy_calls.append(name)
            return original(name)

        monkeypatch.setattr(repo.db, "table", table)
        # There is no events fallback: a missing session_events table is fatal.
        with pytest.raises(RuntimeError):
            repo.append_event({"event_id": "e-fallback", "session_id": "s1", "payload": {}})
        assert legacy_calls == []

    def test_append_event_raises_when_both_tables_fail(self, repo, monkeypatch):
        def table(_name):
            raise RuntimeError("db down")

        monkeypatch.setattr(repo.db, "table", table)
        with pytest.raises(RuntimeError):
            repo.append_event({"event_id": "e-fail", "session_id": "s1", "payload": {}})

    def test_event_queries_support_filters_and_pagination(self, repo):
        for i in range(1, 4):
            repo.append_event(
                {
                    "event_id": f"e{i}",
                    "session_id": "s1",
                    "participant_id": "u1" if i < 3 else "u2",
                    "event_type": "OBSERVATION_SAMPLE",
                    "is_demo": False,
                    "payload": {},
                }
            )
        assert len(repo.get_session_events("s1")) == 3
        assert [e["server_sequence"] for e in repo.get_session_events("s1", from_sequence=2)] == [2, 3]
        assert repo.get_session_events("s1", limit=1)[0]["server_sequence"] == 1
        assert len(repo.get_session_events("s1", is_demo=False)) == 3
        assert len(repo.get_participant_events("s1", "u1")) == 2
        assert len(repo.get_participant_events("s1", "u1", event_types=["WINDOW_FINALIZED"])) == 0
        assert len(repo.get_participant_events("s1", "u1", from_sequence=2)) == 1
        assert repo.get_event_by_id("e2")["event_id"] == "e2"
        assert repo.get_event_by_id("ghost") is None

    def test_observation_sample_skips_projection_reads_and_writes(self, repo, monkeypatch):
        calls = {"read": 0, "write": 0}

        def read_projection(*_args):
            calls["read"] += 1
            return None

        def write_projection(*_args):
            calls["write"] += 1
            return {}

        monkeypatch.setattr(repo, "get_participant_projection", read_projection)
        monkeypatch.setattr(repo, "upsert_participant_projection", write_projection)

        repo.append_event(
            {
                "event_id": "e-sample",
                "session_id": "s1",
                "participant_id": "u1",
                "event_type": "OBSERVATION_SAMPLE",
                "payload": {"usable": True},
            }
        )

        assert calls == {"read": 0, "write": 0}


@pytest.mark.unit
class TestProjections:
    def test_projection_crud(self, repo):
        proj = repo.upsert_participant_projection(
            {"session_id": "s1", "participant_id": "u1", "warning_streak": 1}
        )
        assert proj["updated_at"]
        assert repo.get_participant_projection("s1", "u1")["warning_streak"] == 1
        assert repo.get_participant_projection("s1", "ghost") is None
        assert len(repo.list_session_participant_projections("s1")) == 1

    def test_finalized_windows(self, repo):
        repo.record_finalized_window({"session_id": "s1", "participant_id": "u1", "window_start": "2026-08-20T10:00:00Z"})
        repo.record_finalized_window({"session_id": "s1", "participant_id": "u2", "window_start": "2026-08-20T10:01:00Z"})
        assert len(repo.list_finalized_windows("s1")) == 2
        assert len(repo.list_finalized_windows("s1", participant_id="u1")) == 1

    def test_resources_answers_and_summaries(self, repo):
        resource = repo.upsert_resource_projection({"session_id": "s1", "title": "Paper"})
        assert repo.get_resource_by_id(resource["resource_id"])["title"] == "Paper"
        assert len(repo.get_session_resources("s1")) == 1
        assert repo.delete_resource("s1", resource["resource_id"]) is True
        assert repo.get_resource_by_id(resource["resource_id"]) is None

        answer = repo.record_answer_projection({"session_id": "s1", "participant_id": "u1", "version": 1})
        assert answer["submitted_at"]
        assert repo.get_answer_by_id(answer["answer_id"])["version"] == 1
        assert len(repo.get_participant_answers("s1", "u1")) == 1
        assert len(repo.get_session_submissions("s1")) == 1

        assert repo.upsert_session_summary({"session_id": "s1", "avg": 1})["updated_at"]
        report = repo.upsert_report_read_model({"session_id": "s1", "anything": True})
        assert report["generated_at"]
        assert repo.get_report_read_model("s1")["anything"] is True
        assert repo.get_report_read_model("ghost") is None


@pytest.mark.unit
class TestAuditAndConsent:
    def test_audit_log_roundtrip(self, repo):
        repo.record_audit_log(
            {"tenant_id": "t1", "session_id": "s1", "actor_id": "a", "action_type": "X"}
        )
        logs = repo.list_audit_logs("t1", session_id="s1")
        assert len(logs) == 1
        assert logs[0]["action_type"] == "X"

    def test_consent_grant_status_and_withdraw(self, repo):
        repo.record_consent(
            {
                "tenant_id": "t1",
                "subject_id": "u1",
                "scope": "ATTENTION_TELEMETRY",
                "grant_or_decline": "GRANT",
                "granted_at": "2026-08-20T10:00:00Z",
            }
        )
        status = repo.get_consent_status("t1", "u1", "ATTENTION_TELEMETRY")
        assert status["grant_or_decline"] == "GRANT"

        withdrawn = repo.withdraw_consent("t1", "u1", "ATTENTION_TELEMETRY")
        assert withdrawn["grant_or_decline"] == "DECLINE"
        assert withdrawn["withdrawn_at"]

        # No prior grant -> explicit decline record is still written
        fresh = repo.withdraw_consent("t1", "u2", "CAMERA_LOCAL_PROCESSING")
        assert fresh["grant_or_decline"] == "DECLINE"
        assert len(repo.get_participant_consents("t1", "u2")) == 1

    def test_consent_batch_and_missing_lookup(self, repo):
        assert repo.get_consent_status("t1", "u1", "NOPE") is None
        assert repo.get_participant_consents("t1", "ghost") == []


@pytest.mark.unit
class TestLegalHoldsAndDeletion:
    def test_hold_lifecycle_and_release_is_single_use(self, repo):
        hold = repo.create_legal_hold(
            {
                "tenant_id": "t1",
                "session_id": "s1",
                "reason": "case",
                "approver_id": "admin",
                "approver_email": "a@b.c",
                "expiry_or_review_date": "2027-01-01",
            }
        )
        assert repo.get_legal_hold(hold["hold_id"], "t1") is not None
        assert repo.get_legal_hold(hold["hold_id"], "other") is None
        assert len(repo.list_legal_holds("t1", status="ACTIVE")) == 1
        assert len(repo.list_legal_holds("t1", session_id="s1")) == 1
        assert repo.is_record_held("t1", session_id="s1")
        assert not repo.is_record_held("t1", session_id="other")

        released = repo.release_legal_hold(hold["hold_id"], "t1", "admin", "done")
        assert released["status"] == "RELEASED"
        assert repo.release_legal_hold(hold["hold_id"], "t1", "admin", "again") is None
        assert repo.release_legal_hold("ghost", "t1", "admin") is None
        assert not repo.is_record_held("t1", session_id="s1")

    def test_is_record_held_respects_subject_and_data_class(self, repo):
        repo.create_legal_hold(
            {
                "tenant_id": "t1",
                "subject_id": "u1",
                "data_classes": ["IDENTITY"],
                "reason": "case",
                "approver_id": "admin",
                "approver_email": "a@b.c",
                "expiry_or_review_date": "2027-01-01",
            }
        )
        assert repo.is_record_held("t1", subject_id="u1", data_class="IDENTITY")
        assert not repo.is_record_held("t1", subject_id="u2", data_class="IDENTITY")
        assert not repo.is_record_held("t1", subject_id="u1", data_class="TELEMETRY")

    def test_deletion_requests_and_tombstones(self, repo):
        req = repo.create_deletion_request({"tenant_id": "t1", "subject_id": "u1"})
        assert req["request_id"] and req["status"] == "REQUESTED"
        assert repo.get_deletion_request(req["request_id"], "t1")["request_id"] == req["request_id"]
        assert repo.get_deletion_request(req["request_id"], "other") is None
        updated = repo.update_deletion_request(req["request_id"], {"status": "COMPLETED"})
        assert updated["status"] == "COMPLETED"
        assert repo.update_deletion_request("ghost", {"status": "X"}) is None

        repo.record_deletion_tombstone(
            {"tenant_id": "t1", "tombstone_id": "tomb-1", "deleted_at": "2026-08-20T10:00:00Z"}
        )
        assert len(repo.list_deletion_tombstones("t1")) == 1

    def test_purge_methods_delete_matching_rows(self, repo, mock_supabase):
        mock_supabase.table("session_events").insert(
            [
                {"event_id": "e1", "session_id": "s1", "participant_id": "u1", "event_type": "OBSERVATION_SAMPLE", "occurred_at": "2000-01-01T00:00:00Z"},
                {"event_id": "e2", "session_id": "s2", "participant_id": "u2", "event_type": "OBSERVATION_SAMPLE", "occurred_at": "2999-01-01T00:00:00Z"},
            ]
        ).execute()
        mock_supabase.table("participant_projections").insert(
            {"session_id": "s1", "participant_id": "u1"}
        ).execute()
        mock_supabase.table("identity_embeddings").insert(
            {"user_id": "u1", "tenant_id": "t1", "created_at": "2000-01-01T00:00:00Z"}
        ).execute()
        mock_supabase.table("audit_logs").insert(
            {"tenant_id": "t1", "created_at": "2000-01-01T00:00:00Z"}
        ).execute()
        mock_supabase.table("consent_records").insert(
            {
                "consent_id": "c1",
                "tenant_id": "t1",
                "subject_id": "u1",
                "scope": "X",
                "grant_or_decline": "DECLINE",
                "withdrawn_at": "2000-01-01T00:00:00Z",
            }
        ).execute()

        assert repo.purge_temporary_identity_artifacts(max_age_hours=24) == 1
        assert repo.purge_telemetry_older_than(max_age_days=30) >= 1
        remaining = mock_supabase.table("session_events").select("*").execute().data
        assert [r["event_id"] for r in remaining] == ["e2"]
        assert repo.purge_audit_logs_older_than(max_age_days=180) == 1
        assert repo.purge_consents_older_than(max_age_days=365) == 1
        assert repo.purge_participant_records("s1", "u1", "t1") >= 1
        mock_supabase.table("session_summaries").insert(
            {"session_id": "s1", "tenant_id": "t1"}
        ).execute()
        assert repo.purge_session_records("s1", "t1") == 1

    def test_rebuild_projections_returns_summary(self, repo):
        repo.append_event(
            {
                "event_id": "e1",
                "event_type": "OBSERVATION_SAMPLE",
                "session_id": "s1",
                "participant_id": "u1",
                "occurred_at": "2026-08-20T10:00:00Z",
                "payload": {"usable": True, "face_count": 1, "quality_score": 0.9},
            }
        )
        result = repo.rebuild_projections_for_session("s1")
        assert result["session_id"] == "s1"
        assert result["replayed_events_count"] == 1
        assert result["rebuilt_participants_count"] == 1
