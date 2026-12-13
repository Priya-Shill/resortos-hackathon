import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  IonButton,
  IonInput,
  IonItem,
  IonLabel,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTextarea,
} from "@ionic/react";
import { BrowserQRCodeReader, type IScannerControls } from "@zxing/browser";
import "../../shared/resort-theme.css";

const API_BASE = (import.meta.env.VITE_BFF_BASE_URL || "").replace(/\/+$/, "");

type ApiFailure = Error & { status?: number };
type LoginResponse = { accessToken: string; tokenType: string; expiresIn: number };
type Activity = { activityId: string; name: string; category: string };
type Campaign = {
  campaignId: string;
  activityId: string;
  activityName: string;
  name: string;
  description: string;
  bonusPoints: number | string;
  startsAt: string;
  endsAt: string;
  eligibilityRules: { minimumTier?: string };
  maxTotalClaims: number | null;
  maxClaimsPerGuest: number;
  status: "draft" | "active" | "paused" | "ended";
  claims: number;
  verifiedCompletions: number;
};
type Analytics = {
  campaignId: string;
  claims: number;
  verifiedCompletions: number;
  pointsAwarded: number | string;
  remainingRewards: number | null;
};
type CheckIn = {
  status: "completed" | "already_completed";
  completionId?: string;
  reward?: { campaignId: string; claimId: string; pointsAwarded: number | string } | null;
  rewarded?: boolean;
  pointsAwarded?: number | string | null;
};

class RequestError extends Error {
  constructor(readonly status: number) { super("Request failed"); }
}

async function request<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "omit",
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new Error("The resort service could not be reached. Please try again.");
  }
  if (!response.ok) throw new RequestError(response.status);
  return response.json() as Promise<T>;
}

function safeError(error: unknown, login = false) {
  if (error instanceof RequestError && error.status === 401) {
    return login ? "Email or password was not recognized." : "Your operator session has expired. Sign in again.";
  }
  if (error instanceof RequestError && error.status === 404) return "The requested campaign or activity is no longer available.";
  if (error instanceof Error && !(error instanceof RequestError)) return error.message;
  return "We could not complete that request. Please try again.";
}

