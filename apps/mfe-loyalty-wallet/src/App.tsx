import { useEffect, useState, type FormEvent } from "react";
import { IonAlert, IonButton, IonInput, IonItem, IonLabel, IonSpinner } from "@ionic/react";
import "../../shared/resort-theme.css";
import "./loyalty-wallet.css";

const API_BASE = (import.meta.env.VITE_BFF_BASE_URL || "").replace(/\/+$/, "");

type LoginResponse = { accessToken: string; tokenType: string; expiresIn: number };
type Account = { tier: string; pointsBalance: number | string };
type Reward = { rewardId: string; name: string; pointsCost: number | string };
type Transaction = {
  transactionId: string;
  transactionType: "earn" | "redeem" | "refund" | "adjustment";
  pointsDelta: number | string;
  createdAt: string;
};
type WalletData = { account: Account; rewards: Reward[]; transactions: Transaction[] };

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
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
    throw new Error("The resort service could not be reached. Check your connection and try again.");
  }
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new ApiError(response.status, body.error || "The resort service could not complete that request.");
  return body as T;
}

function formatPoints(value: number | string) {
  try { return BigInt(value).toLocaleString("en-IN"); } catch { return "0"; }
}

function formatDate(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
    hour: "numeric", minute: "2-digit",
  }).format(date);
}

function makeIdempotencyKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function humanize(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

type WalletProps = { embedded?: boolean; onDashboardSummaryChange?: (account: Account | null) => void };
export default function LoyaltyWalletApp({ embedded = false, onDashboardSummaryChange }: WalletProps) {
  // This MFE owns a guest-only in-memory session; tokens are never persisted.
  const [token, setToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [wallet, setWallet] = useState<WalletData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedReward, setSelectedReward] = useState<Reward | null>(null);
  const [redeeming, setRedeeming] = useState(false);

  useEffect(() => { onDashboardSummaryChange?.(wallet?.account ?? null); }, [wallet]);

  async function loadWallet(accessToken: string) {
    setLoading(true);
    setError("");
    try {
      const [account, rewards, transactions] = await Promise.all([
        request<Account>("/api/loyalty/account", accessToken),
        request<{ rewards: Reward[] }>("/api/rewards", accessToken),
        request<{ transactions: Transaction[] }>("/api/loyalty/transactions?limit=50", accessToken),
      ]);
      setWallet({ account, rewards: rewards.rewards, transactions: transactions.transactions });
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        signOut("Your sign-in has expired. Please sign in again.");
      } else setError(reason instanceof Error ? reason.message : "Your wallet could not be loaded.");
    } finally { setLoading(false); }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError("");
    try {
      const result = await request<LoginResponse>("/api/auth/guest/login", undefined, {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (result.tokenType !== "Bearer" || !result.accessToken) throw new Error("Sign-in could not be completed.");
      setPassword("");
      setToken(result.accessToken);
      await loadWallet(result.accessToken);
    } catch (reason) {
      setPassword("");
      setLoginError(reason instanceof ApiError && reason.status === 401 ? "Email or password was not recognized." : reason instanceof Error ? reason.message : "Sign-in could not be completed.");
    } finally { setLoginBusy(false); }
  }

  function signOut(message = "") {
    setToken(null);
    setPassword("");
    setWallet(null);
    setSelectedReward(null);
    setNotice("");
    setError("");
    setLoginError(message);
  }

  async function redeem() {
    if (!token || !selectedReward || redeeming) return;
    setRedeeming(true);
    setError("");
    setNotice("");
    try {
      const key = makeIdempotencyKey();
      await request("/api/loyalty/redemptions", token, {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify({ rewardId: selectedReward.rewardId }),
      });
      setNotice(`${selectedReward.name} was redeemed. Your updated balance is shown below.`);
      setSelectedReward(null);
      await loadWallet(token);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status === 409
        ? "There are not enough points for this reward, or it has already been redeemed. Refresh your wallet and try again."
        : reason instanceof Error ? reason.message : "The reward could not be redeemed.");
    } finally { setRedeeming(false); }
  }

  if (!token) {
    return <main className={`lw-app lw-login-view${embedded ? " lw-embedded" : ""}`}>
      <header className="lw-brand"><span className="lw-brand-mark">R</span><span>ResortOS <small>LOYALTY</small></span></header>
      <section className="lw-login-card">
        <p className="lw-eyebrow">YOUR RESORT REWARDS</p>
        <h1>A little more<br />for every stay.</h1>
        <p className="lw-copy">Sign in to see your current points, recent activity and available resort rewards.</p>
        <form className="lw-form" onSubmit={login}>
          <IonItem className="lw-input" lines="none"><IonLabel position="stacked">Email address</IonLabel><IonInput type="email" autocomplete="username" required value={email} onIonInput={(event) => setEmail(event.detail.value ?? "")} /></IonItem>
          <IonItem className="lw-input" lines="none"><IonLabel position="stacked">Password</IonLabel><IonInput type="password" autocomplete="current-password" required value={password} onIonInput={(event) => setPassword(event.detail.value ?? "")} /></IonItem>
          {loginError && <p className="lw-error" role="alert">{loginError}</p>}
          <IonButton type="submit" expand="block" disabled={loginBusy}>{loginBusy ? <IonSpinner name="crescent" /> : "Sign in to your wallet"}</IonButton>
        </form>
        <p className="lw-helper">Your sign-in is kept in memory and clears when you sign out or close this page.</p>
      </section>
      <aside className="lw-login-note"><span>GOOD THINGS, WELL EARNED</span><p>Your points and rewards are always confirmed by the resort.</p></aside>
    </main>;
  }

  return <main className={`lw-app${embedded ? " lw-embedded" : ""}`}>
    <header className="lw-topline"><div className="lw-brand"><span className="lw-brand-mark">R</span><span>ResortOS <small>LOYALTY WALLET</small></span></div><div className="lw-account-actions"><span>{email}</span><IonButton fill="clear" onClick={() => signOut()}>Sign out</IonButton></div></header>
    <section className="lw-intro"><p className="lw-eyebrow">YOUR LOYALTY ACCOUNT</p><h1>Your points, thoughtfully gathered.</h1><p className="lw-copy">Review your confirmed balance, recent transactions and available rewards.</p></section>
    {notice && <div className="lw-notice" role="status"><strong>Redemption complete</strong><span>{notice}</span><button aria-label="Dismiss message" onClick={() => setNotice("")}>×</button></div>}
    {error && <div className="lw-error-box" role="alert"><div><strong>Wallet update unsuccessful</strong><span>{error}</span></div><IonButton fill="outline" onClick={() => token && void loadWallet(token)} disabled={loading}>{loading ? <IonSpinner name="crescent" /> : "Try again"}</IonButton></div>}
    {loading && !wallet ? <div className="lw-state" role="status"><IonSpinner name="crescent" /><span>Loading your wallet…</span></div> : wallet && <>
      <section className="lw-summary" aria-label="Loyalty summary">
        <article className="lw-balance-card"><p className="lw-eyebrow">AVAILABLE POINTS</p><strong>{formatPoints(wallet.account.pointsBalance)}</strong><span>Points ready to use</span></article>
        <article className="lw-tier-card"><p className="lw-eyebrow">YOUR MEMBERSHIP TIER</p><strong>{humanize(wallet.account.tier)}</strong><span>Your tier is maintained by your resort account.</span></article>
      </section>

      <section className="lw-section" aria-labelledby="lw-rewards-title">
        <div className="lw-section-heading"><div><p className="lw-eyebrow">A THANK YOU FOR STAYING WITH US</p><h2 id="lw-rewards-title">Available rewards</h2></div><IonButton fill="outline" onClick={() => void loadWallet(token)} disabled={loading}>{loading ? <IonSpinner name="crescent" /> : "Refresh"}</IonButton></div>
        {wallet.rewards.length === 0 ? <div className="lw-state"><strong>No rewards are available at the moment</strong><span>Please check again later.</span></div> : <div className="lw-reward-grid">{wallet.rewards.map((reward) => {
          const canRedeem = BigInt(wallet.account.pointsBalance) >= BigInt(reward.pointsCost);
          return <article className="lw-reward-card" key={reward.rewardId}><span className="lw-reward-label">RESORT REWARD</span><h3>{reward.name}</h3><div className="lw-cost"><strong>{formatPoints(reward.pointsCost)}</strong><span>points</span></div><IonButton expand="block" onClick={() => setSelectedReward(reward)} disabled={!canRedeem || redeeming}>{canRedeem ? "Review redemption" : "Not enough points yet"}</IonButton></article>;
        })}</div>}
      </section>

      <section className="lw-section lw-history" aria-labelledby="lw-history-title">
        <div className="lw-section-heading"><div><p className="lw-eyebrow">ACCOUNT ACTIVITY</p><h2 id="lw-history-title">Recent transactions</h2></div><span className="lw-count">{wallet.transactions.length} records</span></div>
        {wallet.transactions.length === 0 ? <div className="lw-state"><strong>No transactions yet</strong><span>Earned and redeemed points will appear here.</span></div> : <div className="lw-transaction-list">{wallet.transactions.map((transaction) => {
          const delta = BigInt(transaction.pointsDelta);
          return <article className="lw-transaction-row" key={transaction.transactionId}><span className={`lw-transaction-mark ${delta < 0n ? "is-debit" : ""}`} aria-hidden="true">{delta < 0n ? "−" : "+"}</span><div className="lw-transaction-copy"><strong>{humanize(transaction.transactionType)}</strong><span>{formatDate(transaction.createdAt)}</span></div><strong className={delta < 0n ? "lw-points-debit" : "lw-points-credit"}>{delta > 0n ? "+" : ""}{formatPoints(transaction.pointsDelta)} pts</strong></article>;
        })}</div>}
      </section>
    </>}
    <footer className="lw-footer"><span>RESORTOS · LOYALTY</span><span>Rewards are confirmed by the resort.</span></footer>
    <IonAlert isOpen={selectedReward !== null} header="Confirm reward redemption" message={selectedReward ? `Redeem ${selectedReward.name} for ${formatPoints(selectedReward.pointsCost)} points? The resort will confirm this transaction.` : ""} buttons={[{ text: "Keep my points", role: "cancel", handler: () => setSelectedReward(null) }, { text: redeeming ? "Processing…" : "Confirm redemption", handler: () => { void redeem(); } }]} onDidDismiss={() => { if (!redeeming) setSelectedReward(null); }} />
  </main>;
}
