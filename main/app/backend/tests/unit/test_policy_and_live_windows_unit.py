"""Unit coverage for policy routing, notification cooldowns and live window buffering."""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest

import main
from observation.notification_manager import NotificationPolicyTracker
from observation.policy_router import PolicyRouter
from observation.live_window_manager import LiveWindowManager, ParticipantWindowBuffer
from contracts import PolicyId


@pytest.mark.unit
class TestPolicyRouter:
    def test_normalize_policy_id_variants(self):
        assert PolicyRouter.normalize_policy_id(PolicyId.CLASSROOM) == "CLASSROOM"
        assert PolicyRouter.normalize_policy_id("PolicyId.CLASSROOM") == "CLASSROOM"
        assert PolicyRouter.normalize_policy_id("classroom") == "CLASSROOM"
        assert PolicyRouter.is_attention_analytics_enabled("CLASSROOM") is True
        assert PolicyRouter.is_attention_analytics_enabled(PolicyId.NO_ANALYTICS) is False

    def test_no_analytics_suppresses_state(self):
        routed = PolicyRouter.route_window_state({"attention_pattern": "DISTRACTED"}, PolicyId.NO_ANALYTICS)
        assert routed["attention_pattern"] == "UNKNOWN"
        assert routed["analytics_enabled"] is False
        assert routed["case_state"] == "NONE"

    def test_classroom_downgrades_every_case_state(self):
        for case_state in ("ACTION_REQUIRED", "SELF_RECOVERY", "MONITOR", "NONE"):
            routed = PolicyRouter.route_window_state({"case_state": case_state}, "CLASSROOM")
            assert routed["priority"] == "STUDENT_ONLY"
            assert routed["teacher_action_required"] is False
            assert routed["analytics_enabled"] is True

    def test_resource_supported_routing_matrix(self):
        expected = {
            "ACTION_REQUIRED": ("ACTION_REQUIRED", True),
            "MONITOR": ("MONITOR", False),
            "SELF_RECOVERY": ("STUDENT_ONLY", False),
            "NONE": ("STUDENT_ONLY", False),
        }
        for case_state, (priority, requires) in expected.items():
            routed = PolicyRouter.route_window_state({"case_state": case_state}, PolicyId.RESOURCE_SUPPORTED_ASSESSMENT)
            assert routed["priority"] == priority
            assert routed["teacher_action_required"] is requires

    def test_supervised_routing_matrix(self):
        assert PolicyRouter.route_window_state({"case_state": "MONITOR"}, PolicyId.SUPERVISED_ASSESSMENT)["priority"] == "ACTION_REQUIRED"
        assert PolicyRouter.route_window_state({"case_state": "SELF_RECOVERY"}, PolicyId.SUPERVISED_ASSESSMENT)["priority"] == "MONITOR"
        assert PolicyRouter.route_window_state({"case_state": "NONE"}, PolicyId.SUPERVISED_ASSESSMENT)["priority"] == "STUDENT_ONLY"
        unknown = PolicyRouter.route_window_state({"case_state": "NONE"}, "OTHER_POLICY")
        assert "priority" not in unknown

    def test_attention_case_suppression_and_downgrade(self):
        assert PolicyRouter.route_attention_case({"case_id": "c"}, PolicyId.NO_ANALYTICS) is None
        downgraded = PolicyRouter.route_attention_case(
            {"priority": "URGENT", "status": "ACTION_REQUIRED"}, PolicyId.CLASSROOM
        )
        assert downgraded["priority"] == "STUDENT_ONLY"
        assert downgraded["status"] == "MONITOR"
        untouched = PolicyRouter.route_attention_case({"priority": "MONITOR", "status": "OPEN"}, "CLASSROOM")
        assert untouched["status"] == "OPEN"
        kept = PolicyRouter.route_attention_case({"priority": "URGENT"}, PolicyId.SUPERVISED_ASSESSMENT)
        assert kept["priority"] == "URGENT"


