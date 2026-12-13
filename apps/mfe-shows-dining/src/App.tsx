import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  IonButton,
  IonCard,
  IonCardContent,
  IonChip,
  IonInput,
  IonItem,
  IonLabel,
  IonModal,
  IonSegment,
  IonSegmentButton,
  IonSpinner,
} from "@ionic/react";
import { QRCodeSVG } from "qrcode.react";
import CampaignConsole from "./CampaignConsole";
import Concierge from "./Concierge";
import "../../shared/resort-theme.css";
import "./shows-dining.css";

const API_BASE = (import.meta.env.VITE_BFF_BASE_URL || "").replace(/\/+$/, "");

type Experience = {
  eventId: string;
  activityId: string;
  name: string;
  category: string;
  description: string | null;
  startsAt: string;
  endsAt: string;
  capacity: number;
  remainingAvailability: number;
};

type Reservation = {
  reservationId: string;
  eventId: string;
  activityId: string;
  experienceName: string;
  experienceCategory: string;
  startsAt: string;
  endsAt: string;
  partySize: number;
  status: string;
  createdAt: string;
};

type LoginResponse = { accessToken: string; tokenType: string; expiresIn: number };
type PassResponse = { passToken: string; expiresAt: string };
type BookingResponse = { reservationId: string; partySize: number; status: string };
type Section = "explore" | "reservations" | "campaigns" | "concierge" | "account";
type EntryMode = "choose" | "guest" | "operator";
type GuestCampaign = {
  campaignId: string; activityName: string; activityCategory: string;
  name: string;
  description: string;
  bonusPoints: number | string;
  endsAt: string;
  eligibilityRules: { minimumTier?: string };
  eligible: boolean; guestClaims: number; maxClaimsPerGuest: number; claimsRemaining: number | null;
};
type CampaignReward = { claimId: string; campaignName: string; activityName: string; pointsAwarded: number | string; verifiedAt: string };
type PassCopyFeedback = { kind: "success" | "error"; message: string };

class ApiError extends Error {
  constructor(readonly status: number) {
    super("Request failed");
  }
}

async function apiRequest<T>(path: string, options: RequestInit = {}, accessToken?: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: "omit",
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new Error("The resort service could not be reached. Please try again.");
  }
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<T>;
}

function formatDate(value: string, includeTime = true) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date to be confirmed";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(includeTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(date);
}

