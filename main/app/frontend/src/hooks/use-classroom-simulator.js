// src/hooks/use-classroom-simulator.js
// Workstream W7: 50-Participant Classroom Simulator with Correlated Outages & Self-Recovery

import { useEffect, useRef } from "react";

const SIM_COUNT = 50;
const SIM_PREFIX = "usr-sim-";
const METRICS_INTERVAL_MS = 1000; // 1.0s Demo Clock
const DEFAULT_TENANT_ID = "ten-00000001";

function resolveTenantId() {
  try {
    if (typeof sessionStorage === "undefined") return DEFAULT_TENANT_ID;
    const raw = sessionStorage.getItem("chronos_user");
    if (!raw) return DEFAULT_TENANT_ID;
    return JSON.parse(raw)?.app_metadata?.tenant_id || DEFAULT_TENANT_ID;
  } catch {
    return DEFAULT_TENANT_ID;
  }
}

export function isSimulatedStudentId(id) {
  return String(id || "").startsWith(SIM_PREFIX) || String(id || "").startsWith("sim_");
}

export function canRunClassroomSimulator({
  isProduction = import.meta.env.PROD,
  enabledFlag = import.meta.env.VITE_ENABLE_CLASSROOM_SIMULATOR,
  role =
    typeof sessionStorage !== "undefined"
      ? sessionStorage.getItem("chronos_role")
      : null,
} = {}) {
  return !isProduction && enabledFlag === "true" && role === "teacher";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getScenarioPhase(tick, studentIndex) {
  // Correlated outage cluster (students 21 to 30) during ticks 15 to 25
  if (studentIndex >= 21 && studentIndex <= 30 && tick >= 15 && tick <= 25) {
    return "correlated_network_outage";
  }

  // 75% of class is steady attentive
  if (studentIndex % 4 !== 0) {
    return "attentive";
  }

  // 15% intermittent distraction with self-recovery
  const cycleLength = 20;
  const offset = (studentIndex * 3) % cycleLength;
  const phaseTick = (tick + offset) % cycleLength;

  if (phaseTick < 10) return "attentive";
  if (phaseTick < 14) return "distracted";
  if (phaseTick < 16) return "technical_camera";
  return "recovery";
}

function buildObservationEnvelope(
  sessionId,
  userId,
  scenario,
  studentIndex,
  tenantId,
) {
  const t = Date.now() / 1000;
  const jitter =
    Math.sin(t * 1.11 + studentIndex * 0.67) * 0.035 +
    Math.cos(t * 0.73 + studentIndex * 0.31) * 0.02;

  let baseScore = 0.88;
  let yaw = Math.sin(t * 0.9 + studentIndex * 0.4) * 5;
  let pitch = Math.cos(t * 0.8 + studentIndex * 0.29) * 3;
  let faceCount = 1;
  let qualityScore = 0.92;
  const technicalReasons = [];
  let usable = true;

  if (scenario === "attentive" || scenario === "recovery") {
    baseScore = 0.88;
    yaw = (studentIndex % 2 === 0 ? 2 : -2) + jitter * 10;
    pitch = 1 + jitter * 5;
  } else if (scenario === "distracted") {
    baseScore = 0.55;
    yaw = (studentIndex % 2 === 0 ? -28 : 28); // >= 20 deg cue exposure
    pitch = 8;
  } else if (scenario === "technical_camera") {
    baseScore = 0.4;
    usable = false;
    faceCount = 0;
    technicalReasons.push("CAMERA_UNAVAILABLE");
  } else if (scenario === "correlated_network_outage") {
    baseScore = 0.2;
    usable = false;
    technicalReasons.push("NETWORK_DISCONNECTED");
  }

  const score = clamp(baseScore + jitter, 0.1, 0.98);
  const nowIso = new Date().toISOString();
  const cameraActive = scenario !== "technical_camera";
  const orientationAway = scenario === "distracted";
  const cueAway = scenario === "distracted";
  const roundedYaw = Number(yaw.toFixed(1));
  const roundedPitch = Number(pitch.toFixed(1));

  return {
    type: "metrics",
    event_id: `sim_evt_${userId}_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    event_type: "OBSERVATION_SAMPLE",
    schema_version: 1,
    tenant_id: tenantId,
    session_id: sessionId,
    participant_id: userId,
    actor_id: userId,
    actor_role: "participant",
    source: "camera",
    occurred_at: nowIso,
    received_at: nowIso,
    policy_id: "RESOURCE_SUPPORTED_ASSESSMENT",
    is_demo: true,
    user_id: userId,
    score: Number(score.toFixed(3)),
    is_simulated: true,
    payload: {
      sample_id: `samp_${userId}_${Date.now()}`,
      sample_timestamp: nowIso,
      usable,
      camera_active: cameraActive,
      face_count: faceCount,
      quality_score: qualityScore,
      yaw_deg: roundedYaw,
      pitch_deg: roundedPitch,
      roll_deg: 0.0,
      orientation_away: orientationAway,
      cue_away: cueAway,
      head_pose: {
        yaw_deg: roundedYaw,
        pitch_deg: roundedPitch,
        roll_deg: 0.0,
      },
      technical_reasons: technicalReasons,
      is_page_hidden: false,
    },
  };
}

/**
 * Streams realistic 50-student classroom telemetry over WebSockets using the 1s demo clock.
 */
export default function useClassroomSimulator(sessionId, enabled) {
  const socketsRef = useRef([]);
  const intervalsRef = useRef([]);

  useEffect(() => {
    if (!sessionId || !enabled || !canRunClassroomSimulator()) {
      socketsRef.current.forEach((ws) => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
      intervalsRef.current.forEach((timer) => clearInterval(timer));
      socketsRef.current = [];
      intervalsRef.current = [];
      return;
    }

    const wsBase =
      import.meta.env.VITE_BACKEND_WS_URL || "ws://localhost:8000";
    const tenantId = resolveTenantId();

    for (let i = 1; i <= SIM_COUNT; i += 1) {
      const padded = String(i).padStart(2, "0");
      const userId = `${SIM_PREFIX}${padded}`;
      const simToken = `mock-jwt:${userId}:${tenantId}:student`;
      const url = `${wsBase}/ws/engagement/${sessionId}?token=${simToken}`;

      let ws = null;
      try {
        ws = new WebSocket(url);
        socketsRef.current.push(ws);
      } catch {
        continue;
      }

      let tick = 0;

      ws.onopen = () => {
        const timer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          tick += 1;
          const scenario = getScenarioPhase(tick, i);
          const message = buildObservationEnvelope(
            sessionId,
            userId,
            scenario,
            i,
            tenantId,
          );

          try {
            ws.send(JSON.stringify(message));
          } catch {
            // socket send error ignored
          }
        }, METRICS_INTERVAL_MS);

        intervalsRef.current.push(timer);
      };

      ws.onerror = () => {};
    }

    return () => {
      socketsRef.current.forEach((ws) => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
      intervalsRef.current.forEach((timer) => clearInterval(timer));
      socketsRef.current = [];
      intervalsRef.current = [];
    };
  }, [sessionId, enabled]);
}
