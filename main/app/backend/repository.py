"""
Chronos Domain Repository Layer
Encapsulates Supabase data operations with multi-tenant isolation, atomic updates,
session lifecycle invariants, append-only event store, and deterministic projections.
"""
import uuid
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional
from chronos_logging import get_logger, redact_payload
from projections.engine import ProjectionEngine

logger = get_logger("chronos.repository")

# Supabase/PostgREST caps a single select. Keyset pagination below walks the
# whole stream in pages so long sessions are never silently truncated.
EVENT_PAGE_SIZE = 5000


class ChronosDomainRepository:
    """Production & Mock compatible Domain Data Access Layer for W1 and W2."""

    def __init__(self, supabase_client: Any):
        self.db = supabase_client

    # -----------------------------------------------------------------------
    # W1 Tenancy, Sessions & Membership
    # -----------------------------------------------------------------------

    def verify_tenant_membership(
        self, tenant_id: str, user_id: str
    ) -> Optional[Dict[str, Any]]:
        """Check if user has an active membership record in the specified tenant."""
        try:
            res = (
                self.db.table("tenant_members")
                .select("*")
                .eq("tenant_id", tenant_id)
                .eq("user_id", user_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception as e:
            logger.warning(f"Error checking tenant membership: {e}")
            return None

    def get_session(
        self, session_id: str, tenant_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        """Fetch session by ID with optional tenant isolation."""
        try:
            res = (
                self.db.table("sessions")
                .select("*")
                .eq("session_id", session_id)
                .execute()
            )
            if not res.data:
                return None
            session = res.data[0]
            if tenant_id and session.get("tenant_id") and session["tenant_id"] != tenant_id:
                return None
            return session
        except Exception as e:
            logger.warning(f"Error fetching session {session_id}: {e}")
            return None

    def create_session(self, session_data: Dict[str, Any]) -> Dict[str, Any]:
        """Create a new session in DRAFT or SCHEDULED state."""
        if "session_id" not in session_data:
            session_data["session_id"] = str(uuid.uuid4())
        if "created_at" not in session_data:
            session_data["created_at"] = datetime.now(timezone.utc).isoformat()
        res = self.db.table("sessions").insert(session_data).execute()
        return res.data[0] if res.data else session_data

    def start_session(
        self,
        session_id: str,
        tenant_id: str,
        policy_snapshot: Dict[str, Any],
        started_at: str,
    ) -> Dict[str, Any]:
        """Transition session to ACTIVE and lock policy snapshot."""
        update_data = {
            "status": "ACTIVE",
            "policy_snapshot": policy_snapshot,
            "started_at": started_at,
        }
        res = (
            self.db.table("sessions")
            .update(update_data)
            .eq("session_id", session_id)
            .eq("tenant_id", tenant_id)
            .execute()
        )
        if not res.data:
            raise ValueError(f"Session '{session_id}' not found in tenant '{tenant_id}'")
        return res.data[0]

    def end_session(
        self, session_id: str, tenant_id: str, ended_at: str
    ) -> Dict[str, Any]:
        """Transition session to ENDED state."""
        update_data = {
            "status": "ENDED",
            "ended_at": ended_at,
        }
        res = (
            self.db.table("sessions")
            .update(update_data)
            .eq("session_id", session_id)
            .eq("tenant_id", tenant_id)
            .execute()
        )
        if not res.data:
            raise ValueError(f"Session '{session_id}' not found in tenant '{tenant_id}'")
        return res.data[0]

    def expire_session(self, session_id: str, tenant_id: str) -> bool:
        """Mark a purged session EXPIRED so retention cleanup is idempotent."""
        res = (
            self.db.table("sessions")
            .update({"status": "EXPIRED"})
            .eq("session_id", session_id)
            .eq("tenant_id", tenant_id)
            .execute()
        )
        return bool(getattr(res, "data", None))

    def admit_participant(
        self,
        session_id: str,
        user_id: str,
        tenant_id: str,
        role: str = "student",
        joined_at: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Record participant admission to session."""
        participant_data = {
            "session_id": session_id,
            "user_id": user_id,
            "tenant_id": tenant_id,
            "role": role,
            "status": "ADMITTED",
            "joined_at": joined_at or datetime.now(timezone.utc).isoformat(),
        }
        res = self.db.table("session_participants").upsert(participant_data).execute()
        return res.data[0] if res.data else participant_data

    def get_session_participant(
        self, session_id: str, user_id: str
    ) -> Optional[Dict[str, Any]]:
        """Fetch participant record for a session."""
        try:
            res = (
                self.db.table("session_participants")
                .select("*")
                .eq("session_id", session_id)
                .eq("user_id", user_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def list_session_participants(
        self, session_id: str
    ) -> List[Dict[str, Any]]:
        """List the admitted roster for a session."""
        try:
            res = (
                self.db.table("session_participants")
                .select("*")
                .eq("session_id", session_id)
                .execute()
            )
            return res.data or []
        except Exception:
            return []

    def list_teacher_sessions(
        self, teacher_id: str, tenant_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """List sessions created by or assigned to a teacher."""
        try:
            query = self.db.table("sessions").select("*").eq("teacher_id", teacher_id)
            if tenant_id:
                query = query.eq("tenant_id", tenant_id)
            res = query.execute()
            return res.data or []
        except Exception:
            return []

    # -----------------------------------------------------------------------
    # W2 Append-Only Event Store & Idempotency
    # -----------------------------------------------------------------------

    def append_event(self, event_envelope: Any) -> Dict[str, Any]:
        """
        Append a single event to the immutable event log with idempotency guarantee.
        If an event with the same event_id already exists, return the existing record.
        """
        if hasattr(event_envelope, "model_dump"):
            event_envelope = event_envelope.model_dump()
        elif hasattr(event_envelope, "dict"):
            event_envelope = event_envelope.dict()
        elif not isinstance(event_envelope, dict):
            event_envelope = dict(event_envelope)

        event_id = event_envelope.get("event_id") or str(uuid.uuid4())
        event_envelope["event_id"] = event_id

        # 1. Idempotency check: return existing record if already processed
        existing = self.get_event_by_id(event_id)
        if existing:
            logger.info(f"Duplicate event {event_id} returned idempotently.")
            return existing

        # 2. server_sequence is assigned by the BIGSERIAL column. Never send it
        # from application code: a per-process cache duplicates sequences as soon
        # as there is more than one worker.
        event_envelope.pop("server_sequence", None)

        if "received_at" not in event_envelope or not event_envelope["received_at"]:
            event_envelope["received_at"] = datetime.now(timezone.utc).isoformat()

        # 3. Privacy Sanitization: redact sensitive items before persistence
        sanitized_payload = redact_payload(event_envelope.get("payload", {}))
        event_envelope["payload"] = sanitized_payload

        # 4. Insert into the single durable event table (fail closed).
        try:
            res = self.db.table("session_events").insert(event_envelope).execute()
        except Exception as e:
            logger.error(f"Failed to persist event {event_id} to DB: {e}")
            raise RuntimeError(
                f"Durable event persistence failed for event '{event_id}': {e}"
            )

        if not res or not getattr(res, "data", None):
            raise RuntimeError(
                f"Durable event persistence failed for event '{event_id}': "
                "database returned no persisted row"
            )
        persisted = res.data[0]

        # 5. Apply event to incremental projections. Observation samples only
        # feed the live window buffer; they do not mutate participant projections.
        if persisted.get("event_type") != "OBSERVATION_SAMPLE":
            try:
                self._apply_event_to_projections(persisted)
            except Exception as e:
                logger.warning(f"Projection update skipped: {e}")

        return persisted

    def get_event_by_id(self, event_id: str) -> Optional[Dict[str, Any]]:
        """Retrieve single event by unique event_id for deduplication check."""
        try:
            res = self.db.table("session_events").select("*").eq("event_id", event_id).execute()
            return res.data[0] if res.data else None
        except Exception as e:
            logger.warning(f"Error fetching event {event_id}: {e}")
            return None

    def get_session_events(
        self,
        session_id: str,
        from_sequence: Optional[int] = None,
        limit: Optional[int] = None,
        is_demo: Optional[bool] = None,
    ) -> List[Dict[str, Any]]:
        """Query the ordered event stream, walking keyset pages until the end."""
        events: List[Dict[str, Any]] = []
        cursor = from_sequence
        try:
            while True:
                page_size = (
                    EVENT_PAGE_SIZE
                    if limit is None
                    else min(EVENT_PAGE_SIZE, limit - len(events))
                )
                if page_size <= 0:
                    break

                query = (
                    self.db.table("session_events")
                    .select("*")
                    .eq("session_id", session_id)
                    .order("server_sequence", desc=False)
                    .limit(page_size)
                )
                if cursor is not None:
                    query = query.gte("server_sequence", cursor)
                if is_demo is not None:
                    query = query.eq("is_demo", is_demo)

                page = query.execute().data or []
                events.extend(page)
                if len(page) < page_size:
                    break
                if limit is not None and len(events) >= limit:
                    break

                last_sequence = page[-1].get("server_sequence")
                if last_sequence is None:
                    break
                cursor = last_sequence + 1
        except Exception as e:
            logger.error(f"Error querying events for session {session_id}: {e}")
        return events

    def get_participant_events(
        self,
        session_id: str,
        participant_id: str,
        event_types: Optional[List[str]] = None,
        from_sequence: Optional[int] = None,
        limit: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """Query participant-filtered event stream, walking keyset pages."""
        events: List[Dict[str, Any]] = []
        cursor = from_sequence
        try:
            while True:
                page_size = (
                    EVENT_PAGE_SIZE
                    if limit is None
                    else min(EVENT_PAGE_SIZE, limit - len(events))
                )
                if page_size <= 0:
                    break

                query = (
                    self.db.table("session_events")
                    .select("*")
                    .eq("session_id", session_id)
                    .eq("participant_id", participant_id)
                    .order("server_sequence", desc=False)
                    .limit(page_size)
                )
                if event_types:
                    query = query.in_("event_type", event_types)
                if cursor is not None:
                    query = query.gte("server_sequence", cursor)

                page = query.execute().data or []
                events.extend(page)
                if len(page) < page_size:
                    break
                if limit is not None and len(events) >= limit:
                    break

                last_sequence = page[-1].get("server_sequence")
                if last_sequence is None:
                    break
                cursor = last_sequence + 1
        except Exception as e:
            logger.error(f"Error querying events for participant {participant_id}: {e}")
        return events

    # -----------------------------------------------------------------------
    # W2 Projections Data Access
    # -----------------------------------------------------------------------

    def upsert_participant_projection(self, projection_data: Dict[str, Any]) -> Dict[str, Any]:
        """Atomically upsert participant state projection."""
        projection_data["updated_at"] = datetime.now(timezone.utc).isoformat()
        res = self.db.table("participant_projections").upsert(projection_data).execute()
        return res.data[0] if res.data else projection_data

    def get_participant_projection(
        self, session_id: str, participant_id: str
    ) -> Optional[Dict[str, Any]]:
        """Fetch consolidated participant projection."""
        try:
            res = (
                self.db.table("participant_projections")
                .select("*")
                .eq("session_id", session_id)
                .eq("participant_id", participant_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def list_session_participant_projections(self, session_id: str) -> List[Dict[str, Any]]:
        """List all current participant projections in a session for teacher dashboard."""
        try:
            res = (
                self.db.table("participant_projections")
                .select("*")
                .eq("session_id", session_id)
                .execute()
            )
            return res.data or []
        except Exception:
            return []

    def record_finalized_window(self, window_data: Dict[str, Any]) -> Dict[str, Any]:
        """Persist a finalized observation window (60s real / 10s demo)."""
        if "window_id" not in window_data:
            window_data["window_id"] = str(uuid.uuid4())
        if "created_at" not in window_data:
            window_data["created_at"] = datetime.now(timezone.utc).isoformat()
        res = self.db.table("finalized_windows").insert(window_data).execute()
        return res.data[0] if res.data else window_data

    def list_finalized_windows(
        self, session_id: str, participant_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Fetch window history for participant or session."""
        try:
            query = self.db.table("finalized_windows").select("*").eq("session_id", session_id)
            if participant_id:
                query = query.eq("participant_id", participant_id)
            res = query.order("window_start", desc=False).execute()
            return res.data or []
        except Exception:
            return []

    def upsert_resource_projection(self, resource_data: Dict[str, Any]) -> Dict[str, Any]:
        """Persist or update uploaded or declared external resource."""
        if "resource_id" not in resource_data:
            resource_data["resource_id"] = str(uuid.uuid4())
        res = self.db.table("resource_projections").upsert(resource_data).execute()
        return res.data[0] if res.data else resource_data

    def get_session_resources(self, session_id: str) -> List[Dict[str, Any]]:
        """Fetch all resources declared for a session."""
        try:
            res = self.db.table("resource_projections").select("*").eq("session_id", session_id).execute()
            return res.data or []
        except Exception:
            return []

    def get_resource_by_id(self, resource_id: str) -> Optional[Dict[str, Any]]:
        """Fetch a specific resource by ID."""
        try:
            res = (
                self.db.table("resource_projections")
                .select("*")
                .eq("resource_id", resource_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def delete_resource(self, session_id: str, resource_id: str) -> bool:
        """Delete a resource projection record."""
        try:
            res = (
                self.db.table("resource_projections")
                .delete()
                .eq("session_id", session_id)
                .eq("resource_id", resource_id)
                .execute()
            )
            return bool(res.data) if res and res.data else True
        except Exception:
            return False

    def record_answer_projection(self, answer_data: Dict[str, Any]) -> Dict[str, Any]:
        """Persist versioned answer draft or final submission."""
        if "answer_id" not in answer_data:
            answer_data["answer_id"] = str(uuid.uuid4())
        if "submitted_at" not in answer_data:
            answer_data["submitted_at"] = datetime.now(timezone.utc).isoformat()
        res = self.db.table("answer_projections").upsert(answer_data).execute()
        return res.data[0] if res.data else answer_data

    def get_answer_by_id(self, answer_id: str) -> Optional[Dict[str, Any]]:
        """Fetch a specific answer submission by ID."""
        try:
            res = (
                self.db.table("answer_projections")
                .select("*")
                .eq("answer_id", answer_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def get_participant_answers(
        self, session_id: str, participant_id: str
    ) -> List[Dict[str, Any]]:
        """Fetch version history of student answers."""
        try:
            res = (
                self.db.table("answer_projections")
                .select("*")
                .eq("session_id", session_id)
                .eq("participant_id", participant_id)
                .order("version", desc=False)
                .execute()
            )
            return res.data or []
        except Exception:
            return []

    def get_session_submissions(self, session_id: str) -> List[Dict[str, Any]]:
        """Fetch all answer submissions for a session across all participants."""
        try:
            res = (
                self.db.table("answer_projections")
                .select("*")
                .eq("session_id", session_id)
                .order("submitted_at", desc=False)
                .execute()
            )
            return res.data or []
        except Exception:
            return []

    def upsert_session_summary(self, summary_data: Dict[str, Any]) -> Dict[str, Any]:
        """Update session summary aggregate metrics."""
        summary_data["updated_at"] = datetime.now(timezone.utc).isoformat()
        res = self.db.table("session_summaries").upsert(summary_data).execute()
        return res.data[0] if res.data else summary_data

    def upsert_report_read_model(self, report_data: Dict[str, Any]) -> Dict[str, Any]:
        """Materialize the report JSON in the simple report_read_models shape."""
        report_data = dict(report_data)
        report_data["generated_at"] = (
            report_data.get("generated_at") or datetime.now(timezone.utc).isoformat()
        )
        row = {
            "session_id": report_data.get("session_id"),
            "tenant_id": report_data.get("tenant_id") or "ten-unknown",
            "report": report_data,
            "generated_at": report_data["generated_at"],
        }
        res = self.db.table("report_read_models").upsert(row).execute()
        return res.data[0]["report"] if res and res.data else report_data

    def get_report_read_model(self, session_id: str) -> Optional[Dict[str, Any]]:
        """Fetch the materialized report payload."""
        try:
            res = (
                self.db.table("report_read_models")
                .select("*")
                .eq("session_id", session_id)
                .execute()
            )
            if not res.data:
                return None
            return res.data[0].get("report")
        except Exception:
            return None

    # -----------------------------------------------------------------------
    # W2 Incremental Projection & Deterministic Rebuild
    # -----------------------------------------------------------------------

    def _apply_event_to_projections(self, event: Dict[str, Any]):
        """Incrementally fold a newly committed event into stored projections."""
        session_id = event.get("session_id")
        participant_id = event.get("participant_id")
        event_type = event.get("event_type")
        payload = event.get("payload") or {}

        if session_id:
            # 1. Resource Published (session-level event)
            if event_type == "RESOURCE_PUBLISHED":
                res_data = {
                    "resource_id": payload.get("resource_id") or str(uuid.uuid4()),
                    "session_id": session_id,
                    "type": payload.get("type") or payload.get("resource_type", "uploaded_pdf"),
                    "title": payload.get("title", "Resource"),
                    "description": payload.get("description"),
                    "storage_path": payload.get("storage_path"),
                    "declared_url": payload.get("declared_url"),
                    "allowed_domain": payload.get("allowed_domain"),
                    "allowed_from": payload.get("allowed_from"),
                    "allowed_until": payload.get("allowed_until"),
                    "required": payload.get("required") if payload.get("required") is not None else payload.get("is_required", False),
                    "is_primary": payload.get("is_primary", False),
                    "immutable_after_start": payload.get("immutable_after_start", True),
                    "content_hash": payload.get("content_hash"),
                    "size_bytes": payload.get("size_bytes") or payload.get("byte_size", 0),
                    "created_by": event.get("actor_id", "teacher"),
                    "created_at": event.get("occurred_at"),
                }
                self.upsert_resource_projection(res_data)

            # 2. Participant specific events
            if participant_id:
                # Update participant projection
                current_proj = self.get_participant_projection(session_id, participant_id)
                if not current_proj:
                    current_proj = {
                        "session_id": session_id,
                        "participant_id": participant_id,
                        "observation_state": "OBSERVABLE",
                        "coverage_ratio": 1.0,
                        "attention_pattern": "UNKNOWN",
                        "identity_state": "NOT_REQUESTED",
                        "active_presence_state": "NOT_REQUESTED",
                        "browser_context": "NO_ACTIVE_EVENT",
                        "case_state": "NONE",
                        "warning_streak": 0,
                        "clean_streak": 0,
                        "active_reason_codes": [],
                        "technical_reasons": [],
                        "student_context_count": 0,
                        "teacher_action_count": 0,
                        "last_event_sequence": 0,
                    }
                updated = ProjectionEngine.reduce_participant_event(current_proj, event)
                self.upsert_participant_projection(updated)

                # Window Finalization table
                if event_type == "WINDOW_FINALIZED":
                    window_data = {
                        "window_id": payload.get("window_id") or str(uuid.uuid4()),
                        "session_id": session_id,
                        "participant_id": participant_id,
                        "window_start": payload.get("window_start") or event.get("occurred_at"),
                        "window_end": payload.get("window_end") or event.get("occurred_at"),
                        "expected_segments": payload.get("expected_segments", 12),
                        "usable_segments": payload.get("usable_segments", 12),
                        "coverage_ratio": payload.get("coverage_ratio", 1.0),
                        "observation_state": payload.get("observation_state", "VALID"),
                        "classification": payload.get("classification", "VALID_CLEAN"),
                        "cue_exposure_seconds": payload.get("cue_exposure_seconds", 0.0),
                        "warning_streak": payload.get("warning_streak", 0),
                        "clean_streak": payload.get("clean_streak", 0),
                        "reason_codes": payload.get("reason_codes", []),
                        "technical_reasons": payload.get("technical_reasons", []),
                        "is_demo": event.get("is_demo", False),
                    }
                    self.record_finalized_window(window_data)

                # Answer Submission
                elif event_type in ("ANSWER_SUBMITTED", "ANSWER_DRAFT_SAVED", "ANSWER_REPLACED", "ANSWER_MARKED_LATE"):
                    ans_data = {
                        "answer_id": payload.get("submission_id") or payload.get("answer_id") or str(uuid.uuid4()),
                        "session_id": session_id,
                        "participant_id": participant_id,
                        "version": payload.get("version", 1),
                        "status": payload.get("status", "SUBMITTED"),
                        "artifact_type": payload.get("artifact_type", "pdf_upload"),
                        "typed_content": payload.get("typed_content"),
                        "content_hash": payload.get("content_hash"),
                        "byte_size": payload.get("byte_size") or payload.get("size_bytes", 0),
                        "storage_path": payload.get("storage_path"),
                        "client_submission_id": payload.get("client_submission_id"),
                        "submitted_at": payload.get("submitted_at") or event.get("occurred_at"),
                        "is_late": payload.get("is_late", False),
                    }
                    self.record_answer_projection(ans_data)

    def rebuild_projections_for_session(self, session_id: str) -> Dict[str, Any]:
        """
        Reconstruct all participant projections, cases, and summaries by deterministic
        replay of the session's event stream from server_sequence = 1.
        """
        events = self.get_session_events(session_id=session_id)
        logger.info(f"Rebuilding projections for session {session_id} from {len(events)} events.")

        session_record = self.get_session(session_id)
        tenant_id = session_record.get("tenant_id") if session_record else "ten-unknown"

        # Identify all distinct participants in session
        participant_ids = set()
        for evt in events:
            pid = evt.get("participant_id")
            if pid:
                participant_ids.add(pid)

        rebuilt_projections = {}
        for pid in participant_ids:
            proj = ProjectionEngine.build_participant_projection(events, pid, session_id)
            self.upsert_participant_projection(proj)
            rebuilt_projections[pid] = proj

        # Cases are computed from events on demand; there is no case table.
        rebuilt_cases = ProjectionEngine.build_session_cases(events, session_id)

        # Rebuild session summary
        summary = ProjectionEngine.build_session_summary(events, session_id, tenant_id)
        self.upsert_session_summary(summary)

        # Rebuild comprehensive report read model with the admitted roster
        resources = self.get_session_resources(session_id)
        submissions = self.get_session_submissions(session_id)
        report_read_model = ProjectionEngine.build_report_read_model(
            session=session_record or {"session_id": session_id, "tenant_id": tenant_id},
            events=events,
            resources=resources,
            submissions=submissions,
            participants=self.list_session_participants(session_id),
        )
        self.upsert_report_read_model(report_read_model)

        return {
            "session_id": session_id,
            "replayed_events_count": len(events),
            "rebuilt_participants_count": len(participant_ids),
            "rebuilt_cases_count": len(rebuilt_cases),
            "summary": summary,
            "report": report_read_model,
        }


    # -----------------------------------------------------------------------
    # W6 Privacy, Consent, Legal Holds, Audit & Retention
    # -----------------------------------------------------------------------

    def record_audit_log(self, audit_data: Dict[str, Any]) -> Dict[str, Any]:
        """Record an immutable audit entry."""
        if "audit_id" not in audit_data:
            audit_data["audit_id"] = str(uuid.uuid4())
        if "created_at" not in audit_data:
            audit_data["created_at"] = datetime.now(timezone.utc).isoformat()
        audit_data.setdefault("actor_role", "system")
        try:
            res = self.db.table("audit_logs").insert(audit_data).execute()
            return res.data[0] if res.data else audit_data
        except Exception as e:
            logger.warning(f"Error recording audit log: {e}")
            return audit_data

    def list_audit_logs(
        self,
        tenant_id: str,
        session_id: Optional[str] = None,
        action_type: Optional[str] = None,
        limit: int = 500,
    ) -> List[Dict[str, Any]]:
        """Fetch filtered audit entries for tenant."""
        try:
            query = self.db.table("audit_logs").select("*").eq("tenant_id", tenant_id)
            if session_id:
                query = query.eq("session_id", session_id)
            if action_type:
                query = query.eq("action_type", action_type)
            res = query.order("created_at", desc=True).limit(limit).execute()
            return res.data or []
        except Exception:
            return []

    def record_consent(self, consent_data: Dict[str, Any]) -> Dict[str, Any]:
        """Upsert a granular consent choice, preserving the stable consent_id.

        Supabase upsert conflicts on the primary key, so a fresh consent_id would
        insert a duplicate and violate the composite unique constraint. Re-granting
        the same scope in the same session must update the existing row.
        """
        now_iso = consent_data.get("granted_at") or datetime.now(timezone.utc).isoformat()
        consent_data["granted_at"] = now_iso
        consent_data["created_at"] = consent_data.get("created_at") or now_iso
        if "consent_id" not in consent_data:
            consent_data["consent_id"] = str(uuid.uuid4())

        existing = None
        try:
            query = (
                self.db.table("consent_records")
                .select("*")
                .eq("tenant_id", consent_data["tenant_id"])
                .eq("subject_id", consent_data["subject_id"])
                .eq("scope", consent_data["scope"])
            )
            if consent_data.get("session_id") is None:
                query = query.is_("session_id", "null")
            else:
                query = query.eq("session_id", consent_data["session_id"])
            res = query.execute()
            existing = res.data[0] if res.data else None
        except Exception as e:
            logger.warning(f"Error looking up existing consent: {e}")

        if existing:
            consent_data["consent_id"] = existing.get("consent_id") or consent_data["consent_id"]
            consent_data["created_at"] = existing.get("created_at", consent_data["created_at"])

        try:
            res = self.db.table("consent_records").upsert(consent_data).execute()
            persisted = res.data[0] if res.data else consent_data
            # Also record in audit log
            self.record_audit_log({
                "tenant_id": consent_data["tenant_id"],
                "session_id": consent_data.get("session_id"),
                "actor_id": consent_data["subject_id"],
                "actor_role": consent_data.get("actor_type", "student"),
                "action_type": "CONSENT_GRANTED" if consent_data.get("grant_or_decline") == "GRANT" else "CONSENT_DECLINED",
                "target_user_id": consent_data["subject_id"],
                "details": {
                    "scope": consent_data["scope"],
                    "policy_version": consent_data.get("policy_version", "v1"),
                    "choice": consent_data.get("grant_or_decline"),
                },
            })
            return persisted
        except Exception as e:
            logger.warning(f"Error recording consent: {e}")
            return consent_data

    def get_participant_consents(
        self, tenant_id: str, subject_id: str, session_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Fetch all consent records for a participant."""
        try:
            query = (
                self.db.table("consent_records")
                .select("*")
                .eq("tenant_id", tenant_id)
                .eq("subject_id", subject_id)
            )
            if session_id:
                query = query.or_(f"session_id.eq.{session_id},session_id.is.null")
            res = query.execute()
            return res.data or []
        except Exception:
            return []

    def get_consent_status(
        self, tenant_id: str, subject_id: str, scope: str, session_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        """Fetch specific consent status for subject and scope."""
        try:
            query = (
                self.db.table("consent_records")
                .select("*")
                .eq("tenant_id", tenant_id)
                .eq("subject_id", subject_id)
                .eq("scope", scope)
            )
            if session_id:
                query = query.or_(f"session_id.eq.{session_id},session_id.is.null")
            res = query.order("granted_at", desc=True).execute()
            if res.data:
                return res.data[0]
            return None
        except Exception:
            return None

    def withdraw_consent(
        self,
        tenant_id: str,
        subject_id: str,
        scope: str,
        session_id: Optional[str] = None,
        withdrawn_at: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Withdraw consent for a specific scope."""
        now_iso = withdrawn_at or datetime.now(timezone.utc).isoformat()
        try:
            existing = self.get_consent_status(tenant_id, subject_id, scope, session_id)
            if existing:
                update_data = {
                    "grant_or_decline": "DECLINE",
                    "withdrawn_at": now_iso,
                }
                res = (
                    self.db.table("consent_records")
                    .update(update_data)
                    .eq("consent_id", existing["consent_id"])
                    .execute()
                )
                updated = res.data[0] if res.data else {**existing, **update_data}
            else:
                new_record = {
                    "consent_id": str(uuid.uuid4()),
                    "tenant_id": tenant_id,
                    "subject_id": subject_id,
                    "session_id": session_id,
                    "scope": scope,
                    "policy_version": "v1",
                    "grant_or_decline": "DECLINE",
                    "granted_at": now_iso,
                    "withdrawn_at": now_iso,
                    "actor_type": "student",
                    "created_at": now_iso,
                }
                res = self.db.table("consent_records").insert(new_record).execute()
                updated = res.data[0] if res.data else new_record

            # Audit record
            self.record_audit_log({
                "tenant_id": tenant_id,
                "session_id": session_id,
                "actor_id": subject_id,
                "actor_role": "student",
                "action_type": "CONSENT_WITHDRAWN",
                "target_user_id": subject_id,
                "details": {"scope": scope, "withdrawn_at": now_iso},
            })
            return updated
        except Exception as e:
            logger.warning(f"Error withdrawing consent: {e}")
            return None

    def create_legal_hold(self, hold_data: Dict[str, Any]) -> Dict[str, Any]:
        """Create a new legal / institutional hold."""
        if "hold_id" not in hold_data:
            hold_data["hold_id"] = str(uuid.uuid4())
        if "created_at" not in hold_data:
            hold_data["created_at"] = datetime.now(timezone.utc).isoformat()
        if "status" not in hold_data:
            hold_data["status"] = "ACTIVE"
        res = self.db.table("legal_holds").insert(hold_data).execute()
        persisted = res.data[0] if res.data else hold_data

        # Audit record
        self.record_audit_log({
            "tenant_id": hold_data["tenant_id"],
            "session_id": hold_data.get("session_id"),
            "actor_id": hold_data.get("approver_id", "admin"),
            "actor_role": "admin",
            "action_type": "LEGAL_HOLD_APPLIED",
            "target_user_id": hold_data.get("subject_id"),
            "details": {
                "hold_id": persisted.get("hold_id"),
                "reason": hold_data.get("reason"),
                "data_classes": hold_data.get("data_classes"),
                "expires_at": hold_data.get("expiry_or_review_date"),
            },
        })
        return persisted

    def get_legal_hold(self, hold_id: str, tenant_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
        """Fetch a legal hold by ID."""
        try:
            query = self.db.table("legal_holds").select("*").eq("hold_id", hold_id)
            if tenant_id:
                query = query.eq("tenant_id", tenant_id)
            res = query.execute()
            return res.data[0] if res.data else None
        except Exception:
            return None

    def list_legal_holds(
        self, tenant_id: str, status: Optional[str] = None, session_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """List holds for tenant."""
        try:
            query = self.db.table("legal_holds").select("*").eq("tenant_id", tenant_id)
            if status:
                query = query.eq("status", status)
            if session_id:
                query = query.eq("session_id", session_id)
            res = query.order("created_at", desc=True).execute()
            return res.data or []
        except Exception:
            return []

    def release_legal_hold(
        self, hold_id: str, tenant_id: str, released_by: str, reason: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        """Release an active legal hold."""
        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            update_data = {
                "status": "RELEASED",
                "released_at": now_iso,
                "released_by": released_by,
            }
            if reason:
                update_data["notes"] = reason
            # Only an ACTIVE hold can be released; a second release must not
            # mutate the record or emit a duplicate audit entry.
            res = (
                self.db.table("legal_holds")
                .update(update_data)
                .eq("hold_id", hold_id)
                .eq("tenant_id", tenant_id)
                .eq("status", "ACTIVE")
                .execute()
            )
            updated = res.data[0] if res.data else None
            if updated:
                self.record_audit_log({
                    "tenant_id": tenant_id,
                    "session_id": updated.get("session_id"),
                    "actor_id": released_by,
                    "actor_role": "admin",
                    "action_type": "LEGAL_HOLD_RELEASED",
                    "target_user_id": updated.get("subject_id"),
                    "details": {"hold_id": hold_id, "release_reason": reason},
                })
            return updated
        except Exception as e:
            logger.warning(f"Error releasing hold {hold_id}: {e}")
            return None

    def is_record_held(
        self, tenant_id: str, session_id: Optional[str] = None, subject_id: Optional[str] = None, data_class: str = "ALL"
    ) -> bool:
        """Evaluate if data for a session or subject is protected by an active hold."""
        try:
            holds = self._list_active_holds(tenant_id)
            for h in holds:
                h_session = h.get("session_id")
                h_subject = h.get("subject_id")
                h_classes = h.get("data_classes") or ["ALL"]

                # Check scope match
                session_match = (h_session is None) or (session_id and h_session == session_id)
                subject_match = (h_subject is None) or (subject_id and h_subject == subject_id)
                class_match = ("ALL" in h_classes) or (data_class in h_classes)

                if session_match and subject_match and class_match:
                    return True
            return False
        except Exception as e:
            logger.error(f"Error checking legal hold: {e}")
            return True  # Fail-closed: protect records if hold check errors

    def _list_active_holds(self, tenant_id: str) -> List[Dict[str, Any]]:
        now_iso = datetime.now(timezone.utc).isoformat()
        res = (
            self.db.table("legal_holds")
            .select("*")
            .eq("tenant_id", tenant_id)
            .eq("status", "ACTIVE")
            .gt("expiry_or_review_date", now_iso)
            .execute()
        )
        return res.data or []

    def is_session_held(self, tenant_id: str, session_id: str) -> bool:
        """Any active hold covering this session blocks the whole deletion."""
        try:
            for hold in self._list_active_holds(tenant_id):
                if hold.get("session_id") in (None, session_id):
                    return True
            return False
        except Exception as e:
            logger.error(f"Error checking session legal hold: {e}")
            return True

    def is_subject_held(self, tenant_id: str, subject_id: str) -> bool:
        """A tenant-wide hold covering this subject blocks global erasure."""
        try:
            for hold in self._list_active_holds(tenant_id):
                if hold.get("session_id") is not None:
                    continue
                if hold.get("subject_id") in (None, subject_id):
                    return True
            return False
        except Exception as e:
            logger.error(f"Error checking subject legal hold: {e}")
            return True

    def is_participant_session_held(
        self, tenant_id: str, subject_id: str, session_id: str
    ) -> bool:
        """Any active hold covering this participant/session combination."""
        try:
            for hold in self._list_active_holds(tenant_id):
                h_session = hold.get("session_id")
                h_subject = hold.get("subject_id")
                if h_session not in (None, session_id):
                    continue
                if h_subject not in (None, subject_id):
                    continue
                return True
            return False
        except Exception as e:
            logger.error(f"Error checking participant legal hold: {e}")
            return True

    def record_deletion_tombstone(self, tombstone_data: Dict[str, Any]) -> Dict[str, Any]:
        """Record minimal privacy-safe deletion audit tombstone."""
        if "tombstone_id" not in tombstone_data:
            tombstone_data["tombstone_id"] = str(uuid.uuid4())
        if "deleted_at" not in tombstone_data:
            tombstone_data["deleted_at"] = datetime.now(timezone.utc).isoformat()
        tombstone_data.setdefault("request_id", str(uuid.uuid4()))
        tombstone_data.setdefault("subject_id_hash", "")
        tombstone_data.setdefault("data_classes_deleted", [])
        tombstone_data.setdefault("records_deleted_count", 0)
        tombstone_data.setdefault("bytes_deleted_count", 0)
        tombstone_data.setdefault("initiated_by", "system")
        try:
            res = self.db.table("deletion_audit_tombstones").insert(tombstone_data).execute()
            persisted = res.data[0] if res.data else tombstone_data
            # Audit log
            self.record_audit_log({
                "tenant_id": tombstone_data["tenant_id"],
                "session_id": tombstone_data.get("session_id"),
                "actor_id": tombstone_data.get("initiated_by", "system"),
                "actor_role": "system",
                "action_type": "DELETION_EXECUTED",
                "details": {
                    "tombstone_id": persisted.get("tombstone_id"),
                    "data_classes_deleted": tombstone_data.get("data_classes_deleted"),
                    "records_deleted_count": tombstone_data.get("records_deleted_count"),
                    "bytes_deleted_count": tombstone_data.get("bytes_deleted_count"),
                },
            })
            return persisted
        except Exception as e:
            logger.warning(f"Error recording deletion tombstone: {e}")
            return tombstone_data

    def list_deletion_tombstones(self, tenant_id: str) -> List[Dict[str, Any]]:
        """List deletion audit tombstones for tenant."""
        try:
            res = (
                self.db.table("deletion_audit_tombstones")
                .select("*")
                .eq("tenant_id", tenant_id)
                .order("deleted_at", desc=True)
                .execute()
            )
            return res.data or []
        except Exception:
            return []

    def create_deletion_request(self, req_data: Dict[str, Any]) -> Dict[str, Any]:
        """Create a deletion request entry."""
        if "request_id" not in req_data:
            req_data["request_id"] = str(uuid.uuid4())
        if "requested_at" not in req_data:
            req_data["requested_at"] = datetime.now(timezone.utc).isoformat()
        if "status" not in req_data:
            req_data["status"] = "REQUESTED"
        req_data.setdefault("request_type", "DSR_ERASURE")
        req_data.setdefault("data_classes", ["ALL"])
        req_data.setdefault("requested_by", "system")
        try:
            res = self.db.table("deletion_requests").insert(req_data).execute()
            return res.data[0] if res.data else req_data
        except Exception as e:
            logger.warning(f"Error creating deletion request: {e}")
            return req_data

    def get_deletion_request(self, request_id: str, tenant_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
        """Fetch deletion request by ID."""
        try:
            query = self.db.table("deletion_requests").select("*").eq("request_id", request_id)
            if tenant_id:
                query = query.eq("tenant_id", tenant_id)
            res = query.execute()
            return res.data[0] if res.data else None
        except Exception:
            return None

    def update_deletion_request(self, request_id: str, update_data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Update deletion request status."""
        try:
            res = (
                self.db.table("deletion_requests")
                .update(update_data)
                .eq("request_id", request_id)
                .execute()
            )
            return res.data[0] if res.data else None
        except Exception:
            return None

    def purge_temporary_identity_artifacts(self, max_age_hours: int = 24) -> int:
        """
        Delete temporary reference identity embeddings older than max_age_hours (default 24h).
        Guarantees: maximum 24 hours retention for temporary biometric embeddings.
        """
        purged_count = 0
        try:
            threshold = datetime.now(timezone.utc) - timedelta(hours=max_age_hours)
            threshold_iso = threshold.isoformat()
            
            # Fetch candidates to purge
            res = (
                self.db.table("identity_embeddings")
                .select("*")
                .lt("created_at", threshold_iso)
                .execute()
            )
            candidates = res.data or []
            for item in candidates:
                u_id = item.get("user_id")
                # Check hold on user identity
                if not self.is_record_held(item.get("tenant_id", "ten-default"), None, u_id, "IDENTITY"):
                    self.db.table("identity_embeddings").delete().eq("user_id", u_id).execute()
                    purged_count += 1
            if purged_count > 0:
                logger.info(f"Purged {purged_count} temporary identity artifacts older than {max_age_hours}h.")
        except Exception as e:
            logger.warning(f"Error purging temporary identity artifacts: {e}")
        return purged_count

    def purge_session_records(self, session_id: str, tenant_id: str) -> int:
        """Purge database records for a session. Count only rows actually returned."""
        purged_count = 0
        tables = [
            "finalized_windows",
            "resource_projections",
            "answer_projections",
            "report_read_models",
            "session_summaries",
            "session_analytics",
            "participant_projections",
            "session_participants",
            "session_events",
        ]
        for tbl in tables:
            try:
                res = self.db.table(tbl).delete().eq("session_id", session_id).execute()
            except Exception as e:
                logger.error(f"Purge failed for table {tbl}: {e}")
                raise RuntimeError(f"Failed to purge {tbl} for session {session_id}: {e}")
            purged_count += len(getattr(res, "data", None) or [])
        return purged_count

    def purge_participant_records(self, session_id: str, participant_id: str, tenant_id: str) -> int:
        """Purge data for a specific participant within a session."""
        purged_count = 0
        tables_with_part = [
            ("finalized_windows", "participant_id"),
            ("answer_projections", "participant_id"),
            ("participant_projections", "participant_id"),
            ("session_participants", "user_id"),
            ("session_events", "participant_id"),
        ]
        for tbl, col in tables_with_part:
            try:
                res = (
                    self.db.table(tbl)
                    .delete()
                    .eq("session_id", session_id)
                    .eq(col, participant_id)
                    .execute()
                )
            except Exception as e:
                logger.error(f"Participant purge failed for table {tbl}: {e}")
                raise RuntimeError(
                    f"Failed to purge {tbl} for participant {participant_id}: {e}"
                )
            purged_count += len(getattr(res, "data", None) or [])
        return purged_count

    def invalidate_session_aggregates(self, session_id: str) -> int:
        """Drop derived report/summary rows so they rebuild without the erased subject."""
        removed = 0
        for tbl in ("report_read_models", "session_summaries"):
            res = self.db.table(tbl).delete().eq("session_id", session_id).execute()
            removed += len(getattr(res, "data", None) or [])
        return removed

    def scrub_participant_from_session_analytics(
        self, session_id: str, participant_id: str
    ) -> int:
        """Remove a participant from legacy analytics snapshots without touching others."""
        res = (
            self.db.table("session_analytics")
            .select("*")
            .eq("session_id", session_id)
            .execute()
        )
        updated = 0
        for row in getattr(res, "data", None) or []:
            timeline = row.get("metrics_timeline") or []
            changed = False
            for snapshot in timeline:
                students = snapshot.get("students") if isinstance(snapshot, dict) else None
                if isinstance(students, dict) and participant_id in students:
                    students.pop(participant_id)
                    changed = True

            at_risk = row.get("at_risk_students") or []
            kept = [
                entry
                for entry in at_risk
                if not (
                    entry.get("userId") == participant_id
                    or entry.get("user_id") == participant_id
                    or entry.get("participant_id") == participant_id
                )
            ]
            if len(kept) != len(at_risk):
                changed = True

            if changed:
                self.db.table("session_analytics").update(
                    {
                        "metrics_timeline": timeline,
                        "at_risk_students": kept,
                    }
                ).eq("session_id", session_id).execute()
                updated += 1
        return updated

    def purge_telemetry_older_than(self, max_age_days: int = 30) -> int:
        """Purge raw observation sample events older than max_age_days."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max_age_days)).isoformat()
        purged = 0
        try:
            res = self.db.table("session_events").delete().eq("event_type", "OBSERVATION_SAMPLE").lt("occurred_at", cutoff).execute()
            if res and hasattr(res, "data") and res.data:
                purged += len(res.data)
        except Exception as e:
            logger.debug(f"Telemetry purge note for session_events: {e}")
        return purged

    def purge_audit_logs_older_than(self, max_age_days: int = 180) -> int:
        """Purge security and audit logs older than max_age_days."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max_age_days)).isoformat()
        purged = 0
        try:
            res = self.db.table("audit_logs").delete().lt("created_at", cutoff).execute()
            if res and hasattr(res, "data") and res.data:
                purged += len(res.data)
        except Exception as e:
            logger.debug(f"Audit log purge note: {e}")
        return purged

    def purge_consents_older_than(self, max_age_days: int = 365) -> int:
        """Purge withdrawn consents older than max_age_days."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max_age_days)).isoformat()
        purged = 0
        try:
            res = self.db.table("consent_records").delete().eq("grant_or_decline", "DECLINE").lt("withdrawn_at", cutoff).execute()
            if res and hasattr(res, "data") and res.data:
                purged += len(res.data)
        except Exception as e:
            logger.debug(f"Consent purge note: {e}")
        return purged

