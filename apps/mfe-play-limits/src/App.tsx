import { useEffect, useState, type FormEvent } from "react";
import { IonButton, IonSpinner } from "@ionic/react";
import "../../shared/resort-theme.css";
import "./play-limits.css";

const API_BASE = "/api";

type LoginResponse = { accessToken: string; tokenType: string; expiresIn: number };
type LimitsResponse = {
  configured: boolean;
  dailySpendLimitCents: number | null;
  sessionTimeLimitSeconds: number | null;
  approvedSpendCents: number;
  activeSessionStartedAt: string | null;
  elapsedSessionSeconds: number | null;
  remainingSessionSeconds: number | null;
  spendingLimitReached: boolean;
  sessionLimitReached: boolean;
};
type SessionResponse = {
  sessionId: string;
  startedAt: string;
  elapsedSessionSeconds: number;
  remainingSessionSeconds: number | null;
  reused: boolean;
};
type EndSessionResponse = { ended: boolean; endedAt: string; restartCooldownSeconds: number };
type AuthorizationResponse = {
  approved: boolean;
  reason: string;
  repeated?: boolean;
  amountCents?: number;
  fundsTransferred: false;
};
type ErrorBody = { error?: string; reason?: string; decision?: string; approved?: boolean; fundsTransferred?: false };
type Cooldown = { endsAt: number | null; message: string };
type Decision = { approved: boolean; reason: string; repeated: boolean };

class ApiError extends Error {
  constructor(readonly status: number, readonly body: ErrorBody) {
    super(body.error || "The resort service could not complete that request.");
  }
}

async function apiRequest<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: "omit",
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new Error("The resort service could not be reached. Please try again.");
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, body as ErrorBody);
  return body as T;
}

function formatINR(cents: number | null | undefined) {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return "Not set";
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(cents / 100);
}

function formatDuration(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainder = safeSeconds % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes) return `${minutes}m ${String(remainder).padStart(2, "0")}s`;
  return `${remainder}s`;
}