function categoryName(value: string) {
  return value.replace(/[_-]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function dateLabel(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(date)
    : "Date unavailable";
}

export default function CampaignConsole({ onBack }: { onBack: () => void }) {
  // Operator credentials exist only in this component's memory and are separate from guest auth.
  const [operatorToken, setOperatorToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [activities, setActivities] = useState<Activity[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState("");
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [activityId, setActivityId] = useState("");
  const [bonusPoints, setBonusPoints] = useState("100");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [minimumTier, setMinimumTier] = useState("");
  const [maxTotalClaims, setMaxTotalClaims] = useState("50");
  const [maxClaimsPerGuest, setMaxClaimsPerGuest] = useState("1");
  const [creating, setCreating] = useState(false);
  const [analytics, setAnalytics] = useState<Record<string, Analytics>>({});
  const [analyticsBusy, setAnalyticsBusy] = useState<string | null>(null);
  const [manualToken, setManualToken] = useState("");
  const [checkInBusy, setCheckInBusy] = useState(false);
  const [checkInError, setCheckInError] = useState("");
  const [checkInResult, setCheckInResult] = useState<CheckIn | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerError, setScannerError] = useState("");
  const [scannerBusy, setScannerBusy] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const checkingRef = useRef(false);

  async function loadConsole(token: string) {
    setLoading(true);
    setPageError("");
    try {
      const [activityResponse, campaignResponse] = await Promise.all([
        request<{ activities: Activity[] }>("/api/operator/activities", token),
        request<{ campaigns: Campaign[] }>("/api/operator/campaigns", token),
      ]);
      setActivities(activityResponse.activities);
      setCampaigns(campaignResponse.campaigns);
      setActivityId((current) => current || activityResponse.activities[0]?.activityId || "");
    } catch (error) {
      setPageError(safeError(error));
      if (error instanceof RequestError && error.status === 401) setOperatorToken(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (operatorToken) void loadConsole(operatorToken);
    // Load only after the independent operator session becomes available.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operatorToken]);

  useEffect(() => {
    if (!scannerOpen || !operatorToken || !videoRef.current) return;
    let cancelled = false;
    const reader = new BrowserQRCodeReader();
    void reader.decodeFromVideoDevice(undefined, videoRef.current, (result, _error, controls) => {
      controlsRef.current = controls;
      if (result && !checkingRef.current) {
        controls.stop();
        setScannerOpen(false);
        void submitCheckIn(result.getText());
      }
    }).then((controls) => {
      if (cancelled) controls.stop();
      else controlsRef.current = controls;
      setScannerBusy(false);
    }).catch(() => {
      if (!cancelled) {
        setScannerOpen(false);
        setScannerBusy(false);
        setScannerError("Camera access was unavailable. Check browser permission or enter the token manually.");
      }
    });
    return () => {
      cancelled = true;
      controlsRef.current?.stop();
      controlsRef.current = null;
    };
  }, [scannerOpen, operatorToken]);

  useEffect(() => () => controlsRef.current?.stop(), []);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError("");
    try {
      const result = await request<LoginResponse>("/api/auth/operator/login", undefined, {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (result.tokenType !== "Bearer" || !result.accessToken) throw new Error("Operator sign-in could not be completed.");
      setOperatorToken(result.accessToken);
      setPassword("");
    } catch (error) {
      setPassword("");
      setLoginError(safeError(error, true));
    } finally {
      setLoginBusy(false);
    }
  }

  async function createCampaign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!operatorToken) return;
    setCreating(true);
    setPageError("");
    setNotice("");
    try {
      const result = await request<{ campaign: Campaign }>("/api/operator/campaigns", operatorToken, {
        method: "POST",
        body: JSON.stringify({
          activityId,
          name: name.trim(),
          description: description.trim(),
          bonusPoints: Number(bonusPoints),
          startsAt: new Date(`${startsAt}:00+05:30`).toISOString(),
          endsAt: new Date(`${endsAt}:00+05:30`).toISOString(),
          eligibilityRules: minimumTier ? { minimumTier } : {},
          maxTotalClaims: Number(maxTotalClaims),
          maxClaimsPerGuest: Number(maxClaimsPerGuest),
        }),
      });
      setNotice(`“${result.campaign.name}” was created as a draft.`);
      setName("");
      setDescription("");
      await loadConsole(operatorToken);
    } catch (error) {
      setPageError(safeError(error));
      if (error instanceof RequestError && error.status === 401) setOperatorToken(null);
    } finally {
      setCreating(false);
    }
  }

  async function setCampaignStatus(campaign: Campaign, status: "active" | "paused" | "ended") {
    if (!operatorToken) return;
    setPageError("");
    setNotice("");
    try {
      await request(`/api/operator/campaigns/${encodeURIComponent(campaign.campaignId)}/status`, operatorToken, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      setNotice(`Campaign status updated to ${status}.`);
      await loadConsole(operatorToken);
    } catch (error) {
      setPageError(safeError(error));
      if (error instanceof RequestError && error.status === 401) setOperatorToken(null);
    }
  }

  async function refreshAnalytics(campaignId: string) {
    if (!operatorToken) return;
    setAnalyticsBusy(campaignId);
    setPageError("");
    try {
      const result = await request<Analytics>(`/api/operator/campaigns/${encodeURIComponent(campaignId)}/analytics`, operatorToken);
      setAnalytics((current) => ({ ...current, [campaignId]: result }));
    } catch (error) {
      setPageError(safeError(error));
      if (error instanceof RequestError && error.status === 401) setOperatorToken(null);
    } finally {
      setAnalyticsBusy(null);
    }
  }

  async function submitCheckIn(passToken: string) {
    if (!operatorToken || !passToken || checkingRef.current) return;
    checkingRef.current = true;
    setCheckInBusy(true);
    setCheckInError("");
    setCheckInResult(null);
    setScannerError("");
    try {
      const result = await request<CheckIn>("/api/operator/reservations/check-in", operatorToken, {
        method: "POST",
        body: JSON.stringify({ passToken }),
      });
      setCheckInResult(result);
    } catch (error) {
      setCheckInError(safeError(error));
      if (error instanceof RequestError && error.status === 401) setOperatorToken(null);
    } finally {
      setManualToken("");
      checkingRef.current = false;
      setCheckInBusy(false);
    }
  }

  async function startScanner() {
    setScannerError("");
    setCheckInError("");
    setCheckInResult(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setScannerError("Camera scanning is unavailable. Enter the pass token manually instead.");
      return;
    }
    setScannerBusy(true);
    setScannerOpen(true);
  }

  function stopScanner() {
    controlsRef.current?.stop();
    controlsRef.current = null;
    setScannerOpen(false);
  }

  function logout() {
    stopScanner();
    setOperatorToken(null);
    setPassword("");
    setCampaigns([]);
    setActivities([]);
    setAnalytics({});
    setManualToken("");
    setCheckInResult(null);
    setNotice("");
    setPageError("");
  }

  if (!operatorToken) {
    return <section className="ops-shell ops-login">
      <header className="sd-topline"><div className="sd-brand"><span className="ops-brand-mark">O</span><span>RESORT<span className="sd-brand-light">OS</span><small className="ops-label">OPERATOR CONSOLE</small></span></div><IonButton fill="clear" onClick={onBack}>Back to sign-in choices</IonButton></header>
      <div className="ops-login-card">
        <p className="ops-eyebrow">AUTHORIZED TEAM ACCESS</p><h1>Operator console</h1>
        <p className="ops-muted">Manage resort activity campaigns and verify guest reservation passes.</p>
        <form className="sd-form" onSubmit={handleLogin}>
          <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Operator email</IonLabel><IonInput type="email" autocomplete="username" required value={email} onIonInput={(event) => setEmail(event.detail.value ?? "")} /></IonItem>
          <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Password</IonLabel><IonInput type="password" autocomplete="current-password" required value={password} onIonInput={(event) => setPassword(event.detail.value ?? "")} /></IonItem>
          {loginError && <p className="sd-error" role="alert">{loginError}</p>}
          <IonButton className="ops-primary sd-wide" type="submit" disabled={loginBusy}>{loginBusy ? <IonSpinner name="crescent" /> : "Sign in as operator"}</IonButton>
        </form>
        <p className="ops-note">Operator access is separate from guest sign-in. Credentials are not saved in this browser.</p>
      </div>
    </section>;
  }

  return <section className="ops-shell">
    <header className="sd-topline"><div className="sd-brand"><span className="ops-brand-mark">O</span><span>RESORT<span className="sd-brand-light">OS</span><small className="ops-label">OPERATOR CONSOLE</small></span></div><div className="sd-user"><span className="ops-status-dot" /> Team access <IonButton fill="clear" size="small" onClick={logout}>Sign out</IonButton><IonButton fill="outline" size="small" onClick={onBack}>Switch account</IonButton></div></header>
    <div className="ops-content">
      <div className="ops-heading"><div><p className="ops-eyebrow">RESORT OPERATIONS</p><h1>Campaigns &amp; check-in</h1><p className="ops-muted">Reward verified participation in resort activities. Rewards are never based on gambling or losses.</p></div><span className="ops-secure-badge">OPERATOR ONLY</span></div>
      {notice && <div className="sd-success" role="status">{notice}</div>}
      {pageError && <div className="sd-state sd-state-error" role="alert"><strong>Action unavailable</strong><span>{pageError}</span></div>}

      <div className="ops-grid">
        <section className="ops-panel">
          <div className="ops-panel-heading"><div><p className="ops-eyebrow">NEW CAMPAIGN</p><h2>Offer activity points</h2></div></div>
          {loading && activities.length === 0 ? <div className="sd-state"><IonSpinner name="crescent" /><span>Loading resort activities…</span></div> : activities.length === 0 ? <div className="sd-state"><strong>No activities available</strong><span>Active non-gambling activities will appear here.</span></div> : <form className="sd-form ops-form" onSubmit={createCampaign}>
            <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Campaign name</IonLabel><IonInput required maxlength={120} value={name} onIonInput={(event) => setName(event.detail.value ?? "")} /></IonItem>
            <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Description</IonLabel><IonTextarea required maxlength={500} rows={3} value={description} onIonInput={(event) => setDescription(event.detail.value ?? "")} /></IonItem>
            <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Resort activity</IonLabel><IonSelect value={activityId} interface="popover" onIonChange={(event) => setActivityId(event.detail.value)}>{activities.map((activity) => <IonSelectOption key={activity.activityId} value={activity.activityId}>{activity.name} · {categoryName(activity.category)}</IonSelectOption>)}</IonSelect></IonItem>
            <div className="ops-form-row"><label className="ops-field"><span>Bonus points</span><input type="number" min="1" step="1" required value={bonusPoints} onChange={(event) => setBonusPoints(event.target.value)} /></label><label className="ops-field"><span>Minimum loyalty tier</span><select value={minimumTier} onChange={(event) => setMinimumTier(event.target.value)}><option value="">All tiers</option><option value="silver">Silver and above</option><option value="gold">Gold and above</option><option value="platinum">Platinum</option></select></label></div>
            <div className="ops-form-row"><label className="ops-field"><span>Starts · Asia/Kolkata</span><input type="datetime-local" required value={startsAt} onChange={(event) => setStartsAt(event.target.value)} /></label><label className="ops-field"><span>Ends · Asia/Kolkata</span><input type="datetime-local" required value={endsAt} onChange={(event) => setEndsAt(event.target.value)} /></label></div>
            <div className="ops-form-row"><label className="ops-field"><span>Total reward limit</span><input type="number" min="1" step="1" required value={maxTotalClaims} onChange={(event) => setMaxTotalClaims(event.target.value)} /></label><label className="ops-field"><span>Rewards per guest</span><input type="number" min="1" step="1" required value={maxClaimsPerGuest} onChange={(event) => setMaxClaimsPerGuest(event.target.value)} /></label></div>
            <p className="ops-note">New campaigns start as drafts. Times are entered in your device’s local time and stored by the server.</p>
            <IonButton className="ops-primary sd-wide" type="submit" disabled={creating || activities.length === 0}>{creating ? <IonSpinner name="crescent" /> : "Create draft campaign"}</IonButton>
          </form>}
        </section>

        <section className="ops-panel ops-checkin-panel">
          <div className="ops-panel-heading"><div><p className="ops-eyebrow">VERIFIED ATTENDANCE</p><h2>Reservation check-in</h2></div><span className="ops-checkin-icon">✓</span></div>
          <p className="ops-muted">Scan a guest’s signed reservation pass to verify their activity completion. Eligible campaign points are awarded by the server.</p>
          <div className="ops-scan-actions"><IonButton className="ops-primary" onClick={() => void startScanner()} disabled={scannerBusy || checkInBusy}>{scannerBusy ? <IonSpinner name="crescent" /> : "Scan reservation QR"}</IonButton>{scannerOpen && <IonButton fill="outline" onClick={stopScanner}>Stop camera</IonButton>}</div>
          {scannerOpen && <div className="ops-video-wrap"><video ref={videoRef} className="ops-video" muted playsInline aria-label="Camera view for scanning a reservation QR code" /><p className="ops-note">Hold the guest’s QR pass in front of the camera.</p></div>}
          {scannerError && <p className="sd-error" role="alert">{scannerError}</p>}
          <div className="ops-divider"><span>OR ENTER PASS TOKEN</span></div>
          <form className="sd-form" onSubmit={(event) => { event.preventDefault(); const token = manualToken.trim(); setManualToken(""); void submitCheckIn(token); }}>
            <IonItem className="sd-input" lines="none"><IonLabel position="stacked">Reservation pass token</IonLabel><IonInput type="password" autocomplete="off" required value={manualToken} onIonInput={(event) => setManualToken(event.detail.value ?? "")} /></IonItem>
            <p className="ops-note">The token is sent for verification and is never shown in the result.</p>
            <IonButton className="ops-secondary sd-wide" type="submit" disabled={checkInBusy || !manualToken}>{checkInBusy ? <IonSpinner name="crescent" /> : "Verify and check in"}</IonButton>
          </form>
          {checkInError && <p className="sd-error" role="alert">{checkInError}</p>}
          {checkInResult && <div className={checkInResult.status === "completed" ? "ops-result" : "ops-result ops-result-muted"} role="status">
            <strong>{checkInResult.status === "already_completed" ? "Already checked in" : "Activity completion verified"}</strong>
            {checkInResult.status === "already_completed" ? <span>{checkInResult.rewarded ? `Previously awarded ${checkInResult.pointsAwarded} bonus points.` : "This reservation was already completed. No additional reward was issued."}</span> : checkInResult.reward ? <span>{checkInResult.reward.pointsAwarded} bonus points awarded for this verified completion.</span> : <span>Completion recorded. No active eligible campaign reward was available.</span>}
          </div>}
        </section>
      </div>

      <section className="ops-panel ops-campaign-list">
        <div className="ops-panel-heading"><div><p className="ops-eyebrow">CAMPAIGN OVERVIEW</p><h2>Manage campaigns</h2></div><IonButton fill="outline" onClick={() => operatorToken && void loadConsole(operatorToken)} disabled={loading}>{loading ? <IonSpinner name="crescent" /> : "Refresh"}</IonButton></div>
        {loading && campaigns.length === 0 ? <div className="sd-state"><IonSpinner name="crescent" /><span>Loading campaigns…</span></div> : campaigns.length === 0 ? <div className="sd-state"><strong>No campaigns yet</strong><span>Create a campaign draft to get started.</span></div> : <div className="ops-campaign-list-items">{campaigns.map((campaign) => {
          const stats = analytics[campaign.campaignId];
          const remaining = stats?.remainingRewards ?? (campaign.maxTotalClaims === null ? null : Math.max(0, campaign.maxTotalClaims - campaign.claims));
          return <article className="ops-campaign-row" key={campaign.campaignId}>
            <div className="ops-campaign-main"><div><span className={`ops-status ops-status-${campaign.status}`}>{campaign.status}</span><h3>{campaign.name}</h3><p>{campaign.activityName} · {campaign.bonusPoints} points · ends {dateLabel(campaign.endsAt)}</p></div><div className="ops-campaign-count"><strong>{stats?.claims ?? campaign.claims}</strong><span>claims</span></div></div>
            <p className="ops-campaign-description">{campaign.description}</p>
            <div className="ops-campaign-actions">
              {campaign.status === "draft" || campaign.status === "paused" ? <IonButton size="small" className="ops-secondary" onClick={() => void setCampaignStatus(campaign, "active")}>Activate</IonButton> : null}
              {campaign.status === "active" ? <IonButton size="small" fill="outline" onClick={() => void setCampaignStatus(campaign, "paused")}>Pause</IonButton> : null}
              {campaign.status !== "ended" ? <IonButton size="small" fill="clear" color="medium" onClick={() => void setCampaignStatus(campaign, "ended")}>End campaign</IonButton> : null}
              <IonButton size="small" fill="clear" onClick={() => void refreshAnalytics(campaign.campaignId)} disabled={analyticsBusy === campaign.campaignId}>{analyticsBusy === campaign.campaignId ? <IonSpinner name="crescent" /> : "Refresh analytics"}</IonButton>
            </div>
            <div className="ops-metrics"><span><strong>{stats?.verifiedCompletions ?? campaign.verifiedCompletions}</strong> verified completions</span><span><strong>{stats?.pointsAwarded ?? "—"}</strong> points awarded</span><span><strong>{remaining === null ? "No cap" : remaining}</strong> rewards remaining</span></div>
          </article>;
        })}</div>}
      </section>
      <p className="ops-footnote">Only verified non-gambling activity completions can earn campaign points. This console does not process payments or gambling activity.</p>
    </div>
  </section>;
}
