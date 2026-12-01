"""
Chronos JWT Validator - Supabase Bearer Token & Test Verification
"""
import hashlib
import os
import threading
import time
from typing import Any, Dict, Optional

import jwt
from fastapi import HTTPException, status

from auth.context import AuthContext, UserRole
from chronos_logging import get_logger

logger = get_logger("chronos.auth.jwt")

DEFAULT_TENANT_ID = "ten-00000001"
REMOTE_VERIFY_CACHE_TTL_SECONDS = 60


class JWTValidationError(HTTPException):
    def __init__(self, detail: str, status_code: int = status.HTTP_401_UNAUTHORIZED):
        super().__init__(
            status_code=status_code,
            detail=detail,
            headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
        )


class JWTValidator:
    """Validates Supabase Bearer JWTs and generates AuthContext.

    Supabase signs session tokens with ``SUPABASE_JWT_SECRET`` (HS256) or, on
    newer projects, with asymmetric keys that this service does not hold. When
    no HS256 secret is configured, the token is verified through Supabase Auth
    with the service-role client. The service-role key is never used as a token
    signing secret.
    """

    def __init__(
        self,
        jwt_secret: Optional[str] = None,
        expected_issuer: Optional[str] = None,
        expected_audience: Optional[str] = None,
        leeway_seconds: int = 10,
        supabase_client: Optional[Any] = None,
    ):
        self.jwt_secret = jwt_secret if jwt_secret is not None else os.getenv("SUPABASE_JWT_SECRET")
        self.expected_issuer = expected_issuer
        self.expected_audience = expected_audience
        self.leeway_seconds = leeway_seconds
        self._supabase_client = supabase_client
        self._remote_cache: Dict[str, tuple[float, AuthContext]] = {}
        self._remote_lock = threading.Lock()

    @property
    def is_test_mode(self) -> bool:
        return os.getenv("ENV") == "test" or os.getenv("MOCK_AUTH", "0") == "1"

    @property
    def is_production(self) -> bool:
        return os.getenv("ENV") == "production"

    def _get_supabase_client(self) -> Any:
        if self._supabase_client is not None:
            return self._supabase_client

        url = os.getenv("SUPABASE_URL")
        key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
        if not url or not key:
            raise JWTValidationError(
                "Server authentication verifier is not configured: set SUPABASE_JWT_SECRET "
                "or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY"
            )

        from supabase import create_client

        self._supabase_client = create_client(url, key)
        return self._supabase_client

    def decode_and_validate(self, token: str) -> AuthContext:
        """Decode and rigorously validate signature, expiration, audience, and claims."""
        if not token or not isinstance(token, str):
            raise JWTValidationError("Missing or invalid authorization token")

        token = token.strip()
        if token.startswith("Bearer "):
            token = token[7:].strip()

        if token.startswith("mock-jwt:"):
            if self.is_production:
                raise JWTValidationError("Mock authentication tokens are disabled in production")
            if self.is_test_mode:
                return self._handle_mock_token(token)
            raise JWTValidationError("Mock authentication tokens are disabled")

        try:
            unverified_header = jwt.get_unverified_header(token)
        except jwt.PyJWTError:
            return self._verify_remote(token)

        alg = unverified_header.get("alg")
        if not alg or alg.lower() == "none" or alg not in (
            "HS256",
            "HS384",
            "HS512",
            "RS256",
        ):
            logger.warning("Rejected token with unauthorized algorithm", extra={"alg": alg})
            raise JWTValidationError("Unsupported or insecure signing algorithm")

        # Asymmetric tokens, or HS tokens with no configured secret, are verified
        # by Supabase Auth rather than by guessing a key.
        if self.jwt_secret is None or not alg.startswith("HS"):
            return self._verify_remote(token)

        try:
            options = {
                "verify_signature": True,
                "verify_exp": True,
                "verify_nbf": True,
                "verify_iat": True,
                "verify_aud": False,  # Custom check below
                "require": ["exp", "iat", "sub"],
            }

            claims = jwt.decode(
                token,
                self.jwt_secret,
                algorithms=["HS256", "HS384", "HS512"],
                options=options,
                leeway=self.leeway_seconds,
            )

            self._verify_audience_and_issuer(claims)
            return self._build_auth_context(claims)

        except jwt.ExpiredSignatureError:
            logger.info("Authentication failed: Token expired")
            raise JWTValidationError("Token signature has expired")
        except jwt.ImmatureSignatureError:
            logger.info("Authentication failed: Token not yet valid")
            raise JWTValidationError("Token is not yet valid (nbf)")
        except jwt.InvalidAudienceError:
            logger.info("Authentication failed: Audience mismatch")
            raise JWTValidationError("Token audience mismatch")
        except jwt.InvalidIssuerError:
            logger.info("Authentication failed: Issuer mismatch")
            raise JWTValidationError("Token issuer mismatch")
        except jwt.InvalidAlgorithmError:
            logger.warning("Authentication failed: Invalid algorithm")
            raise JWTValidationError("Unsupported or insecure token algorithm")
        except HTTPException:
            raise
        except jwt.PyJWTError as e:
            logger.warning(f"Authentication failed: Invalid token ({str(e)})")
            raise JWTValidationError(f"Invalid token: {str(e)}")
        except Exception as e:
            logger.error(f"Unexpected token validation error: {str(e)}")
            raise JWTValidationError("Authentication credential validation error")

    def _verify_audience_and_issuer(self, claims: Dict[str, Any]) -> None:
        if self.expected_audience:
            token_aud = claims.get("aud")
            if isinstance(token_aud, list):
                if self.expected_audience not in token_aud:
                    raise JWTValidationError("Token audience mismatch")
            elif token_aud != self.expected_audience:
                raise JWTValidationError("Token audience mismatch")

        if self.expected_issuer:
            token_iss = claims.get("iss")
            if token_iss != self.expected_issuer:
                raise JWTValidationError("Token issuer mismatch")

    def _verify_remote(self, token: str) -> AuthContext:
        """Verify a token with Supabase Auth and cache the result briefly."""
        cache_key = hashlib.sha256(token.encode("utf-8")).hexdigest()
        now = time.monotonic()
        with self._remote_lock:
            cached = self._remote_cache.get(cache_key)
            if cached and cached[0] > now:
                return cached[1]

        try:
            response = self._get_supabase_client().auth.get_user(token)
        except HTTPException:
            raise
        except Exception as e:
            logger.info(f"Remote Supabase token verification failed: {e}")
            raise JWTValidationError("Invalid or expired authentication token")

        context = self._build_auth_context(self._remote_response_to_claims(response))

        with self._remote_lock:
            self._remote_cache[cache_key] = (now + REMOTE_VERIFY_CACHE_TTL_SECONDS, context)
        return context

    @staticmethod
    def _remote_response_to_claims(response: Any) -> Dict[str, Any]:
        data = response
        if hasattr(data, "user") and getattr(data, "user") is not None:
            data = data.user
        if hasattr(data, "model_dump"):
            data = data.model_dump()
        elif hasattr(data, "dict"):
            data = data.dict()

        if isinstance(data, dict) and "user" in data and "id" not in data:
            data = data["user"]

        if not isinstance(data, dict):
            raise JWTValidationError("Invalid response from Supabase Auth verifier")

        return {
            "sub": data.get("id") or data.get("sub"),
            "email": data.get("email"),
            "app_metadata": data.get("app_metadata") or {},
            "aud": data.get("aud"),
            "role": data.get("role"),
            "iat": data.get("last_sign_in_at"),
        }

    def _build_auth_context(self, claims: Dict[str, Any]) -> AuthContext:
        user_id = claims.get("sub")
        if not user_id:
            raise JWTValidationError("Token 'sub' claim missing")

        aud = claims.get("aud")
        top_level_role = claims.get("role", "")
        app_metadata = claims.get("app_metadata") or {}

        is_service_role = aud == "service_role" or top_level_role == "service_role"

        # Only app_metadata is trusted for authorisation. user_metadata is
        # user-editable and must never grant a role or tenant.
        tenant_id = app_metadata.get("tenant_id") or DEFAULT_TENANT_ID

        role_candidates = [app_metadata.get("role")]
        if is_service_role:
            role_candidates.append(UserRole.SERVICE_ROLE.value)

        resolved_role = next(
            (str(r) for r in role_candidates if r), UserRole.STUDENT.value
        )

        valid_roles = [r.value for r in UserRole]
        if resolved_role not in valid_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Invalid role in token claims: '{resolved_role}'",
            )

        return AuthContext(
            user_id=str(user_id),
            tenant_id=str(tenant_id),
            role=str(resolved_role),
            email=claims.get("email"),
            is_service_role=is_service_role,
            claims=claims,
        )

    def _handle_mock_token(self, token: str) -> AuthContext:
        """Parses test fixture token in format: mock-jwt:<user_id>:<tenant_id>:<role>"""
        parts = token.split(":")
        user_id = parts[1] if len(parts) > 1 else "usr-mock-001"
        tenant_id = parts[2] if len(parts) > 2 else "ten-mock-001"
        role = parts[3] if len(parts) > 3 else UserRole.STUDENT.value

        valid_roles = [r.value for r in UserRole]
        if role not in valid_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Invalid role in token claims: '{role}'",
            )

        return AuthContext(
            user_id=user_id,
            tenant_id=tenant_id,
            role=role,
            email=f"{user_id}@mock.test",
            is_service_role=(role == UserRole.SERVICE_ROLE.value),
            claims={"sub": user_id, "mock": True, "tenant_id": tenant_id, "role": role},
        )
