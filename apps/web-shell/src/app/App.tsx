import React, { Component, lazy, Suspense, useState, type ErrorInfo, type ReactNode } from "react";
import { IonApp, IonButton, IonContent, IonHeader, IonPage, IonRouterOutlet, IonTitle, IonToolbar } from "@ionic/react";
import { IonReactRouter } from "@ionic/react-router";
import { Navigate, Route, useLocation, useNavigate } from "react-router-dom";
import "./shell.css";

const LoyaltyWallet = lazy(() => import("loyaltyWallet/App"));
const ShowsDining = lazy(() => import("showsDining/App"));
const PlayLimits = lazy(() => import("playLimits/App"));
type Summary = { points: string | number | null; tier: string | null; reservations: number | null; campaigns: number | null; experiences: number | null; limitsConfigured: boolean | null; sessionActive: boolean | null };
const emptySummary: Summary = { points: null, tier: null, reservations: null, campaigns: null, experiences: null, limitsConfigured: null, sessionActive: null };
class RemoteErrorBoundary extends Component<{ section: string; children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(error: Error, _info: ErrorInfo) { console.error(`The ${this.props.section} remote could not be loaded.`, error); }
  render() { return this.state.hasError ? <div className="shell-error" role="alert"><strong>{this.props.section} could not be opened.</strong><p>Check that the section is available, then try loading it again.</p><IonButton onClick={() => window.location.reload()}>Reload ResortOS</IonButton></div> : this.props.children; }
}
const links = [
  { path: "/", label: "Home" }, { path: "/explore", label: "Explore" }, { path: "/reservations", label: "My Reservations" },
  { path: "/campaigns", label: "Campaigns" }, { path: "/wallet", label: "Loyalty Wallet" }, { path: "/play-limits", label: "Play Limits" },
  { path: "/concierge", label: "AI Concierge" }, { path: "/account", label: "Account" },
];
function Home({ summary }: { summary: Summary }) {
  return <section className="shell-home"><div className="shell-hero"><p className="shell-eyebrow">A MORE THOUGHTFUL STAY</p><h1>Your resort, <em>all together.</em></h1><p>Explore experiences, keep your plans close and make choices at your own pace.</p><IonButton routerLink="/concierge">Ask the AI Concierge</IonButton></div>
    <h2>Your stay at a glance</h2><div className="shell-cards">
      <article><span>Loyalty balance</span><strong>{summary.points === null ? "Sign in to view" : `${Number(summary.points).toLocaleString("en-IN")} points`}</strong><small>{summary.tier ? `${summary.tier} tier` : "Confirmed by your Loyalty Wallet"}</small><IonButton fill="clear" routerLink="/wallet">Open wallet</IonButton></article>
      <article><span>Upcoming reservations</span><strong>{summary.reservations === null ? "Sign in to view" : summary.reservations}</strong><small>Confirmed reservations on your account</small><IonButton fill="clear" routerLink="/reservations">View reservations</IonButton></article>
      <article><span>Active campaigns</span><strong>{summary.campaigns === null ? "Sign in to view" : summary.campaigns}</strong><small>Campaigns currently available to your account</small><IonButton fill="clear" routerLink="/campaigns">Explore campaigns</IonButton></article>
      <article><span>Experiences available</span><strong>{summary.experiences === null ? "Sign in to view" : summary.experiences}</strong><small>Currently listed by Shows &amp; Dining</small><IonButton fill="clear" routerLink="/explore">Explore resort</IonButton></article>
      <article><span>Play Limits</span><strong>{summary.limitsConfigured === null ? "Sign in to view" : summary.limitsConfigured ? "Limits configured" : "Setup needed"}</strong><small>{summary.sessionActive ? "A session is active" : "Your personal boundaries"}</small><IonButton fill="clear" routerLink="/play-limits">Review Play Limits</IonButton></article>
    </div><p className="shell-home-note">Dashboard details appear after signing in to each secure service. ResortOS keeps each service’s authentication in memory.</p>
  </section>;
}
function UnifiedShell() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [summary, setSummary] = useState<Summary>(emptySummary);
  const active = pathname === "/shows-dining" ? "/explore" : pathname;
  const showsSection = ({ "/reservations": "reservations", "/campaigns": "campaigns", "/concierge": "concierge", "/account": "account" } as Record<string, string>)[active] || "explore";
  const patch = (updates: Partial<Summary>) => setSummary((current) => ({ ...current, ...updates }));
  return <IonPage className="shell-page"><IonHeader className="shell-header"><IonToolbar className="shell-toolbar"><IonTitle><span className="shell-brand-mark">R</span><span className="shell-brand-name">ResortOS</span></IonTitle></IonToolbar>
    <IonToolbar className="shell-nav-toolbar"><nav className="shell-nav" aria-label="Guest navigation">{links.map((link) => <IonButton key={link.path} routerLink={link.path} fill={active === link.path ? "solid" : "clear"} className={active === link.path ? "shell-nav-active" : ""} aria-current={active === link.path ? "page" : undefined}>{link.label}</IonButton>)}</nav></IonToolbar></IonHeader>
    <IonContent className="shell-content"><div className="shell-workspace">
      {active === "/" && <Home summary={summary} />}
      <div className="shell-remote" hidden={active !== "/wallet"}><RemoteErrorBoundary section="Loyalty Wallet"><Suspense fallback={<p role="status">Loading Loyalty Wallet…</p>}><LoyaltyWallet embedded onDashboardSummaryChange={(value) => patch({ points: value?.pointsBalance ?? null, tier: value?.tier ?? null })} /></Suspense></RemoteErrorBoundary></div>
      <div className="shell-remote" hidden={!(["/explore", "/reservations", "/campaigns", "/concierge", "/account"].includes(active))}><RemoteErrorBoundary section="Shows & Dining"><Suspense fallback={<p role="status">Loading resort experiences…</p>}><ShowsDining embedded initialSection={showsSection as "explore" | "reservations" | "campaigns" | "concierge" | "account"} onSectionChange={(section) => navigate(section === "explore" ? "/explore" : `/${section}`)} onDashboardSummaryChange={(value) => patch(value)} /></Suspense></RemoteErrorBoundary></div>
      <div className="shell-remote" hidden={active !== "/play-limits"}><RemoteErrorBoundary section="Play Limits"><Suspense fallback={<p role="status">Loading Play Limits…</p>}><PlayLimits embedded onDashboardSummaryChange={(value) => patch({ limitsConfigured: value?.configured ?? null, sessionActive: value?.activeSessionStartedAt !== null && value?.activeSessionStartedAt !== undefined })} /></Suspense></RemoteErrorBoundary></div>
    </div></IonContent></IonPage>;
}
export default function App() { return <IonApp><IonReactRouter><IonRouterOutlet><Route path="/*" element={<UnifiedShell />} /><Route path="*" element={<Navigate to="/" replace />} /></IonRouterOutlet></IonReactRouter></IonApp>; }
