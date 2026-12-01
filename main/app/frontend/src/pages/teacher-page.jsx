// src/pages/TeacherPage.jsx

import { Link, useLocation, useSearchParams, useNavigate } from "react-router-dom";
import { useState, useRef, useEffect, useCallback } from "react";

import useTeacherWebSocket from "../hooks/use-teacher-websocket";
import useClassroomSimulator, {
  canRunClassroomSimulator,
  isSimulatedStudentId,
} from "../hooks/use-classroom-simulator.js";
import HMSMeeting from "../meeting/hms-meeting.jsx";
import JoinScreen from "../components/join-screen.jsx";
import RoomBar from "../components/teacher/room-bar.jsx";
import StatusStrip from "../components/teacher/status-strip.jsx";
import StudentRow from "../components/teacher/student-row.jsx";
import { kindFor } from "../components/app/student-kind.js";
import Modal from "../components/app/modal.jsx";
import EmptyState from "../components/app/empty-state.jsx";
import ReadyLayout from "../components/app/ready-layout.jsx";
import AppHeader from "../components/app/app-header.jsx";
import AppFooter from "../components/app/app-footer.jsx";

import SessionReport from "../components/session-report.jsx";
import AssessmentManagementModal from "../components/teacher/assessment-management-modal.jsx";
import CaseTriageRail from "../components/teacher/case-triage-rail.jsx";
import {
  sendTeacherAction,
  sendBatchTeacherAction,
  fetchSessionCases,
} from "../api/teacher-actions.js";
import { triggerLiveness } from "../api/liveness.js";
import { apiFetch } from "../api/http.js";
import "../styles/app-system.css";
import "../styles/readiness.css";
import "../styles/room.css";

const END_SESSION_TIMEOUT_MS = 5000;

