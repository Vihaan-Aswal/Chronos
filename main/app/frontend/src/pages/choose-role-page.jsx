import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import AppHeader from "../components/app/app-header.jsx";
import AppFooter from "../components/app/app-footer.jsx";
import { CheckIcon } from "../components/app/icons.jsx";
import { supabase } from "../supabase-client";
import { apiFetch } from "../api/http.js";
import "../styles/app-system.css";
import "../styles/choose.css";

const ROLES = [
  {
    key: "teacher",
    title: "Teach a class",
    summary:
      "Host a live class, read the room, and keep the record. The signal points; you decide what follows.",
    facts: [
      "One state at a time, six labels, no blended score.",
      "A private nudge reaches the student before you act.",
      "A session record you can save or export.",
    ],
    action: "Continue as teacher",
  },
  {
    key: "student",
    title: "Join a class",
    summary:
      "Join with your class account and see your own signals. Nothing here becomes a grade.",
    facts: [
      "Only your own state is shown to you.",
      "A nudge is a quiet message, not a mark.",
      "No video, audio, or page content is stored.",
    ],
    action: "Continue as student",
  },
];

export default function ChooseRolePage() {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [savingRole, setSavingRole] = useState("");

  let user = null;
  try {
    const raw = sessionStorage.getItem("chronos_user");
    if (raw) user = JSON.parse(raw);
  } catch {
    user = null;
  }

  async function selectRole(role) {
    if (savingRole) return;
    setSavingRole(role);
    setError("");

    try {
      const res = await apiFetch("/auth/role", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!res.ok) {
        throw new Error(`Role update failed: ${res.status}`);
      }

      const { data } = await supabase.auth.refreshSession();
      const accessToken = data?.session?.access_token;
      if (!accessToken) {
        throw new Error("Session refresh returned no access token");
      }

      const nextUser = {
        ...(data.session.user || user || {}),
        token: accessToken,
      };
      sessionStorage.setItem("chronos_user", JSON.stringify(nextUser));
      sessionStorage.setItem("chronos_token", accessToken);

      sessionStorage.setItem("chronos_role", role);
      navigate("/readiness", { replace: true });
    } catch (err) {
      console.error("Failed to set the account role:", err);
      setError("We could not save your role. Check the connection and try again.");
    } finally {
      setSavingRole("");
    }
  }

  return (
    <div className="app page">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <AppHeader
        user={user}
        links={[{ label: "Home", to: "/" }]}
      />

      <main className="page-main" id="main">
        <div className="wrap choose">
          <header className="choose-head">
            <h1>
              How will you use
              <br />
              <em>Chronos?</em>
            </h1>
            <p>
              Teachers host and read the room. Students join and see their own
              signals. You can choose the other way next time.
            </p>
          </header>

          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}

          <div className="choose-grid">
            {ROLES.map((role) => (
              <section
                key={role.key}
                className="choose-col"
                aria-labelledby={`role-${role.key}`}
              >
                <h2 id={`role-${role.key}`}>{role.title}</h2>
                <p>{role.summary}</p>
                <ul className="choose-facts">
                  {role.facts.map((fact) => (
                    <li key={fact} className="choose-fact">
                      <CheckIcon />
                      <span>{fact}</span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="btn btn-ink btn-lg btn-block"
                  onClick={() => selectRole(role.key)}
                  disabled={Boolean(savingRole)}
                >
                  {savingRole === role.key ? "Saving…" : role.action}
                </button>
              </section>
            ))}
          </div>

          <p className="choose-foot">
            <span>
              A face embedding verifies you before class. The video is not kept.
            </span>
            <Link to="/">Back to the homepage</Link>
          </p>
        </div>
      </main>

      <AppFooter />
    </div>
  );
}