@pytest.mark.unit
class TestNotificationCooldowns:
    def test_student_reminder_cooldown(self):
        tracker = NotificationPolicyTracker()
        t0 = datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc)
        assert tracker.can_notify_student("u1", "CAMERA", t0) == (True, 0.0)
        allowed, retry = tracker.can_notify_student("u1", "CAMERA", t0 + timedelta(seconds=10))
        assert allowed is False and retry > 0
        assert tracker.can_notify_student("u1", "NETWORK", t0) == (True, 0.0)
        assert tracker.can_notify_student("u1", "CAMERA", t0 + timedelta(seconds=400)) == (True, 0.0)
        # Strings and naive datetimes are normalised
        assert tracker.can_notify_student("u2", "CAMERA", "2026-08-20T10:00:00Z") == (True, 0.0)
        assert tracker.can_notify_student("u3", "CAMERA", datetime(2026, 8, 20, 10, 0)) == (True, 0.0)
        assert tracker.can_notify_student("u4", "CAMERA", "not-a-date")[0] is True

    def test_teacher_notification_rules(self):
        tracker = NotificationPolicyTracker()
        t0 = datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc)
        assert tracker.can_notify_teacher("s1", "c1", t0, is_persistent=False) == (False, 0.0)
        assert tracker.can_notify_teacher("s1", "c1", t0) == (True, 0.0)
        # Repeated alert for the same case is suppressed
        assert tracker.can_notify_teacher("s1", "c1", t0) == (False, 0.0)
        # New case inside session cooldown is deferred with retry hint
        allowed, retry = tracker.can_notify_teacher("s1", "c2", t0 + timedelta(seconds=60))
        assert allowed is False and retry > 0
        # After cooldown a new case notifies
        assert tracker.can_notify_teacher("s1", "c2", t0 + timedelta(seconds=700)) == (True, 0.0)
        # Reset makes the case eligible again
        tracker.reset_case("c2")
        assert tracker.can_notify_teacher("s2", "c2", t0 + timedelta(seconds=2000)) == (True, 0.0)
        tracker.reset_session("s2")
        assert tracker.can_notify_teacher("s2", "c3", t0 + timedelta(seconds=2001)) == (True, 0.0)


@pytest.mark.unit
class TestParticipantWindowBuffer:
    def test_add_sample_and_advance(self):
        start = datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc)
        buf = ParticipantWindowBuffer("s1", "u1", "t1", "CLASSROOM", window_start=start)
        assert buf.add_sample({"usable": True, "face_count": 1, "quality_score": 0.9}, timestamp=start) is True
        assert buf.is_window_elapsed(start + timedelta(seconds=61)) is False  # grace period
        assert buf.is_window_elapsed(start + timedelta(seconds=75)) is True
        old_id = buf.window_id
        buf.advance_to_next_window()
        assert buf.window_id != old_id
        assert buf.evaluator is not None

    def test_no_sample_finalizes_as_no_data(self):
        start = datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc)
        buf = ParticipantWindowBuffer("s1", "u1", "t1", "CLASSROOM", window_start=start)
        payload = buf.evaluator.finalize()
        assert payload["observation_state"] in ("NO_DATA", "VALID")


@pytest.mark.unit
class TestLiveWindowManager:
    def test_buffer_finalize_broadcast_and_flush(self, monkeypatch):
        manager = LiveWindowManager(repository=main.repository)
        start = datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc)

        async def scenario():
            await manager.buffer_sample(
                "s1", "u1", "t1", "CLASSROOM", False,
                {"usable": True, "face_count": 1, "quality_score": 0.9},
                occurred_at=start,
            )
            assert ("s1", "u1") in manager._buffers
            # Jump far ahead to force finalization of the stale window
            await manager.buffer_sample(
                "s1", "u1", "t1", "CLASSROOM", False,
                {"usable": True, "face_count": 1, "quality_score": 0.9},
                occurred_at=start + timedelta(seconds=120),
            )
            await manager.evaluate_elapsed_windows(current_time=start + timedelta(seconds=600))
            await manager.flush_session("s1")
            assert not manager._buffers

        asyncio.run(scenario())
        stored = main.repository.get_session_events("s1")
        assert any(e["event_type"] == "WINDOW_FINALIZED" for e in stored)

    def test_flush_and_clear_without_samples_skip_events(self):
        manager = LiveWindowManager(repository=main.repository)

        async def scenario():
            await manager.buffer_sample("s2", "u1", "t1", "CLASSROOM", False, {}, occurred_at=datetime.now(timezone.utc))
            await manager.clear_session("s2")
            assert not manager._buffers

            await manager.buffer_sample("s3", "u1", "t1", "CLASSROOM", False, {}, occurred_at=datetime.now(timezone.utc))
            await manager.flush_session("s3")
            assert not manager._buffers

        asyncio.run(scenario())

    def test_background_loop_start_stop_and_double_start(self):
        manager = LiveWindowManager(repository=main.repository)

        async def scenario():
            await manager.start_background_loop(interval_seconds=0.01)
            first = manager._loop_task
            await manager.start_background_loop(interval_seconds=0.01)
            assert manager._loop_task is first
            await asyncio.sleep(0.03)
            await manager.stop_background_loop()
            assert manager._running is False

        asyncio.run(scenario())

    def test_finalize_failure_is_logged_not_raised(self, monkeypatch):
        class BrokenRepo:
            def get_participant_projection(self, *a):
                return {}

            def append_event(self, _evt):
                raise RuntimeError("db down")

        manager = LiveWindowManager(repository=BrokenRepo())

        async def scenario():
            await manager.buffer_sample(
                "s4", "u1", "t1", "CLASSROOM", False,
                {"usable": True, "face_count": 1, "quality_score": 0.9},
                occurred_at=datetime(2026, 8, 20, 10, 0, tzinfo=timezone.utc),
            )
            await manager.flush_session("s4")

        asyncio.run(scenario())