export default function TeacherPage() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();

  let user = location.state?.user;
  if (!user) {
    try {
      const raw = sessionStorage.getItem("chronos_user");
      if (raw) user = JSON.parse(raw);
    } catch {
      user = null;
    }
  }

  const sessionIdFromUrl = params.get("sessionId");
  const [sessionId, setSessionId] = useState(
    sessionIdFromUrl || "default-session",
  );
  const userName = user?.email || "Teacher";
  const teacherId = user?.id || "";
  const readinessCompleted = location.state?.readinessCompleted === true;

  // Dev-only design fixture: ?preview=live opens the live shell without a camera.
  // Production builds fold import.meta.env.DEV to false, so this never ships.
  const previewLive = import.meta.env.DEV && params.get("preview") === "live";
  const simulatorAvailable = canRunClassroomSimulator();
  const [inMeeting, setInMeeting] = useState(previewLive);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [sessionData, setSessionData] = useState(null);
  const [showAssessmentModal, setShowAssessmentModal] = useState(false);
  const [strictMode, setStrictMode] = useState(false);
  /** Lenient class vs strict exam engagement (student-side scoring). */
  const [classContextMode, setClassContextMode] = useState("class");
  const [simulateClassroom, setSimulateClassroom] = useState(false);
  const [showFlaggedOnly, setShowFlaggedOnly] = useState(true);
  const [ignoredUserIds, setIgnoredUserIds] = useState(new Set());
  const [removedUserIds, setRemovedUserIds] = useState(new Set());
  const [railOpen, setRailOpen] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 1200px)").matches,
  );
  const [sideRailTab, setSideRailTab] = useState("students"); // "students" | "cases"
  const [messageFor, setMessageFor] = useState(null);
  const [messageText, setMessageText] = useState("");
  const [messageError, setMessageError] = useState("");
  const [messageSending, setMessageSending] = useState(false);
  const [removeFor, setRemoveFor] = useState(null);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [leaveSignal, setLeaveSignal] = useState(0);
  const [actionNotes, setActionNotes] = useState({});
  const navigate = useNavigate();

  const sessionStartRef = useRef(previewLive ? new Date() : null);
  const metricsHistoryRef = useRef([]);
  const readinessAutoJoinRef = useRef(false);
  const railToggleButtonRef = useRef(null);
  const isMountedRef = useRef(true);
  const livenessRequestIdRef = useRef(0);

  const { connected, students, cases = [], setCases } = useTeacherWebSocket(sessionId);

  const [showDisconnect, setShowDisconnect] = useState(false);
  useEffect(() => {
    const targetVisible = inMeeting && !connected;
    const delay = targetVisible ? 2000 : 0;
    const t = setTimeout(() => setShowDisconnect(targetVisible), delay);
    return () => clearTimeout(t);
  }, [inMeeting, connected]);
  useClassroomSimulator(sessionId, inMeeting && simulateClassroom && simulatorAvailable);

  // Fetch the server's initial triage cases for this session.
  useEffect(() => {
    if (!sessionId || !inMeeting) return;
    fetchSessionCases(sessionId)
      .then((res) => {
        if (res && Array.isArray(res.cases) && typeof setCases === "function") {
          setCases(res.cases);
        }
      })
      .catch((err) => console.warn("Failed to fetch initial cases:", err));
  }, [sessionId, inMeeting, setCases]);

  const handleBatchAction = async ({
    caseIds,
    actionType,
    note,
    snoozeDurationMinutes,
  }) => {
    try {
      await sendBatchTeacherAction(sessionId, {
        caseIds,
        actionType,
        note,
        snoozeDurationMinutes,
      });
      const res = await fetchSessionCases(sessionId);
      if (res && Array.isArray(res.cases) && typeof setCases === "function") {
        setCases(res.cases);
      }
    } catch (err) {
      console.error("Batch teacher action failed:", err);
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const allStudents = Object.entries(students)
    .filter(([uid]) => !removedUserIds.has(uid))
    .map(([uid, data]) => ({ userId: uid, ...data }));

  const isFlagged = (s) => {
    if (ignoredUserIds.has(s.userId)) return false;
    const hasIdentityIssue =
      s.identityStatus === "mismatch" && (s.identityMismatchCount || 0) >= 2;
    const isActionRequired =
      s.caseState === "ACTION_REQUIRED" || (s.warningStreak || 0) >= 3;
    const isMonitor = s.caseState === "MONITOR" || (s.warningStreak || 0) >= 2;
    const hasTabSwitch =
      (s.antiCheatViolations || 0) > 0 && s.lastViolationType === "tab_switch";
    const hasMultiFace = s.multiFaceDetected === true;
    const hasPresenceFail =
      s.livenessFailed === true ||
      s.activePresenceState === "QUALITY_FAIL" ||
      s.activePresenceState === "TIMED_OUT";
    return (
      isActionRequired ||
      isMonitor ||
      hasIdentityIssue ||
      hasTabSwitch ||
      hasMultiFace ||
      hasPresenceFail ||
      s.strikes >= 3 ||
      s.disengaged
    );
  };

  const studentArray = showFlaggedOnly
    ? allStudents.filter(isFlagged)
    : allStudents;

  const severityScore = (s) => {
    const hasIdentity =
      s.identityStatus === "mismatch" && (s.identityMismatchCount || 0) >= 2;
    const isActionRequired =
      s.caseState === "ACTION_REQUIRED" || (s.warningStreak || 0) >= 3;
    const hasMultiFace = s.multiFaceDetected === true;
    if (isActionRequired || hasIdentity) return 3;
    if (s.caseState === "MONITOR" || hasMultiFace) return 2;
    if (s.caseState === "SELF_RECOVERY" || (s.warningStreak || 0) >= 1) return 1;
    return 0;
  };

  const sortedStudents = [...studentArray].sort(
    (a, b) => severityScore(b) - severityScore(a),
  );

  const noteFor = useCallback((userId, text) => {
    setActionNotes((prev) => ({ ...prev, [userId]: text }));
    window.setTimeout(() => {
      setActionNotes((prev) => {
        if (!prev[userId]) return prev;
        const next = { ...prev };
        delete next[userId];
        return next;
      });
    }, 5000);
  }, []);

  const handleMarkEngaged = async (userId) => {
    try {
      await sendTeacherAction(sessionId, userId, "mark_engaged");
      noteFor(userId, "Marked engaged.");
    } catch (err) {
      console.error(err);
      noteFor(userId, "Could not mark engaged. Check the connection.");
    }
  };

  const handleIgnore = (userId) => {
    setIgnoredUserIds((prev) => new Set([...prev, userId]));
    noteFor(userId, "Ignored for now. The signal stays in the record.");
  };

  const handleRemove = (userId) => setRemoveFor(userId);

  const confirmRemove = () => {
    const userId = removeFor;
    if (!userId) return;
    setRemovedUserIds((prev) => new Set([...prev, userId]));
    sendTeacherAction(sessionId, userId, "remove").catch(() => {});
    setRemoveFor(null);
  };

  const handleMessage = (userId) => {
    setMessageFor(userId);
    setMessageText("");
    setMessageError("");
  };

  const sendMessage = async () => {
    const text = messageText.trim();
    if (!text || !messageFor) return;
    setMessageSending(true);
    setMessageError("");
    try {
      await sendTeacherAction(sessionId, messageFor, "message", text);
      noteFor(messageFor, "Message sent.");
      setMessageFor(null);
    } catch (err) {
      console.error(err);
      setMessageError(
        "The message did not send. Check the connection and try again.",
      );
    } finally {
      setMessageSending(false);
    }
  };

  const requestEndSession = () => setEndConfirmOpen(true);

  const confirmEndSession = () => {
    setEndConfirmOpen(false);
    setLeaveSignal((value) => value + 1);
  };

  const [livenessLoading, setLivenessLoading] = useState(false);
  const handleCheckEngagement = async (userId = null) => {
    const requestId = livenessRequestIdRef.current + 1;
    livenessRequestIdRef.current = requestId;
    if (isMountedRef.current) {
      setLivenessLoading(true);
    }
    try {
      await triggerLiveness(sessionId, userId);
    } catch (err) {
      console.error(err);
    } finally {
      if (isMountedRef.current && livenessRequestIdRef.current === requestId) {
        setLivenessLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!inMeeting) return;

    const collectMetrics = () => {
      // Build a fresh snapshot from the live `students` state
      const currentStudentArray = Object.entries(students).map(
        ([uid, data]) => ({ userId: uid, ...data }),
      );
      if (currentStudentArray.length === 0) return;

      const scores = currentStudentArray.map((s) => s.score || 0);
      const avgScore = scores.reduce((a, b) => a + b, 0) / scores.length;

      const studentSnapshot = {};
      currentStudentArray.forEach((s) => {
        studentSnapshot[s.userId] = {
          score: s.score || 0,
          strikes: s.strikes || 0,
          timestamp: s.timestamp || new Date().toISOString(),
          gazeDirection: s.gazeDirection || "center",
          ear: s.ear || 0.35,
          headPose: s.headPose || { yaw: 0, pitch: 0 },
          presence: s.presence || "unknown",
          identityStatus: s.identityStatus || "checking",
          identityMismatchCount: s.identityMismatchCount || 0,
          isSimulated: Boolean(s.isSimulated),
        };
      });

      metricsHistoryRef.current.push({
        timestamp: new Date().toISOString(),
        avgScore,
        studentCount: currentStudentArray.length,
        students: studentSnapshot,
      });
    };

    collectMetrics();
    const interval = setInterval(collectMetrics, 30000);

    return () => clearInterval(interval);
  }, [inMeeting, students]);

  const statusLabel = (student) => {
    if (
      student?.identityStatus === "mismatch" &&
      (student?.identityMismatchCount || 0) >= 2
    )
      return "Identity review";
    if (
      student?.caseState === "ACTION_REQUIRED" ||
      (student?.warningStreak || 0) >= 3
    )
      return "Action required";
    if (student?.caseState === "MONITOR" || (student?.warningStreak || 0) >= 2)
      return "Monitor";
    if (
      student?.caseState === "SELF_RECOVERY" ||
      (student?.warningStreak || 0) >= 1
    )
      return "Self-recovery";
    return "Stable";
  };

  const getStageStatus = (student) => {
    if (isFlagged(student)) return "flagged";
    const label = statusLabel(student);
    if (label === "Stable") return "attentive";
    if (label === "Self-recovery" || label === "Monitor") return "distracted";
    return "away";
  };

  const getSignals = (student) => {
    const signalPills = [];

    if (
      student.identityStatus === "mismatch" &&
      (student.identityMismatchCount || 0) >= 2
    ) {
      signalPills.push({ label: "Identity needs review", tone: "alert" });
    }

    if (student.multiFaceDetected) {
      signalPills.push({ label: "Multiple faces", tone: "alert" });
    }

    if (
      (student.antiCheatViolations || 0) > 0 &&
      student.lastViolationType === "tab_switch"
    ) {
      signalPills.push({ label: "Tab switched", tone: "warn" });
    }

    if (
      student.activePresenceState === "PASSED" ||
      student.livenessVerified
    ) {
      signalPills.push({ label: "Presence verified", tone: "ok" });
    }

    if (
      student.livenessFailed ||
      student.activePresenceState === "QUALITY_FAIL" ||
      student.activePresenceState === "TIMED_OUT"
    ) {
      signalPills.push({ label: "Presence unconfirmed", tone: "violet" });
    }

    const streak = student.warningStreak || 0;
    if (streak > 0) {
      signalPills.push({
        label: `${streak} warning window${streak > 1 ? "s" : ""}`,
        tone: streak >= 3 ? "alert" : "warn",
      });
    }

    if (signalPills.length === 0) {
      signalPills.push({
        label: student.attentionPattern || "Stable",
        tone: "ok",
      });
    }

    return signalPills;
  };

  const handleJoinMeeting = useCallback(() => {
    sessionStartRef.current = new Date();
    setInMeeting(true);
  }, []);

  // A teacher joining without an invite link has no durable session row, so
  // telemetry and the end-of-class report would land on "default-session".
  // Bootstrap a real session; if that fails, keep the legacy fallback.
  useEffect(() => {
    if (!inMeeting || sessionIdFromUrl || previewLive) return;
    let cancelled = false;
    (async () => {
      try {
        const created = await apiFetch("/session/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Live class" }),
        });
        if (!created.ok) return;
        const { session } = await created.json();
        const newSessionId = session?.session_id;
        if (!newSessionId) return;
        const started = await apiFetch(
          `/session/${encodeURIComponent(newSessionId)}/start`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          },
        );
        if (!started.ok) {
          // Close the draft so a failed start does not leave an orphan row.
          await apiFetch(`/session/${encodeURIComponent(newSessionId)}/end`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          }).catch(() => {});
          return;
        }
        if (cancelled) return;
        setSessionId(newSessionId);
        setParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set("sessionId", newSessionId);
            return next;
          },
          { replace: true },
        );
      } catch {
        // Network or schema unavailable: stay on default-session.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inMeeting, sessionIdFromUrl, previewLive, setParams]);

  const closeRail = useCallback(() => {
    setRailOpen(false);
    window.setTimeout(() => {
      railToggleButtonRef.current?.focus();
    }, 0);
  }, []);

  useEffect(() => {
    if (!railOpen) return;

    const onWindowKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRail();
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [railOpen, closeRail]);

  useEffect(() => {
    if (
      !readinessCompleted ||
      inMeeting ||
      sessionEnded ||
      readinessAutoJoinRef.current
    ) {
      return;
    }
    readinessAutoJoinRef.current = true;
    const timeoutId = window.setTimeout(() => {
      handleJoinMeeting();
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [readinessCompleted, inMeeting, sessionEnded, handleJoinMeeting]);

  const handleToggleClassContext = async () => {
    const next = classContextMode === "class" ? "exam" : "class";
    setClassContextMode(next);
    try {
      const res = await apiFetch("/session/set-class-context", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: sessionId,
          context: next,
        }),
      });
      if (!res.ok) {
        setClassContextMode(next === "exam" ? "class" : "exam");
        console.error("Failed to set class context");
      }
    } catch (err) {
      setClassContextMode(next === "exam" ? "class" : "exam");
      console.error("Failed to set class context:", err);
    }
  };

  const handleToggleStrictMode = async () => {
    const newMode = !strictMode;
    setStrictMode(newMode);
    try {
      const res = await apiFetch("/session/set-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: sessionId,
          mode: newMode ? "strict" : "normal",
        }),
      });
      if (!res.ok) {
        setStrictMode(!newMode);
        console.error("Failed to set session mode");
      }
    } catch (err) {
      setStrictMode(!newMode);
      console.error("Failed to set session mode:", err);
    }
  };

  // CONFUSION DETECTION - treats disengagement/low engagement as confusion for demo
  function detectConfusion(studentMetrics) {
    if (!studentMetrics) return false;

    const score = studentMetrics.score ?? 0;
    const ear = studentMetrics.ear ?? 0.35;
    const headPose = studentMetrics.headPose || { yaw: 0, pitch: 0 };
    const strikes = studentMetrics.strikes ?? 0;

    // Low/mid engagement range (anything below 70%) counts as some level of confusion
    const lowEngagement = score < 0.7;

    // Physical indicators of struggle
    const squinting = ear < 0.28;
    const headTilted = Math.abs(headPose.yaw || 0) > 0.1;

    // Strikes indicate disengagement
    const hasStrikes = strikes > 0;

    // Count as confusion if: low engagement + any sign, or if they have strikes
    return (lowEngagement && (squinting || headTilted)) || hasStrikes;
  }

  // CONFUSION HOTSPOTS - Fixed
  function findConfusionHotspots(metricsHistory) {
    const hotspots = [];

    metricsHistory.forEach((snapshot) => {
      const studentData = snapshot.students || {};
      const studentIds = Object.keys(studentData);

      if (studentIds.length === 0) return;

      let confusedCount = 0;
      studentIds.forEach((uid) => {
        const metrics = studentData[uid];
        if (detectConfusion(metrics)) {
          confusedCount++;
        }
      });

      const confusionPercentage = (confusedCount / studentIds.length) * 100;

      // Lower threshold (20%) so chart always has data even with minimal confusion
      if (confusionPercentage >= 20) {
        hotspots.push({
          // Use the snapshot timestamp for a readable label
          time: new Date(snapshot.timestamp).toLocaleTimeString(),
          percentage: Math.round(confusionPercentage),
          studentCount: confusedCount,
          student_count: confusedCount,
          timestamp: snapshot.timestamp,
          totalStudents: studentIds.length,
        });
      }
    });

    return hotspots;
  }

  // AT-RISK STUDENTS - Fixed
  function identifyAtRiskStudents(metricsHistory, currentStudents) {
    const studentScores = {};
    const studentIdentityIssues = {};
    const studentStrikeCounts = {};

    // Aggregate data
    metricsHistory.forEach((snapshot) => {
      const studentData = snapshot.students || {};
      Object.entries(studentData).forEach(([uid, metrics]) => {
        if (!studentScores[uid]) studentScores[uid] = [];
        studentScores[uid].push(metrics.score ?? 0);

        if (metrics.identityStatus === "mismatch") {
          studentIdentityIssues[uid] = (studentIdentityIssues[uid] || 0) + 1;
        }

        if (metrics.strikes !== undefined) {
          studentStrikeCounts[uid] = Math.max(
            studentStrikeCounts[uid] || 0,
            metrics.strikes,
          );
        }
      });
    });

    const atRisk = [];
    const SCORE_THRESHOLD = 0.4;
    const STRIKE_THRESHOLD = 2;
    const IDENTITY_THRESHOLD = 3;

    Object.entries(studentScores).forEach(([uid, scores]) => {
      if (scores.length === 0) return;

      const avgScore = scores.reduce((a, b) => a + b, 0) / scores.length;
      const studentInfo = currentStudents.find((s) => s.userId === uid);
      const strikes = studentStrikeCounts[uid] || studentInfo?.strikes || 0;
      const identityIssues = studentIdentityIssues[uid] || 0;

      let reasons = [];
      let isAtRisk = false;

      if (avgScore < SCORE_THRESHOLD) {
        reasons.push(`Low engagement (${(avgScore * 100).toFixed(0)}%)`);
        isAtRisk = true;
      }

      if (strikes >= STRIKE_THRESHOLD) {
        reasons.push(`${strikes} disengagement strikes`);
        isAtRisk = true;
      }

      if (identityIssues >= IDENTITY_THRESHOLD) {
        reasons.push(`${identityIssues} identity violations`);
        isAtRisk = true;
      }

      if (isAtRisk) {
        if (studentInfo?.isSimulated) {
          reasons.push("Simulated learner (demo)");
        }
        atRisk.push({
          userId: uid,
          avgScore: avgScore,
          strikes: strikes,
          identityIssues: identityIssues,
          reason: reasons.join(", "),
          severity:
            identityIssues >= IDENTITY_THRESHOLD
              ? "critical"
              : strikes >= 3
                ? "high"
                : avgScore < 0.3
                  ? "high"
                  : "medium",
        });
      }
    });

    atRisk.sort((a, b) => {
      const severityOrder = { critical: 0, high: 1, medium: 2 };
      if (severityOrder[a.severity] !== severityOrder[b.severity]) {
        return severityOrder[a.severity] - severityOrder[b.severity];
      }
      return a.avgScore - b.avgScore;
    });

    return atRisk;
  }

  const handleLeaveMeeting = async () => {
    let timeoutId = null;
    try {
      if (sessionId && sessionId !== "default-session") {
        const controller = new AbortController();
        const timeout = new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            controller.abort();
            reject(new Error("End session request timed out"));
          }, END_SESSION_TIMEOUT_MS);
        });
        const res = await Promise.race([
          apiFetch(`/session/${encodeURIComponent(sessionId)}/end`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
            signal: controller.signal,
          }),
          timeout,
        ]);
        if (!res.ok) {
          console.error("Failed to end the session on the server:", res.status);
        }
      }
    } catch (err) {
      console.error("Failed to end the session on the server:", err);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    setSessionEnded(true);
    setInMeeting(false);
    setSimulateClassroom(false);

    const endTime = new Date();
    const startTime = sessionStartRef.current || endTime;
    const durationMinutes = (endTime - startTime) / 1000 / 60;

    const reportRoster = Object.entries(students)
      .filter(([uid]) => !removedUserIds.has(uid))
      .map(([uid, data]) => ({ userId: uid, ...data }));

    const scores = reportRoster.map((s) => s.score || 0);
    const avgScore =
      scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;

    const attentive = reportRoster.filter((s) => (s.score || 0) > 0.7).length;
    const distracted = reportRoster.filter(
      (s) => (s.score || 0) >= 0.4 && (s.score || 0) <= 0.7,
    ).length;
    const disengaged = reportRoster.filter((s) => (s.score || 0) < 0.4).length;

    const totalStudentsSimulated = reportRoster.filter(
      (s) => s.isSimulated,
    ).length;
    const totalStudentsReal = reportRoster.length - totalStudentsSimulated;

    const studentMeta = {};
    reportRoster.forEach((s) => {
      studentMeta[s.userId] = {
        isSimulated: Boolean(s.isSimulated),
        displayName: s.isSimulated
          ? `Simulated · ${s.userId}`
          : (s.userId || "").slice(0, 12),
      };
    });

    const metricsTimeline = metricsHistoryRef.current.map((m, idx) => {
      const stud = m.students || {};
      let rSum = 0,
        rN = 0,
        sSum = 0,
        sN = 0;
      Object.values(stud).forEach((met) => {
        const sc = Number(met?.score || 0);
        if (met?.isSimulated) {
          sSum += sc;
          sN += 1;
        } else {
          rSum += sc;
          rN += 1;
        }
      });
      return {
        time: `${(idx * 0.5).toFixed(1)}m`,
        avgScore: Number(m.avgScore) || 0,
        students: m.studentCount || 0,
        avgScoreReal: rN ? rSum / rN : null,
        avgScoreSimulated: sN ? sSum / sN : null,
      };
    });

    const perStudentTimelines = {};
    metricsHistoryRef.current.forEach((snapshot, idx) => {
      const t = `${(idx * 0.5).toFixed(1)}m`;
      const studentData = snapshot.students || {};
      Object.entries(studentData).forEach(([uid, metrics]) => {
        if (!perStudentTimelines[uid]) perStudentTimelines[uid] = [];
        perStudentTimelines[uid].push({
          time: t,
          score: Number(metrics.score || 0),
        });
      });
    });

    const confusionHotspots = findConfusionHotspots(metricsHistoryRef.current);
    const atRiskStudents = identifyAtRiskStudents(
      metricsHistoryRef.current,
      reportRoster,
    );

    const tpi = (() => {
      if (metricsTimeline.length === 0) return 0;
      const scores = metricsTimeline.map((m) => m.avgScore);
      const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
      const dropPoints = scores.filter(
        (s, i) => i > 0 && s < scores[i - 1] - 0.1,
      ).length;
      const retention =
        1 - Math.min(dropPoints / Math.max(scores.length, 1), 1);
      return Math.round((avg * 0.6 + retention * 0.4) * 100);
    })();

    const data = {
      sessionId,
      teacherId,
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      duration: durationMinutes,
      avgScore,
      totalStudents: reportRoster.length,
      totalStudentsReal,
      totalStudentsSimulated,
      studentMeta,
      classContextMode,
      strictModeAtEnd: strictMode,
      tpi,
      perStudentTimelines,
      metricsTimeline,
      distribution: {
        attentive,
        distracted,
        disengaged,
      },
      confusionHotspots,
      atRiskStudents,
    };

    setSessionData(data);
    setShowReport(true);
  };

  const handleSaveReport = async () => {
    if (!sessionData) throw new Error("No session record to save.");
    const response = await apiFetch("/session/save-analytics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: sessionData.sessionId,
        teacher_id: sessionData.teacherId,
        start_time: sessionData.startTime,
        end_time: sessionData.endTime,
        duration_minutes: sessionData.duration,
        avg_engagement_score: sessionData.avgScore,
        total_students: sessionData.totalStudents,
        tpi: sessionData.tpi,
        metrics_timeline: metricsHistoryRef.current,
        confusion_hotspots: sessionData.confusionHotspots,
        at_risk_students: sessionData.atRiskStudents,
      }),
    });
    if (!response.ok) {
      throw new Error(`Failed to save record: ${response.status}`);
    }
  };

  const handleCloseReport = () => {
    setShowReport(false);
    navigate("/", { replace: true });
  };


  const presentCount = allStudents.length;
  const attentiveCount = allStudents.filter(
    (s) => statusLabel(s) === "Stable",
  ).length;
  const distractedCount = allStudents.filter((s) => {
    const label = statusLabel(s);
    return label === "Self-recovery" || label === "Monitor";
  }).length;
  const flaggedCount = allStudents.filter((s) => isFlagged(s)).length;
  const identityIssueCount = allStudents.filter(
    (s) =>
      s.identityStatus === "mismatch" && (s.identityMismatchCount || 0) >= 2,
  ).length;
  const openCaseCount = cases.filter(
    (c) => c.status !== "RESOLVED" && c.status !== "DISMISSED",
  ).length;

  const cameraStudents = allStudents.map((s) => {
    const isSim = s.isSimulated === true || isSimulatedStudentId(s.userId);
    return {
      userId: s.userId,
      score: s.score || 0,
      timestamp: s.timestamp,
      isSimulated: isSim,
      stageStatus: getStageStatus(s),
      statusLabel: statusLabel(s),
    };
  });

  if (!user) {
    return (
      <div className="app page">
        <AppHeader links={[{ label: "Home", to: "/" }]} />
        <main className="page-main" id="main">
          <div className="wrap ready-page">
            <header className="ready-head">
              <h1 className="page-title">
                This session has <em>ended.</em>
              </h1>
              <p className="page-lede">
                No signed-in teacher was found on this device. Sign in again to
                open the room.
              </p>
            </header>
            <div className="row">
              <Link className="btn btn-ink" to="/signin">
                Sign in
              </Link>
              <Link className="btn btn-line" to="/">
                Back to the homepage
              </Link>
            </div>
          </div>
        </main>
        <AppFooter />
      </div>
    );
  }

  if (!inMeeting && !sessionEnded) {
    return (
      <ReadyLayout
        user={user}
        links={[
          { label: "Home", to: "/" },
          { label: "Records", to: "/records" },
        ]}
        title={
          <>
            Before you <em>join.</em>
          </>
        }
        lede="You are joining as a teacher. Three checks, then class. Past classes live under Session records."
      >
        <JoinScreen
          user={user}
          role="teacher"
          onJoin={handleJoinMeeting}
          token={sessionStorage.getItem("chronos_token") || ""}
        />

        <div className="desk-records">
          <div>
            <h2 className="section-title">Session records</h2>
            <p className="lede">
              Read a past class, export the record, or check the follow-up
              list. No camera check needed.
            </p>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-line"
              onClick={() => setShowAssessmentModal(true)}
            >
              Assessment &amp; resources
            </button>
            <Link className="btn btn-line" to="/records">
              Open records
            </Link>
          </div>
        </div>

        <AssessmentManagementModal
          isOpen={showAssessmentModal}
          onClose={() => setShowAssessmentModal(false)}
          sessionId={sessionId}
          sessionStatus="DRAFT"
          studentsList={allStudents}
        />
      </ReadyLayout>
    );
  }

  return (
    <>
      {inMeeting && !showReport && (
        <div className="app room">
          <h1 className="sr-only">Teacher room, session {sessionId}</h1>
          <RoomBar
            sessionId={sessionId}
            connected={connected}
            classContextMode={classContextMode}
            onToggleClassContext={handleToggleClassContext}
            strictMode={strictMode}
            onToggleStrictMode={handleToggleStrictMode}
            simulateClassroom={simulateClassroom}
            onToggleSimulate={() => setSimulateClassroom((v) => !v)}
            simulateAvailable={simulatorAvailable}
            livenessLoading={livenessLoading}
            onCheckEngagement={handleCheckEngagement}
            onOpenAssessment={() => setShowAssessmentModal(true)}
            onEndSession={requestEndSession}
          />

          {showDisconnect && (
            <div className="room-banner" role="status">
              Connection lost. Reconnecting…
            </div>
          )}

          <StatusStrip
            sessionStartRef={sessionStartRef}
            presentCount={presentCount}
            attentiveCount={attentiveCount}
            distractedCount={distractedCount}
            flaggedCount={flaggedCount}
            railOpen={railOpen}
            onToggleRail={() => setRailOpen((value) => !value)}
            railId="teacher-live-dashboard-rail"
            toggleButtonRef={railToggleButtonRef}
          />

          <div className="room-main">
            <main className="room-stage">
              <div className="room-stage-shell">
                <HMSMeeting
                  sessionId={sessionId}
                  userName={userName}
                  role="host"
                  onLeave={handleLeaveMeeting}
                  cameraStudents={cameraStudents}
                  leaveSignal={leaveSignal}
                />
              </div>
              <div className="room-stage-foot">
                <span>
                  {classContextMode === "exam" ? "Exam context" : "Class context"}
                </span>
                <span className="room-sep" aria-hidden="true" />
                <span>
                  {strictMode ? "Strict tab policy" : "Normal tab policy"}
                </span>
                <span className="room-sep" aria-hidden="true" />
                <span>{simulateClassroom ? "Simulator on" : "Live signals"}</span>
              </div>
            </main>

            <aside
              id="teacher-live-dashboard-rail"
              className={`room-rail ${railOpen ? "is-open" : "is-closed"}`}
              aria-label="Live student dashboard"
            >
              <div className="room-rail-head">
                <h2 className="room-rail-title">
                  In the room
                  <span>
                    {allStudents.length}{" "}
                    {allStudents.length === 1 ? "student" : "students"}
                  </span>
                </h2>
                <p className="room-rail-sub">
                  {flaggedCount} need attention · {identityIssueCount} identity{" "}
                  {identityIssueCount === 1 ? "check" : "checks"}
                </p>
              </div>

              <div
                className="room-filters"
                role="tablist"
                aria-label="Rail view"
              >
                <button
                  type="button"
                  role="tab"
                  className="room-filter"
                  aria-selected={sideRailTab === "students"}
                  aria-pressed={sideRailTab === "students"}
                  onClick={() => setSideRailTab("students")}
                >
                  Students
                </button>
                <button
                  type="button"
                  role="tab"
                  className="room-filter"
                  aria-selected={sideRailTab === "cases"}
                  aria-pressed={sideRailTab === "cases"}
                  onClick={() => setSideRailTab("cases")}
                >
                  Triage queue ({openCaseCount})
                </button>
              </div>

              {sideRailTab === "cases" ? (
                <div className="room-list">
                  <CaseTriageRail
                    cases={cases}
                    onExecuteBatchAction={handleBatchAction}
                    onViewStudent={() => setSideRailTab("students")}
                  />
                </div>
              ) : (
                <>
              <div
                className="room-filters"
                role="group"
                aria-label="Student filter"
              >
                <button
                  type="button"
                  className="room-filter"
                  aria-pressed={showFlaggedOnly}
                  onClick={() => setShowFlaggedOnly(true)}
                >
                  Needs attention ({flaggedCount})
                </button>
                <button
                  type="button"
                  className="room-filter"
                  aria-pressed={!showFlaggedOnly}
                  onClick={() => setShowFlaggedOnly(false)}
                >
                  All students ({allStudents.length})
                </button>
              </div>

              <div className="room-list">
                {sortedStudents.length === 0 ? (
                  allStudents.length === 0 ? (
                    <EmptyState title="No students yet">
                      Students appear here as they join the room. If someone is
                      waiting, check that their readiness check passed.
                    </EmptyState>
                  ) : (
                    <EmptyState title="All clear">
                      No one needs attention right now. Switch to all students
                      to see the whole room.
                    </EmptyState>
                  )
                ) : (
                  <ul>
                    {sortedStudents.map((s) => {
                      const isSim =
                        s.isSimulated === true ||
                        isSimulatedStudentId(s.userId);
                      const riskFlag =
                        s.multiFaceDetected === true ||
                        ((s.antiCheatViolations || 0) > 0 &&
                          s.lastViolationType === "tab_switch");
                      const label =
                        s.presence === "no_face" ? "No data" : statusLabel(s);

                      return (
                        <StudentRow
                          key={s.userId}
                          student={s}
                          sessionId={sessionId}
                          statusLabel={label}
                          kind={kindFor(label, riskFlag)}
                          isFlagged={isFlagged(s)}
                          isSimulated={isSim}
                          livenessLoading={livenessLoading}
                          signals={getSignals(s)}
                          actionNote={actionNotes[s.userId]}
                          onMarkEngaged={handleMarkEngaged}
                          onMessage={handleMessage}
                          onIgnore={handleIgnore}
                          onRemove={handleRemove}
                          onVerify={handleCheckEngagement}
                          onNudgeError={(text) => noteFor(s.userId, text)}
                        />
                      );
                    })}
                  </ul>
                )}
              </div>
                </>
              )}
            </aside>
          </div>

          <Modal
            open={Boolean(messageFor)}
            onClose={() => setMessageFor(null)}
            title="Send a private message"
            sub={`${messageFor || "The student"} sees a quiet note. It is not a mark.`}
            actions={
              <>
                <button
                  type="button"
                  className="btn btn-line"
                  onClick={() => setMessageFor(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-ink"
                  onClick={sendMessage}
                  disabled={!messageText.trim() || messageSending}
                >
                  {messageSending ? "Sending…" : "Send message"}
                </button>
              </>
            }
          >
            <div className="field">
              <label htmlFor="teacher-message">Message</label>
              <textarea
                id="teacher-message"
                value={messageText}
                onChange={(event) => setMessageText(event.target.value)}
                placeholder="A short, specific note."
                aria-invalid={Boolean(messageError)}
                aria-describedby={messageError ? "teacher-message-error" : undefined}
              />
              <p className="field-hint">
                Write to the person, not the score. The student can read it
                during class.
              </p>
              {messageError && (
                <p className="field-error" id="teacher-message-error" role="alert">
                  {messageError}
                </p>
              )}
            </div>
          </Modal>

          <Modal
            open={Boolean(removeFor)}
            onClose={() => setRemoveFor(null)}
            title="Remove from the room?"
            sub="The student leaves this room's roster. The action is kept in the session record."
            actions={
              <>
                <button
                  type="button"
                  className="btn btn-line"
                  onClick={() => setRemoveFor(null)}
                >
                  Keep in room
                </button>
                <button
                  type="button"
                  className="btn btn-ink"
                  onClick={confirmRemove}
                >
                  Remove
                </button>
              </>
            }
          >
            <p className="lede">
              Removing is not a grade and does not delete the signals already
              collected. It takes the student off this screen.
            </p>
          </Modal>

          <Modal
            open={endConfirmOpen}
            onClose={() => setEndConfirmOpen(false)}
            title="End the session?"
            sub="The room closes and a session record is prepared from the signals collected so far."
            actions={
              <>
                <button
                  type="button"
                  className="btn btn-line"
                  onClick={() => setEndConfirmOpen(false)}
                >
                  Keep teaching
                </button>
                <button
                  type="button"
                  className="btn btn-ink"
                  onClick={confirmEndSession}
                >
                  End session
                </button>
              </>
            }
          >
            <p className="lede">
              You can save the record, export it as a PDF, or close it. Nothing
              is deleted by ending the room.
            </p>
          </Modal>
        </div>
      )}

      {showReport && sessionData && (
        <SessionReport
          sessionData={sessionData}
          onClose={handleCloseReport}
          onSave={handleSaveReport}
        />
      )}

      <AssessmentManagementModal
        isOpen={showAssessmentModal}
        onClose={() => setShowAssessmentModal(false)}
        sessionId={sessionId}
        sessionStatus={inMeeting ? "ACTIVE" : sessionEnded ? "ENDED" : "DRAFT"}
        studentsList={allStudents}
      />
    </>
  );
}