function categoryLabel(category: string) {
  return category.replace(/[_-]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function createIdempotencyKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorMessage(error: unknown, context: "login" | "booking" | "pass" | "general") {
  if (!(error instanceof ApiError)) {
    return error instanceof Error ? error.message : "Something went wrong. Please try again.";
  }
  if (error.status === 401) return context === "login" ? "Email or password was not recognized." : "Your session has expired. Please sign in again.";
  if (error.status === 409 && context === "booking") return "Availability changed while you were booking. Choose another party size or experience.";
  if (error.status === 404 && context === "pass") return "This reservation could not be found.";
  if (error.status === 409 && context === "pass") return "A pass is not available for this reservation right now.";
  if (error.status === 429) return "Too many attempts. Please wait a moment and try again.";
  return "We couldn’t complete that request. Please try again.";
}

type ShowsSummary = { reservations: number | null; campaigns: number | null; experiences: number | null };
type ShowsDiningProps = { embedded?: boolean; initialSection?: Section; onSectionChange?: (section: Section) => void; onDashboardSummaryChange?: (summary: ShowsSummary) => void };
function ShowsDiningApp({ embedded = false, initialSection = "explore", onSectionChange, onDashboardSummaryChange }: ShowsDiningProps) {
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [guestEmail, setGuestEmail] = useState("");
  const [section, setSection] = useState<Section>(initialSection);
  const [entryMode, setEntryMode] = useState<EntryMode>("choose");
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState("");

  const [experiences, setExperiences] = useState<Experience[]>([]);
  const [experienceLoading, setExperienceLoading] = useState(false);
  const [experienceError, setExperienceError] = useState("");
  const [category, setCategory] = useState("");
  const [categories, setCategories] = useState<string[]>([]);
  const [selectedExperience, setSelectedExperience] = useState<Experience | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [partySize, setPartySize] = useState("2");
  const [bookingLoading, setBookingLoading] = useState(false);
  const [bookingError, setBookingError] = useState("");
  const [bookingConfirmation, setBookingConfirmation] = useState("");

  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [selectedReservation, setSelectedReservation] = useState<Reservation | null>(null);
  const [pass, setPass] = useState<PassResponse | null>(null);
  const [passLoading, setPassLoading] = useState(false);
  const [passError, setPassError] = useState("");
  const [passCopyFeedback, setPassCopyFeedback] = useState<PassCopyFeedback | null>(null);
  const passCopyTimer = useRef<number | null>(null);
  const [campaigns, setCampaigns] = useState<GuestCampaign[]>([]);
  const [campaignRewards, setCampaignRewards] = useState<CampaignReward[]>([]);
  const [campaignLoading, setCampaignLoading] = useState(false);
  const [campaignError, setCampaignError] = useState("");

  useEffect(() => () => {
    if (passCopyTimer.current !== null) window.clearTimeout(passCopyTimer.current);
  }, []);

  useEffect(() => { setSection(initialSection); }, [initialSection]);
  function changeSection(next: Section) { setSection(next); onSectionChange?.(next); }
  useEffect(() => {
    onDashboardSummaryChange?.({
      reservations: accessToken ? reservations.filter((item) => item.status === "confirmed" && new Date(item.startsAt).getTime() >= Date.now()).length : null,
      campaigns: accessToken ? campaigns.filter((item) => item.eligible && (item.claimsRemaining === null || item.claimsRemaining > 0)).length : null,
      experiences: accessToken ? experiences.length : null,
    });
  }, [accessToken, reservations, campaigns, experiences]);

  async function loadExperiences(token: string, filter: string) {
    setExperienceLoading(true);
    setExperienceError("");
    try {
      const query = filter ? `?category=${encodeURIComponent(filter)}` : "";
      const result = await apiRequest<{ experiences: Experience[] }>(`/api/experiences${query}`, {}, token);
      setExperiences(result.experiences);
      if (!filter) {
        setCategories([...new Set(result.experiences.map((experience) => experience.category))].sort());
      }
    } catch (error) {
      setExperienceError(errorMessage(error, "general"));
    } finally {
      setExperienceLoading(false);
    }
  }

  async function loadReservations(token: string) {
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const result = await apiRequest<{ reservations: Reservation[] }>("/api/reservations?limit=50", {}, token);
      setReservations(result.reservations);
    } catch (error) {
      setHistoryError(errorMessage(error, "general"));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function loadGuestCampaigns(token: string) {
    setCampaignLoading(true);
    setCampaignError("");
    try {
      const [activeResult, rewardsResult] = await Promise.all([
        apiRequest<{ campaigns: GuestCampaign[] }>("/api/campaigns", {}, token),
        apiRequest<{ rewards: CampaignReward[] }>("/api/campaigns/rewards", {}, token),
      ]);
      setCampaigns(activeResult.campaigns);
      setCampaignRewards(rewardsResult.rewards);
    } catch (error) {
      setCampaignError(errorMessage(error, "general"));
      if (error instanceof ApiError && error.status === 401) setAccessToken(null);
    } finally {
      setCampaignLoading(false);
    }
  }

  useEffect(() => {
    if (accessToken && section === "explore") void loadExperiences(accessToken, category);
    if (accessToken && section === "reservations") void loadReservations(accessToken);
    if (accessToken && section === "campaigns") void loadGuestCampaigns(accessToken);
    // Reload only when the signed-in section or filter changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessToken, section, category]);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginError("");
    setLoginLoading(true);
    try {
      const result = await apiRequest<LoginResponse>("/api/auth/guest/login", {
        method: "POST",
        body: JSON.stringify({ email: loginEmail.trim(), password: loginPassword }),
      });
      if (result.tokenType !== "Bearer" || typeof result.accessToken !== "string" || !result.accessToken) {
        throw new Error("Sign-in could not be completed. Please try again.");
      }
      setAccessToken(result.accessToken);
      setGuestEmail(loginEmail.trim());
      setLoginPassword("");
      setSection(initialSection);
    } catch (error) {
      setLoginPassword("");
      setLoginError(errorMessage(error, "login"));
    } finally {
      setLoginLoading(false);
    }
  }

  async function openExperience(experience: Experience) {
    setSelectedExperience(experience);
    setDetailLoading(true);
    setDetailError("");
    setBookingError("");
    setBookingConfirmation("");
    setPartySize("2");
    try {
      const result = await apiRequest<{ experience: Experience }>(`/api/experiences/${encodeURIComponent(experience.eventId)}`, {}, accessToken!);
      setSelectedExperience(result.experience);
      setPartySize(String(Math.max(1, Math.min(2, result.experience.remainingAvailability))));
    } catch (error) {
      setDetailError(errorMessage(error, "general"));
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleBooking(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedExperience) return;
    const count = Number(partySize);
    if (!Number.isInteger(count) || count < 1 || count > selectedExperience.remainingAvailability) {
      setBookingError(`Choose between 1 and ${selectedExperience.remainingAvailability} guests.`);
      return;
    }
    setBookingError("");
    setBookingLoading(true);
    try {
      const idempotencyKey = createIdempotencyKey();
      const result = await apiRequest<BookingResponse>("/api/reservations", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ eventId: selectedExperience.eventId, partySize: count }),
      }, accessToken!);
      setBookingConfirmation(result.reservationId);
      setSelectedExperience(null);
      await loadExperiences(accessToken!, category);
      void loadReservations(accessToken!);
    } catch (error) {
      setBookingError(errorMessage(error, "booking"));
    } finally {
      setBookingLoading(false);
    }
  }

  async function openReservation(reservation: Reservation) {
    setSelectedReservation(reservation);
    setPass(null);
    setPassError("");
    setPassCopyFeedback(null);
    if (passCopyTimer.current !== null) window.clearTimeout(passCopyTimer.current);
    setPassLoading(true);
    try {
      const result = await apiRequest<PassResponse>(
        `/api/reservations/${encodeURIComponent(reservation.reservationId)}/pass`,
        {},
        accessToken!,
      );
      if (typeof result.passToken !== "string" || !result.passToken || typeof result.expiresAt !== "string") {
        throw new Error("The pass is temporarily unavailable.");
      }
      setPass(result);
    } catch (error) {
      setPassError(errorMessage(error, "pass"));
    } finally {
      setPassLoading(false);
    }
  }

  function closePass() {
    setSelectedReservation(null);
    setPass(null);
    setPassError("");
    setPassCopyFeedback(null);
    if (passCopyTimer.current !== null) window.clearTimeout(passCopyTimer.current);
  }

  async function copyPassToken() {
    if (!pass?.passToken) return;
    if (passCopyTimer.current !== null) window.clearTimeout(passCopyTimer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(pass.passToken);
      setPassCopyFeedback({ kind: "success", message: "Pass token copied. Paste it into the Operator Console." });
    } catch {
      setPassCopyFeedback({ kind: "error", message: "Clipboard access is unavailable. Please show the QR pass to the operator instead." });
    }
    passCopyTimer.current = window.setTimeout(() => setPassCopyFeedback(null), 4000);
  }

  function logout() {
    setAccessToken(null);
    setGuestEmail("");
    setExperiences([]);
    setReservations([]);
    setCampaigns([]);
    setCampaignRewards([]);
    setSelectedExperience(null);
    closePass();
    setSection(initialSection);
    setEntryMode("choose");
    setLoginEmail("");
    setLoginPassword("");
  }

  if (entryMode === "operator") {
    return <main className="sd-app"><CampaignConsole onBack={() => setEntryMode("choose")} /><footer className="sd-footer"><span>RESORTOS OPERATIONS</span><span>Verified experiences, thoughtfully rewarded.</span></footer></main>;
  }

  if (!accessToken) {
    if (entryMode === "choose") {
      return <main className={`sd-app sd-login-shell sd-entry-shell${embedded ? " sd-embedded" : ""}`}>
        <section className="sd-entry-card">
          <div className="sd-brand"><span className="sd-brand-mark">R</span><span>RESORT<span className="sd-brand-light">OS</span></span></div>
          <p className="sd-eyebrow">WELCOME TO RESORTOS</p>
          <h1>How would you like<br /><em>to sign in?</em></h1>
          <p className="sd-muted">Choose the sign-in for your visit.</p>
          <div className="sd-entry-options" aria-label="Choose sign-in type">
            <button type="button" className="sd-entry-option" onClick={() => setEntryMode("guest")}>
              <span className="sd-entry-option-mark" aria-hidden="true">G</span>
              <span><strong>Guest</strong><small>Explore and book resort experiences</small></span>
              <span className="sd-entry-arrow" aria-hidden="true">&rarr;</span>
            </button>
            <button type="button" className="sd-entry-option sd-entry-operator" onClick={() => setEntryMode("operator")}>
              <span className="sd-entry-option-mark" aria-hidden="true">R</span>
              <span><strong>Operator</strong><small>Authorized resort staff sign in here</small></span>
              <span className="sd-entry-arrow" aria-hidden="true">&rarr;</span>
            </button>
          </div>
          <p className="sd-footnote">Team tools require a separate authorized sign-in.</p>
        </section>
        <div className="sd-login-art" aria-hidden="true"><span>Discover the<br /><em>extraordinary.</em></span><small>EXPERIENCES, AT YOUR PACE</small></div>
      </main>;
    }
    return (
      <main className={`sd-app sd-login-shell${embedded ? " sd-embedded" : ""}`}>
        <section className="sd-login-card">
          <div className="sd-brand"><span className="sd-brand-mark">R</span><span>RESORT<span className="sd-brand-light">OS</span></span></div>
          <IonButton fill="clear" size="small" onClick={() => { setEntryMode("choose"); setLoginError(""); setLoginPassword(""); }}>Back to sign-in choices</IonButton>
          <p className="sd-eyebrow">YOUR STAY, BEAUTIFULLY PLANNED</p>
          <h1>Make room for<br /><em>something memorable.</em></h1>
          <p className="sd-muted">Sign in to explore resort experiences, reserve your place, and keep your passes close.</p>
          <form onSubmit={handleLogin} className="sd-form">
            <IonItem className="sd-input" lines="none">
              <IonLabel position="stacked">Email address</IonLabel>
              <IonInput type="email" autocomplete="username" required value={loginEmail} onIonInput={(event) => setLoginEmail(event.detail.value ?? "")} />
            </IonItem>
            <IonItem className="sd-input" lines="none">
              <IonLabel position="stacked">Password</IonLabel>
              <IonInput type="password" autocomplete="current-password" required value={loginPassword} onIonInput={(event) => setLoginPassword(event.detail.value ?? "")} />
            </IonItem>
            {loginError && <p className="sd-error" role="alert">{loginError}</p>}
            <IonButton className="sd-primary sd-wide" type="submit" disabled={loginLoading}>
              {loginLoading ? <IonSpinner name="crescent" /> : "Sign in to your stay"}
            </IonButton>
          </form>
          <p className="sd-footnote">Your account is protected. Your sign-in stays on this device only while this page is open.</p>
        </section>
        <div className="sd-login-art" aria-hidden="true"><span>Discover the<br /><em>extraordinary.</em></span><small>EXPERIENCES, AT YOUR PACE</small></div>
      </main>
    );
  }

  return (
    <main className={`sd-app${embedded ? " sd-embedded" : ""}`}>
      <header className="sd-topline">
        <div className="sd-brand"><span className="sd-brand-mark">R</span><span>RESORT<span className="sd-brand-light">OS</span></span></div>
        <div className="sd-user"><span className="sd-status-dot" /> <span className="sd-user-email">{guestEmail}</span><IonButton fill="clear" size="small" onClick={logout}>Sign out</IonButton></div>
      </header>

      {!embedded && <nav className="sd-nav" aria-label="Guest navigation">
        <IonSegment value={section} onIonChange={(event) => changeSection(event.detail.value as Section)}>
          <IonSegmentButton value="explore"><IonLabel>Explore</IonLabel></IonSegmentButton>
          <IonSegmentButton value="reservations"><IonLabel>My reservations</IonLabel></IonSegmentButton>
          <IonSegmentButton value="campaigns"><IonLabel>Campaigns</IonLabel></IonSegmentButton>
          <IonSegmentButton value="concierge"><IonLabel>Concierge</IonLabel></IonSegmentButton>
          <IonSegmentButton value="account"><IonLabel>Account</IonLabel></IonSegmentButton>
        </IonSegment>
      </nav>}

      <div hidden={section !== "concierge"}>
        <Concierge accessToken={accessToken} onUnauthorized={() => setAccessToken(null)} />
      </div>

      {section === "explore" && <section className="sd-content">
        <div className="sd-hero">
          <div><p className="sd-eyebrow">THE RESORT, YOUR WAY</p><h1>Moments worth<br /><em>making time for.</em></h1><p className="sd-muted">From a table by the water to the perfect night out, find your next favorite moment.</p></div>
          <div className="sd-hero-stamp"><span>✦</span><small>CURATED FOR<br />YOUR STAY</small></div>
        </div>
        {bookingConfirmation && <div className="sd-success" role="status"><strong>Your reservation is confirmed.</strong><span>It’s ready in My reservations.</span><button onClick={() => setBookingConfirmation("")} aria-label="Dismiss confirmation">×</button></div>}
        <div className="sd-section-heading"><div><p className="sd-eyebrow">FIND YOUR EXPERIENCE</p><h2>Available now</h2></div><span className="sd-count">{experiences.length} experiences</span></div>
        <div className="sd-filters" aria-label="Filter experiences by category">
          <IonChip className={!category ? "sd-chip selected" : "sd-chip"} onClick={() => setCategory("")}>Everything</IonChip>
          {categories.map((item) => <IonChip key={item} className={category === item ? "sd-chip selected" : "sd-chip"} onClick={() => setCategory(item)}>{categoryLabel(item)}</IonChip>)}
        </div>
        {experienceLoading ? <div className="sd-state"><IonSpinner name="crescent" /><span>Finding your next experience…</span></div> : experienceError ? <div className="sd-state sd-state-error" role="alert"><strong>We couldn’t load experiences.</strong><span>{experienceError}</span><IonButton fill="outline" onClick={() => void loadExperiences(accessToken, category)}>Try again</IonButton></div> : experiences.length === 0 ? <div className="sd-state"><span className="sd-empty-mark">✦</span><strong>Nothing available just yet</strong><span>Try another category or check back shortly.</span></div> : <div className="sd-experience-grid">
          {experiences.map((experience, index) => <article className={`sd-experience-card sd-card-tone-${index % 4}`} key={experience.eventId}>
            <div className="sd-card-visual"><span className="sd-card-orbit" /><span className="sd-card-number">{String(index + 1).padStart(2, "0")}</span><span className="sd-card-category">{categoryLabel(experience.category)}</span></div>
            <div className="sd-card-copy"><h3>{experience.name}</h3><p className="sd-card-date">{formatDate(experience.startsAt)}</p><div className="sd-card-footer"><span className="sd-availability">{experience.remainingAvailability} {experience.remainingAvailability === 1 ? "place" : "places"} left</span><IonButton className="sd-text-button" fill="clear" onClick={() => void openExperience(experience)}>View &amp; reserve <span aria-hidden="true">↗</span></IonButton></div></div>
          </article>)}
        </div>}
      </section>}

      {section === "reservations" && <section className="sd-content sd-history">
        <div className="sd-page-intro"><p className="sd-eyebrow">YOUR UPCOMING MOMENTS</p><h1>My reservations</h1><p className="sd-muted">Everything you’ve planned, all in one place.</p></div>
        {historyLoading ? <div className="sd-state"><IonSpinner name="crescent" /><span>Gathering your reservations…</span></div> : historyError ? <div className="sd-state sd-state-error" role="alert"><strong>We couldn’t load your reservations.</strong><span>{historyError}</span><IonButton fill="outline" onClick={() => void loadReservations(accessToken)}>Try again</IonButton></div> : reservations.length === 0 ? <div className="sd-state"><span className="sd-empty-mark">✦</span><strong>Your plans start here</strong><span>Explore the resort and reserve your first experience.</span><IonButton className="sd-primary" onClick={() => changeSection("explore")}>Explore experiences</IonButton></div> : <div className="sd-reservation-list">
          {reservations.map((reservation) => <article className="sd-reservation-row" key={reservation.reservationId}>
            <div className="sd-reservation-date"><strong>{new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", month: "short", day: "numeric" }).format(new Date(reservation.startsAt))}</strong><span>{new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short" }).format(new Date(reservation.startsAt))}</span></div>
            <div className="sd-reservation-copy"><span className="sd-eyebrow">{categoryLabel(reservation.experienceCategory)}</span><h3>{reservation.experienceName}</h3><p>{formatDate(reservation.startsAt)} · {reservation.partySize} {reservation.partySize === 1 ? "guest" : "guests"}</p></div>
            <div className="sd-reservation-actions"><span className={`sd-status sd-status-${reservation.status}`}>{categoryLabel(reservation.status)}</span><IonButton fill="outline" size="small" onClick={() => void openReservation(reservation)}>Open reservation</IonButton></div>
          </article>)}
        </div>}
      </section>}

      {section === "campaigns" && <section className="sd-content sd-campaigns">
        <div className="sd-page-intro"><p className="sd-eyebrow">RESORT EXPERIENCES, RECOGNIZED</p><h1>Activity campaigns</h1><p className="sd-muted">Earn bonus loyalty points after verified participation in eligible resort activities. There are no guest reward claims to submit.</p></div>
        <div className="sd-campaign-heading"><div><p className="sd-eyebrow">CURRENT OPPORTUNITIES</p><h2>Campaigns for your stay</h2></div><IonButton fill="outline" onClick={() => void loadGuestCampaigns(accessToken)} disabled={campaignLoading}>{campaignLoading ? <IonSpinner name="crescent" /> : "Refresh"}</IonButton></div>
        {campaignLoading ? <div className="sd-state"><IonSpinner name="crescent" /><span>Checking campaigns and your reward history…</span></div> : campaignError ? <div className="sd-state sd-state-error" role="alert"><strong>Campaigns are unavailable right now.</strong><span>{campaignError}</span><IonButton fill="outline" onClick={() => void loadGuestCampaigns(accessToken)}>Try again</IonButton></div> : campaigns.length === 0 ? <div className="sd-state"><span className="sd-empty-mark">✦</span><strong>No active eligible campaigns</strong><span>There are no current campaigns available for your account. Check back later.</span></div> : <>
        {!campaigns.some((campaign) => campaign.eligible) && <div className="sd-state sd-state-compact"><strong>No active campaigns currently match your eligibility</strong><span>You can review active resort offers below and check their requirements and availability.</span></div>}
        <div className="sd-campaign-grid">{campaigns.map((campaign) => <article className="sd-campaign-card" key={campaign.campaignId}>
          <div className="sd-campaign-top"><span className="sd-campaign-mark" aria-hidden="true">✦</span><span className={campaign.eligible ? "sd-campaign-eligibility" : "sd-campaign-eligibility sd-campaign-ineligible"}>{campaign.eligible ? "Eligible" : campaign.claimsRemaining === 0 ? "Reward limit reached" : "Eligibility not met"}</span></div>
          <p className="sd-eyebrow">{categoryLabel(campaign.activityCategory)}</p><h3>{campaign.name}</h3><p className="sd-campaign-activity">{campaign.activityName}</p>
          {campaign.description && <p className="sd-muted">{campaign.description}</p>}
          <div className="sd-campaign-bonus"><strong>{Number(campaign.bonusPoints).toLocaleString()}</strong><span>bonus points after verified completion</span></div>
          <div className="sd-campaign-meta"><span>Ends {formatDate(campaign.endsAt)}</span><span>{campaign.claimsRemaining === null ? "Rewards available" : campaign.claimsRemaining === 0 ? "Reward limit reached" : `${campaign.claimsRemaining} rewards remaining`}</span></div>
          {campaign.eligibilityRules.minimumTier && <p className="sd-small-muted">Available to {categoryLabel(campaign.eligibilityRules.minimumTier)} tier and above.</p>}
        </article>)}</div></>}

        <div className="sd-campaign-history">
          <div className="sd-campaign-heading"><div><p className="sd-eyebrow">YOUR VERIFIED REWARDS</p><h2>Campaign reward history</h2></div><span className="sd-count">{campaignRewards.length} rewards</span></div>
          {!campaignLoading && !campaignError && campaignRewards.length === 0 ? <div className="sd-state sd-state-compact"><strong>No campaign rewards yet</strong><span>Bonus points appear here after an operator verifies a completed activity.</span></div> : campaignRewards.length > 0 ? <div className="sd-reward-list">{campaignRewards.map((reward) => <article className="sd-reward-row" key={reward.claimId}><span className="sd-reward-mark">✓</span><div><h3>{reward.campaignName}</h3><p>{reward.activityName} · verified {formatDate(reward.verifiedAt)}</p></div><strong>+{Number(reward.pointsAwarded).toLocaleString()} pts</strong></article>)}</div> : null}
          <p className="sd-small-muted sd-no-claim-note">Points are awarded only after verified activity completion. You cannot claim campaign rewards directly.</p>
        </div>
      </section>}

      {section === "account" && <section className="sd-content sd-account">
        <div className="sd-page-intro"><p className="sd-eyebrow">YOUR RESORTOS ACCOUNT</p><h1>Welcome back.</h1><p className="sd-muted">Your guest experience, thoughtfully connected.</p></div>
        <IonCard className="sd-account-card"><IonCardContent><span className="sd-account-avatar">{guestEmail.charAt(0).toUpperCase()}</span><div><p className="sd-eyebrow">SIGNED IN AS</p><h2>{guestEmail}</h2><p className="sd-muted">Your session is held in memory and clears when you sign out or close this page.</p></div></IonCardContent></IonCard>
        <IonButton fill="outline" color="medium" onClick={logout}>Sign out</IonButton>
      </section>}

      <IonModal isOpen={selectedExperience !== null} onDidDismiss={() => setSelectedExperience(null)}>
        <div className="sd-modal">
          <button className="sd-modal-close" onClick={() => setSelectedExperience(null)} aria-label="Close">×</button>
          {detailLoading ? <div className="sd-state"><IonSpinner name="crescent" /><span>Checking live availability…</span></div> : selectedExperience ? <>
            <p className="sd-eyebrow">{categoryLabel(selectedExperience.category)}</p><h2>{selectedExperience.name}</h2><p className="sd-modal-date">{formatDate(selectedExperience.startsAt)} — {new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" }).format(new Date(selectedExperience.endsAt))}</p>
            {selectedExperience.description && <p className="sd-muted">{selectedExperience.description}</p>}
            <div className="sd-live-availability"><span className="sd-status-dot" /><strong>{selectedExperience.remainingAvailability}</strong> places available</div>
            {detailError ? <p className="sd-error" role="alert">{detailError}</p> : selectedExperience.remainingAvailability < 1 ? <div className="sd-inline-note">This experience is now fully booked.</div> : <form onSubmit={handleBooking} className="sd-form sd-booking-form">
              <label className="sd-party-label" htmlFor="party-size">Number of guests</label>
              <IonInput id="party-size" className="sd-party-input" type="number" min="1" max={selectedExperience.remainingAvailability} step="1" inputmode="numeric" value={partySize} onIonInput={(event) => setPartySize(event.detail.value ?? "")} />
              <p className="sd-small-muted">Up to {selectedExperience.remainingAvailability} {selectedExperience.remainingAvailability === 1 ? "guest" : "guests"} can be included.</p>
              {bookingError && <p className="sd-error" role="alert">{bookingError}</p>}
              <IonButton className="sd-primary sd-wide" type="submit" disabled={bookingLoading}>{bookingLoading ? <IonSpinner name="crescent" /> : "Confirm reservation"}</IonButton>
            </form>}
          </> : null}
        </div>
      </IonModal>

      <IonModal isOpen={selectedReservation !== null} onDidDismiss={closePass}>
        <div className="sd-modal sd-pass-modal">
          <button className="sd-modal-close" onClick={closePass} aria-label="Close">×</button>
          {selectedReservation && <>
            <p className="sd-eyebrow">YOUR DIGITAL PASS</p><h2>{selectedReservation.experienceName}</h2>
            <p className="sd-modal-date">{formatDate(selectedReservation.startsAt)} · {selectedReservation.partySize} {selectedReservation.partySize === 1 ? "guest" : "guests"}</p>
            {passLoading ? <div className="sd-state"><IonSpinner name="crescent" /><span>Preparing your pass…</span></div> : passError ? <div className="sd-state sd-state-error" role="alert"><strong>Pass unavailable</strong><span>{passError}</span></div> : pass && <div className="sd-pass-content"><div className="sd-qr-frame"><QRCodeSVG value={pass.passToken} size={220} level="M" includeMargin /></div><p className="sd-pass-expiry">Valid until <strong>{formatDate(pass.expiresAt)}</strong></p><p className="sd-small-muted">Present this pass at the experience entrance. Your QR pass contains no personal details.</p><IonButton className="sd-copy-pass-button" fill="outline" onClick={() => void copyPassToken()}>Copy secure pass token</IonButton>{passCopyFeedback && <p className={`sd-pass-copy-feedback is-${passCopyFeedback.kind}`} role={passCopyFeedback.kind === "error" ? "alert" : "status"}>{passCopyFeedback.message}</p>}</div>}
            <IonButton fill="clear" className="sd-modal-done" onClick={closePass}>Done</IonButton>
          </>}
        </div>
      </IonModal>

      <footer className="sd-footer"><span>RESORTOS</span><span>Make every moment yours.</span></footer>
    </main>
  );
}

export default ShowsDiningApp;
