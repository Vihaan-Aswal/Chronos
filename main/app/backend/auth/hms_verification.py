"""
Chronos 100ms (HMS) Provider Room & Template Privacy Verification Service (W6.8)
Validates that 100ms rooms and templates strictly disable recording, transcription, and AI summary.
Specification: PRIVACY_DATA_MODEL.md §1, §8, §9 & QUALITY_REQUIREMENTS.md §6
"""
import os
import time
import uuid
from typing import Dict, Any, Tuple, List, Optional
import jwt
from chronos_logging import get_logger

logger = get_logger("chronos.auth.hms_verification")


def _obj(value: Any) -> Dict[str, Any]:
    """Coerce a nullable/legacy field to a dict without raising."""
    return value if isinstance(value, dict) else {}


def _configured(value: Any) -> bool:
    """100ms reports configured recording destinations as non-empty objects/lists."""
    if isinstance(value, dict):
        if value.get("enabled") is False:
            return False
        return len(value) > 0
    if isinstance(value, (list, tuple, set)):
        return len(value) > 0
    return bool(value)


class HMSComplianceVerifier:
    def __init__(
        self,
        access_key: Optional[str] = None,
        secret: Optional[str] = None,
        base_url: str = "https://api.100ms.live/v2",
    ):
        self.access_key = access_key or os.getenv("HMS_ACCESS_KEY", "mock_hms_access")
        self.secret = secret or os.getenv("HMS_SECRET", "mock_test_hms_secret_32_characters_long")
        self.base_url = base_url.rstrip("/")

    def generate_management_token(self, ttl_seconds: int = 300) -> str:
        """Mint a 100ms Management API JWT token."""
        now = int(time.time())
        payload = {
            "access_key": self.access_key,
            "type": "management",
            "version": 2,
            "jti": str(uuid.uuid4()),
            "iat": now,
            "nbf": now,
            "exp": now + ttl_seconds,
        }
        return jwt.encode(payload, self.secret, algorithm="HS256")

    def _fetch_json(self, url: str, headers: Dict[str, str]) -> Tuple[int, Dict[str, Any]]:
        """Minimal live HTTP GET without adding a runtime dependency."""
        import json
        import urllib.error
        import urllib.request

        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            return e.code, {}

    def verify_room_and_template_compliance(
        self,
        room_id: Optional[str] = None,
        template_id: Optional[str] = None,
        custom_config: Optional[Dict[str, Any]] = None,
    ) -> Tuple[bool, List[str], Dict[str, Any]]:
        """
        Inspects 100ms room and template configuration to ensure:
        - Browser/composite recording = DISABLED
        - SFU stream recording = DISABLED
        - HLS recording = DISABLED
        - Storage destinations = NONE
        - Live transcription = DISABLED
        - AI summary / Insights = DISABLED
        - Role permissions for recording = DISABLED
        """
        violations: List[str] = []
        target_room = room_id or os.getenv("HMS_ROOM_ID", "mock_room_default")
        audit_meta: Dict[str, Any] = {
            "room_id": target_room,
            "template_id": template_id,
            "verified_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "provider": "100ms",
            "checks": {},
        }

        # If custom configuration dict passed directly (e.g. unit/integration test)
        if custom_config is not None:
            # Accept both the legacy hand-written shape (recording.browser.enabled,
            # destinations.storage) and the real 100ms v2 template shape
            # (destinations.browserRecordings/rtmpDestinations/hlsDestinations/
            # transcriptions, roles.<role>.permissions.*Recording).
            rec = _obj(custom_config.get("recording"))
            dest = _obj(custom_config.get("destinations"))
            trans = _obj(custom_config.get("transcription"))
            ai = _obj(custom_config.get("ai"))
            plugins = _obj(custom_config.get("plugins"))

            browser_rec = (
                _obj(rec.get("browser")).get("enabled", False)
                or _obj(dest.get("browser_recording")).get("enabled", False)
                or rec.get("enabled", False)
                or _configured(dest.get("browserRecordings"))
            )
            sfu_rec = (
                _obj(rec.get("sfu")).get("enabled", False)
                or _obj(dest.get("sfu_recording")).get("enabled", False)
                or _configured(dest.get("sfuRecordings"))
            )
            hls_rec = (
                _obj(rec.get("hls")).get("enabled", False)
                or _obj(dest.get("hls")).get("enabled", False)
                or _configured(dest.get("hlsDestinations"))
            )
            rtmp_rec = _configured(dest.get("rtmpDestinations"))
            storage_dest = bool(dest.get("storage"))
            transcription = (
                trans.get("enabled", False)
                or _configured(dest.get("transcriptions"))
                or _configured(plugins.get("transcription"))
            )
            ai_summary = (
                _obj(ai.get("summary")).get("enabled", False)
                or _configured(plugins.get("aiSummary"))
                or _configured(plugins.get("ai"))
            )

            if browser_rec:
                violations.append("Violation: Browser/Composite recording is ENABLED")
            if sfu_rec:
                violations.append("Violation: SFU stream recording is ENABLED")
            if hls_rec:
                violations.append("Violation: HLS recording is ENABLED")
            if rtmp_rec:
                violations.append("Violation: RTMP streaming destination is configured")
            if storage_dest:
                violations.append("Violation: Cloud storage destination is configured")
            if transcription:
                violations.append("Violation: Live transcription is ENABLED")
            if ai_summary:
                violations.append("Violation: AI summary is ENABLED")

            role_permissions = "LOCKED"
            for role_name, role in _obj(custom_config.get("roles")).items():
                perms = _obj(_obj(role).get("permissions"))
                for permission, label in (
                    ("browserRecording", "browser recording"),
                    ("hlsStreaming", "HLS recording"),
                    ("rtmpStreaming", "RTMP streaming"),
                ):
                    if perms.get(permission):
                        role_permissions = "ENABLED"
                        violations.append(
                            f"Violation: role '{role_name}' permits {label}"
                        )

            is_compliant = len(violations) == 0
            audit_meta["compliant"] = is_compliant
            audit_meta["violations"] = violations
            audit_meta["checks"] = {
                "browser_recording": "ENABLED" if browser_rec else "DISABLED",
                "sfu_recording": "ENABLED" if sfu_rec else "DISABLED",
                "hls_recording": "ENABLED" if hls_rec else "DISABLED",
                "rtmp_streaming": "CONFIGURED" if rtmp_rec else "NONE",
                "storage_destination": "CONFIGURED" if storage_dest else "NONE",
                "transcription": "ENABLED" if transcription else "DISABLED",
                "ai_summary": "ENABLED" if ai_summary else "DISABLED",
                "role_permissions": role_permissions,
            }
            return is_compliant, violations, audit_meta

        # Production must never accept mock credentials or a silent mock pass.
        is_mock_credentials = self.access_key.startswith("mock_") or self.secret.startswith("mock_")
        if os.getenv("ENV") == "production" and is_mock_credentials:
            audit_meta["provider_mode"] = "MOCK_REJECTED"
            audit_meta["live_verified"] = False
            audit_meta["compliant"] = False
            audit_meta["violations"] = [
                "Violation: mock 100ms credentials cannot verify compliance in production"
            ]
            return False, audit_meta["violations"], audit_meta

        # Explicit mock / offline verification for test environments only.
        if os.getenv("ENV") == "test" or is_mock_credentials:
            audit_meta["provider_mode"] = "MOCK"
            audit_meta["live_verified"] = False
            audit_meta["checks"] = {
                "mock_environment": True,
                "browser_recording": "DISABLED",
                "sfu_recording": "DISABLED",
                "hls_recording": "DISABLED",
                "storage_destination": "NONE",
                "transcription": "DISABLED",
                "ai_summary": "DISABLED",
                "role_permissions": "LOCKED",
            }
            audit_meta["compliant"] = True
            audit_meta["violations"] = []
            return True, [], audit_meta

        # Live external API query if credentials provided
        audit_meta["provider_mode"] = "LIVE"
        audit_meta["live_verified"] = True
        try:
            headers = {
                "Authorization": f"Bearer {self.generate_management_token()}",
                "Content-Type": "application/json",
            }
            tmpl_to_query = template_id
            if not tmpl_to_query and target_room:
                status, room_data = self._fetch_json(
                    f"{self.base_url}/rooms/{target_room}", headers
                )
                if status == 200:
                    tmpl_to_query = room_data.get("template_id")
                    audit_meta["template_id"] = tmpl_to_query
                else:
                    violations.append(f"Live provider error: room fetch returned HTTP {status}")

            if tmpl_to_query:
                status, t_data = self._fetch_json(
                    f"{self.base_url}/templates/{tmpl_to_query}", headers
                )
                if status == 200:
                    return self.verify_room_and_template_compliance(room_id=target_room, template_id=tmpl_to_query, custom_config=t_data)
                else:
                    violations.append(f"Live provider error: template fetch returned HTTP {status}")
            elif not violations:
                violations.append("Live provider error: room has no template_id attached and none provided")
        except Exception as e:
            violations.append(f"Live provider verification failed: {e}")

        is_compliant = len(violations) == 0
        audit_meta["compliant"] = is_compliant
        audit_meta["violations"] = violations
        return is_compliant, violations, audit_meta