function rupeesToCents(value: string): number | null {
  const normalized = value.trim();
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [rupees, paise = ""] = normalized.split(".");
  const cents = BigInt(rupees) * 100n + BigInt(paise.padEnd(2, "0") || "0");
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

function makeIdempotencyKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function humanizeReason(reason: string) {
  const known: Record<string, string> = {
    within_limits: "The request is within your current limits.",
    daily_spend_limit_reached: "Your daily spending limit has been reached.",
    session_time_limit_reached: "Your session time limit has been reached.",
    previously_decided: "This request was already processed. The original decision is shown.",
    resort_timezone_unavailable: "The resort could not verify its local day boundary, so the request was declined.",
    limits_unavailable: "Your limits could not be verified, so the request was declined.",
  };
  return known[reason] || reason.replaceAll("_", " ");
}

type PlayLimitsProps = { embedded?: boolean; onDashboardSummaryChange?: (summary: Pick<LimitsResponse, "configured" | "activeSessionStartedAt"> | null) => void };
export default function PlayLimitsApp({ embedded = false, onDashboardSummaryChange }: PlayLimitsProps) {
  const [token, setToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");

  const [limits, setLimits] = useState<LimitsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [dailyInput, setDailyInput] = useState("");
  const [sessionInput, setSessionInput] = useState("");
  const [topUpInput, setTopUpInput] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [decision, setDecision] = useState<Decision | null>(null);
  const [cooldown, setCooldown] = useState<Cooldown | null>(null);
  const [clockNow, setClockNow] = useState(Date.now());

  useEffect(() => { onDashboardSummaryChange?.(limits ? { configured: limits.configured, activeSessionStartedAt: limits.activeSessionStartedAt } : null); }, [limits]);

  async function refresh(accessToken: string, syncInputs = false) {
    const result = await apiRequest<LimitsResponse>("/play-limits", {}, accessToken);
    setLimits(result);
    setRefreshError("");
    if (syncInputs) {
      setDailyInput(result.dailySpendLimitCents === null ? "" : (result.dailySpendLimitCents / 100).toFixed(2));
      setSessionInput(result.sessionTimeLimitSeconds === null ? "" : (result.sessionTimeLimitSeconds / 60).toString());
    }
    if (result.sessionLimitReached) {
      setNotice("Your session time limit has been reached. Top-up authorization is controlled by the resort service.");
    }
  }

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let refreshing = false;
    let firstLoad = true;
    setLoading(true);
    const load = async (syncInputs = false) => {
      if (refreshing) return;
      refreshing = true;
      try {
        const result = await apiRequest<LimitsResponse>("/play-limits", {}, token);
        if (cancelled) return;
        setLimits(result);
        setRefreshError("");
        if (syncInputs) {
          setDailyInput(result.dailySpendLimitCents === null ? "" : (result.dailySpendLimitCents / 100).toFixed(2));
          setSessionInput(result.sessionTimeLimitSeconds === null ? "" : (result.sessionTimeLimitSeconds / 60).toString());
        }
        if (result.sessionLimitReached) setNotice("Your session time limit has been reached. Top-up authorization is controlled by the resort service.");
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          setToken(null);
          setLimits(null);
          setRefreshError("Your sign-in has expired. Please sign in again.");
        } else {
          setRefreshError(error instanceof Error ? error.message : "Play Limits status could not be refreshed.");
        }
      } finally {
        refreshing = false;
        if (firstLoad && !cancelled) { firstLoad = false; setLoading(false); }
      }
    };
    void load(true);
    const interval = window.setInterval(() => void load(), 10_000);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, [token]);

  useEffect(() => {
    if (!cooldown?.endsAt) return;
    const interval = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [cooldown?.endsAt]);

  function signOut(message = "") {
    setToken(null);
    setLimits(null);
    setPassword("");
    setDailyInput("");
    setSessionInput("");
    setTopUpInput("");
    setDecision(null);
    setCooldown(null);
    setNotice("");
    setFormError("");
    setRefreshError(message);
  }

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError("");
    setRefreshError("");
    try {
      const result = await apiRequest<LoginResponse>("/auth/guest/login", {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (result.tokenType !== "Bearer" || !result.accessToken) throw new Error("Sign-in could not be completed.");
      setPassword("");
      setToken(result.accessToken);
    } catch (error) {
      setPassword("");
      setLoginError(error instanceof Error ? error.message : "Sign-in could not be completed.");
    } finally { setLoginBusy(false); }
  }

  async function saveDailyLimit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !limits) return;
    setActionBusy(true); setFormError(""); setNotice("");
    const cents = rupeesToCents(dailyInput);
    if (cents === null) { setFormError("Enter a valid amount in rupees, with up to two decimal places."); setActionBusy(false); return; }
    if (limits.dailySpendLimitCents !== null && cents >= limits.dailySpendLimitCents) {
      setFormError(cents === limits.dailySpendLimitCents ? "Choose a lower amount to tighten your existing limit." : "A daily limit can only be lowered.");
      setActionBusy(false); return;
    }
    try {
      await apiRequest("/play-limits", { method: "PUT", body: JSON.stringify({ dailySpendLimitCents: cents }) }, token);
      await refresh(token, true);
      setNotice("Your daily spending limit has been saved.");
    } catch (error) { handleProtectedError(error); }
    finally { setActionBusy(false); }
  }

  async function saveSessionLimit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !limits) return;
    setActionBusy(true); setFormError(""); setNotice("");
    const minutes = Number(sessionInput);
    const seconds = Math.round(minutes * 60);
    if (!sessionInput.trim() || !Number.isFinite(minutes) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2_147_483_647) {
      setFormError("Enter a valid session time in minutes."); setActionBusy(false); return;
    }
    if (limits.sessionTimeLimitSeconds !== null && seconds >= limits.sessionTimeLimitSeconds) {
      setFormError(seconds === limits.sessionTimeLimitSeconds ? "Choose a shorter duration to tighten your existing limit." : "A session limit can only be shortened.");
      setActionBusy(false); return;
    }
    try {
      await apiRequest("/play-limits", { method: "PUT", body: JSON.stringify({ sessionTimeLimitSeconds: seconds }) }, token);
      await refresh(token, true);
      setNotice("Your session time limit has been saved.");
    } catch (error) { handleProtectedError(error); }
    finally { setActionBusy(false); }
  }

  function handleProtectedError(error: unknown) {
    if (error instanceof ApiError && error.status === 401) {
      signOut("Your sign-in has expired. Please sign in again.");
      return;
    }
    const message = error instanceof Error ? error.message : "The resort service could not complete that request.";
    setFormError(message);
    if (error instanceof ApiError && error.status === 429 && message.toLowerCase().includes("15 minutes")) {
      setCooldown({ endsAt: null, message: "The resort service has placed a 15-minute restart cooldown after your session." });
    }
  }

  async function updateSession(action: "start" | "end") {
    if (!token) return;
    setActionBusy(true); setFormError(""); setNotice("");
    try {
      if (action === "start") {
        const result = await apiRequest<SessionResponse>("/play-sessions", { method: "POST" }, token);
        setCooldown(null);
        setNotice(result.reused ? "Your existing session is still active." : "Your session has started.");
      } else {
        const result = await apiRequest<EndSessionResponse>("/play-sessions/end", { method: "POST" }, token);
        setCooldown({
          endsAt: new Date(result.endedAt).getTime() + result.restartCooldownSeconds * 1000,
          message: "A 15-minute restart cooldown is in effect after ending a session.",
        });
        setNotice("Your session has ended. Your restart cooldown has begun.");
      }
      await refresh(token);
    } catch (error) {
      handleProtectedError(error);
    } finally { setActionBusy(false); }
  }

  async function submitAuthorization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !limits?.activeSessionStartedAt) return;
    setActionBusy(true); setFormError(""); setNotice(""); setDecision(null);
    const amountCents = rupeesToCents(topUpInput);
    if (amountCents === null || amountCents <= 0) {
      setFormError("Enter a positive amount in rupees, with up to two decimal places."); setActionBusy(false); return;
    }
    try {
      const result = await apiRequest<AuthorizationResponse>("/play-limits/top-up-authorizations", {
        method: "POST",
        headers: { "Idempotency-Key": makeIdempotencyKey() },
        body: JSON.stringify({ amountCents }),
      }, token);
      setDecision({ approved: result.approved, reason: result.reason, repeated: Boolean(result.repeated) });
      if (result.reason === "session_time_limit_reached") {
        setCooldown({ endsAt: null, message: "Your session ended at its time limit. The 15-minute restart cooldown is active; the resort service will confirm when it ends." });
      }
      setTopUpInput("");
      await refresh(token);
    } catch (error) {
      if (error instanceof ApiError && error.body.decision === "denied") {
        setDecision({ approved: false, reason: error.body.reason || error.body.error || "limits_unavailable", repeated: false });
      } else {
        handleProtectedError(error);
      }
    } finally { setActionBusy(false); }
  }

  if (!token) {
    return (
      <main className={`pl-app pl-login-wrap${embedded ? " pl-embedded" : ""}`}>
        <section className="pl-login-card" aria-labelledby="pl-login-title">
          <Brand />
          <p className="pl-eyebrow">A THOUGHTFUL RESORT EXPERIENCE</p>
          <h1 id="pl-login-title">Your play,<br /><em>your boundaries.</em></h1>
          <p className="pl-lede">Sign in to set personal limits and review your responsible-play status.</p>
          {refreshError && <div className="pl-alert pl-alert-info" role="status">{refreshError}</div>}
          <form className="pl-form" onSubmit={submitLogin}>
            <label className="pl-field">Email address
              <input autoComplete="username" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
            </label>
            <label className="pl-field">Password
              <input autoComplete="current-password" type="password" required value={password} onChange={(event) => setPassword(event.target.value)} />
            </label>
            {loginError && <div className="pl-alert pl-alert-danger" role="alert">{loginError}</div>}
            <IonButton type="submit" expand="block" disabled={loginBusy} className="pl-primary-button">
              {loginBusy ? <><IonSpinner name="crescent" />&nbsp; Signing in</> : "Sign in securely"}
            </IonButton>
          </form>
          <p className="pl-private-note">Your sign-in stays in this page’s memory and ends when you sign out or close it.</p>
        </section>
        <aside className="pl-login-art" aria-label="Calm green resort landscape illustration">
          <div className="pl-art-orbit" />
          <p>Time to pause.<br /><em>Space to choose.</em></p>
          <span>RESORTOS · RESPONSIBLE PLAY</span>
        </aside>
      </main>
    );
  }

  const approvedSpend = limits?.approvedSpendCents ?? 0;
  const dailyLimit = limits?.dailySpendLimitCents ?? null;
  const remainingSpend = dailyLimit === null ? null : Math.max(0, dailyLimit - approvedSpend);
  const spendPercent = dailyLimit === null || dailyLimit <= 0 ? (limits?.spendingLimitReached ? 100 : 0) : Math.min(100, (approvedSpend / dailyLimit) * 100);
  const active = Boolean(limits?.activeSessionStartedAt);
  const cooldownRemaining = cooldown?.endsAt ? Math.max(0, Math.ceil((cooldown.endsAt - clockNow) / 1000)) : null;

  return (
    <main className={`pl-app${embedded ? " pl-embedded" : ""}`}>
      <header className="pl-topline">
        <Brand />
        <div className="pl-user-actions">
          {email && <span className="pl-user-email">{email}</span>}
          <IonButton fill="clear" onClick={() => signOut()} className="pl-signout">Sign out</IonButton>
        </div>
      </header>

      <section className="pl-hero">
        <div>
          <p className="pl-eyebrow">YOUR RESPONSIBLE-PLAY DASHBOARD</p>
          <h1>Stay within<br /><em>your own limits.</em></h1>
          <p className="pl-lede">A quiet place to set boundaries, check in with yourself and take a pause whenever you choose.</p>
        </div>
        <div className="pl-hero-mark" aria-hidden="true"><span>◌</span><small>YOUR<br />CHOICE</small></div>
      </section>

      {refreshError && <div className="pl-alert pl-alert-danger" role="alert">{refreshError} <button type="button" onClick={() => void refresh(token)}>Retry</button></div>}
      {notice && <div className="pl-alert pl-alert-success" role="status">{notice}<button type="button" aria-label="Dismiss message" onClick={() => setNotice("")}>×</button></div>}
      {formError && <div className="pl-alert pl-alert-danger" role="alert">{formError}<button type="button" aria-label="Dismiss message" onClick={() => setFormError("")}>×</button></div>}

      {loading && !limits ? <div className="pl-loading" role="status"><IonSpinner name="crescent" /> Loading your secure limits…</div> : null}
      {!limits && !loading && <div className="pl-empty" role="status">Your play-limit status is not available yet. Please retry in a moment.</div>}

      {limits && <>
        {!limits.configured && <div className="pl-alert pl-alert-info pl-setup-banner" role="status">
          <strong>Your responsible-play limits are not set up yet.</strong>
          <span>Choose a daily spending cap, a session time limit, or both below. At least one limit is required before a session can start.</span>
        </div>}
        <div className="pl-section-title"><div><p className="pl-eyebrow">A CLEAR VIEW, AT A GLANCE</p><h2>Your wellbeing overview</h2></div><span className="pl-local-day">Resort day · Asia/Kolkata</span></div>

        <section className="pl-dashboard" aria-label="Responsible-play overview">
          <article className="pl-card pl-spend-card">
            <div className="pl-card-heading"><span className="pl-card-icon" aria-hidden="true">₹</span><span className="pl-card-kicker">DAILY SPENDING</span></div>
            <p className="pl-card-value">{formatINR(approvedSpend)}</p>
            <p className="pl-card-caption">Approved spending today</p>
            <div className="pl-progress-track" role="progressbar" aria-label="Daily spending used" aria-valuemin={0} aria-valuemax={dailyLimit === null ? Math.max(approvedSpend, 1) : Math.max(dailyLimit, 1)} aria-valuenow={dailyLimit === null ? approvedSpend : Math.min(approvedSpend, Math.max(dailyLimit, 1))}>
              <span style={{ width: `${spendPercent}%` }} />
            </div>
            <div className="pl-card-foot"><span>Daily limit: <strong>{formatINR(dailyLimit)}</strong></span><span>{remainingSpend === null ? "No limit set" : `${formatINR(remainingSpend)} remaining`}</span></div>
            {limits.spendingLimitReached && <div className="pl-limit-flag" role="status">Daily spending limit reached</div>}
          </article>

          <article className="pl-card pl-session-card">
            <div className="pl-card-heading"><span className="pl-card-icon" aria-hidden="true">◷</span><span className="pl-card-kicker">SESSION TIME</span><span className={`pl-status ${active ? "is-active" : cooldown ? "is-cooldown" : ""}`}><i />{active ? "Active" : cooldown ? "Cooldown" : "Ended"}</span></div>
            <p className="pl-card-value">{formatDuration(limits.elapsedSessionSeconds)}</p>
            <p className="pl-card-caption">Elapsed in current session</p>
            <div className="pl-card-foot pl-session-stats"><span>Limit <strong>{limits.sessionTimeLimitSeconds === null ? "Not set" : formatDuration(limits.sessionTimeLimitSeconds)}</strong></span><span>Remaining <strong>{formatDuration(limits.remainingSessionSeconds)}</strong></span></div>
            {limits.sessionLimitReached && <div className="pl-limit-flag" role="status">Session time limit reached</div>}
            {!active && cooldown && <div className="pl-cooldown-note" role="status">
              <strong>{cooldownRemaining !== null && cooldownRemaining > 0 ? `Restart available in ${formatDuration(cooldownRemaining)}` : "Restart cooldown"}</strong>
              <span>{cooldown.message} The server confirms when another session may start.</span>
            </div>}
          </article>
        </section>

        {(limits.spendingLimitReached || limits.sessionLimitReached) && <div className="pl-alert pl-alert-calm" role="alert">
          <strong>One of your limits has been reached.</strong> Take a pause. The resort service will not authorize top-ups beyond your limits.
        </div>}

        <div className="pl-content-grid">
          <section className="pl-panel" aria-labelledby="pl-limits-title">
            <div className="pl-panel-heading"><div><p className="pl-eyebrow">PERSONAL SETTINGS</p><h2 id="pl-limits-title">Choose your boundaries</h2></div><span className="pl-small-mark">01</span></div>
            <p className="pl-panel-intro">You can set a limit or make it tighter at any time. Existing limits cannot be raised or switched off.</p>

            <form className="pl-limit-form" onSubmit={saveDailyLimit}>
              <label className="pl-field" htmlFor="pl-daily-limit">Daily spending limit <span>INR</span></label>
              <div className="pl-input-row"><span className="pl-input-prefix">₹</span><input id="pl-daily-limit" type="number" inputMode="decimal" min="0" step="0.01" max={dailyLimit === null ? undefined : (dailyLimit / 100).toFixed(2)} required value={dailyInput} onChange={(event) => setDailyInput(event.target.value)} aria-describedby="pl-daily-help" /></div>
              <p id="pl-daily-help" className="pl-help">{dailyLimit === null ? "Set a personal cap for approved gaming spend each resort day." : `Your current cap is ${formatINR(dailyLimit)}. Enter a lower amount to tighten it.`}</p>
              <IonButton type="submit" disabled={actionBusy} className="pl-outline-button">{dailyLimit === null ? "Set daily limit" : "Lower daily limit"}</IonButton>
            </form>

            <form className="pl-limit-form" onSubmit={saveSessionLimit}>
              <label className="pl-field" htmlFor="pl-session-limit">Maximum session time <span>minutes</span></label>
              <div className="pl-input-row"><span className="pl-input-prefix pl-minute-prefix">min</span><input id="pl-session-limit" type="number" inputMode="decimal" min="0.0167" step="any" max={limits.sessionTimeLimitSeconds === null ? undefined : (limits.sessionTimeLimitSeconds / 60).toString()} required value={sessionInput} onChange={(event) => setSessionInput(event.target.value)} aria-describedby="pl-session-help" /></div>
              <p id="pl-session-help" className="pl-help">{limits.sessionTimeLimitSeconds === null ? "Set a maximum duration for each session." : `Your current cap is ${formatDuration(limits.sessionTimeLimitSeconds)}. Enter a shorter duration to tighten it.`}</p>
              <IonButton type="submit" disabled={actionBusy} className="pl-outline-button">{limits.sessionTimeLimitSeconds === null ? "Set session limit" : "Shorten session limit"}</IonButton>
            </form>
          </section>

          <div className="pl-side-column">
            <section className="pl-panel pl-session-controls" aria-labelledby="pl-session-controls-title">
              <div className="pl-panel-heading"><div><p className="pl-eyebrow">SESSION CHECK-IN</p><h2 id="pl-session-controls-title">{active ? "Your session is active" : "Take a moment"}</h2></div><span className="pl-small-mark">02</span></div>
              <p className="pl-panel-intro">{active ? "Your time is measured by the resort service. End your session whenever you wish." : "A new session can begin when your limits and the restart cooldown allow it."}</p>
              {active ? <IonButton expand="block" color="medium" disabled={actionBusy} onClick={() => void updateSession("end")} className="pl-end-button">{actionBusy ? "Please wait…" : "End session"}</IonButton> : <IonButton expand="block" disabled={actionBusy || !limits.configured} onClick={() => void updateSession("start")} className="pl-primary-button">{actionBusy ? "Checking with resort…" : "Start session"}</IonButton>}
              {!limits.configured && <p className="pl-help">Set at least one limit before starting a session.</p>}
              {cooldown && !active && <p className="pl-cooldown-inline">A 15-minute restart cooldown applies after each session. The resort service makes the final check.</p>}
            </section>

            <section className="pl-panel pl-authorization-panel" aria-labelledby="pl-auth-title">
              <div className="pl-panel-heading"><div><p className="pl-eyebrow">DEMONSTRATION ONLY</p><h2 id="pl-auth-title">Top-up authorization</h2></div><span className="pl-small-mark">03</span></div>
              <p className="pl-panel-intro">Check whether a requested amount fits your limits. The resort service makes the decision.</p>
              <div className="pl-no-funds" role="note"><strong>This does not move money.</strong><span>This endpoint records an authorization decision only. No wallet is credited and no funds are transferred.</span></div>
              <form className="pl-auth-form" onSubmit={submitAuthorization}>
                <label className="pl-field" htmlFor="pl-topup-amount">Requested amount <span>INR</span></label>
                <div className="pl-input-row"><span className="pl-input-prefix">₹</span><input id="pl-topup-amount" type="number" inputMode="decimal" min="0.01" step="0.01" required value={topUpInput} onChange={(event) => setTopUpInput(event.target.value)} /></div>
                <IonButton type="submit" expand="block" disabled={actionBusy || !active} className="pl-outline-button">{actionBusy ? "Checking with resort…" : "Check authorization"}</IonButton>
                {!active && <p className="pl-help">An active session is required for an authorization check.</p>}
              </form>
              {decision && <div className={`pl-decision ${decision.approved ? "decision-approved" : "decision-declined"}`} role="status">
                <strong>{decision.approved ? "Authorized within limits" : "Authorization declined"}</strong>
                <span>{humanizeReason(decision.reason)}</span>
                {decision.repeated && <small>Stored decision returned for a repeated request.</small>}
                <small>No funds were transferred.</small>
              </div>}
            </section>
          </div>
        </div>
        <footer className="pl-footer"><span>RESORTOS · RESPONSIBLE PLAY</span><span>Your limits are enforced by the resort service.</span></footer>
      </>}
    </main>
  );
}

function Brand() {
  return <div className="pl-brand"><span className="pl-brand-mark" aria-hidden="true">R</span><span>RESORTOS <i>·</i> <small>THOUGHTFUL LEISURE</small></span></div>;
}
