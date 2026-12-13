import { useState, type FormEvent } from "react";

const API_BASE = (import.meta.env.VITE_BFF_BASE_URL || "").replace(/\/+$/, "");

type Message = { role: "user" | "assistant"; content: string };

const WELCOME: Message = {
  role: "assistant",
  content: "Hello, I’m your ResortOS concierge. I can help you discover experiences, understand eligible campaigns, and find your resort information.",
};

const SUGGESTIONS = [
  "What can I do today?",
  "Show me active campaigns",
  "How can I earn more points?",
];

export default function Concierge({ accessToken, onUnauthorized }: {
  accessToken: string;
  onUnauthorized: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([WELCOME]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(content: string, appendUser = true) {
    const text = content.trim();
    if (!text || busy) return;
    const nextMessages = appendUser ? [...messages, { role: "user" as const, content: text }] : messages;
    if (appendUser) setMessages(nextMessages);
    setDraft("");
    setError("");
    setBusy(true);
    try {
      const recent = nextMessages.filter((message, index) => index > 0 || message.role !== "assistant").slice(-8);
      const response = await fetch(`${API_BASE}/api/concierge/chat`, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ messages: recent }),
      });
      if (response.status === 401) {
        onUnauthorized();
        throw new Error("Your sign-in has expired. Please sign in again.");
      }
      const result = await response.json() as { reply?: unknown; error?: unknown; requestId?: unknown };
      if (!response.ok) {
        const message = typeof result.error === "string" ? result.error : "The concierge is unavailable. Please try again.";
        const reference = typeof result.requestId === "string" && /^[0-9a-f-]{36}$/i.test(result.requestId)
          ? ` Reference: ${result.requestId}` : "";
        throw new Error(`${message}${reference}`);
      }
      if (typeof result.reply !== "string" || !result.reply.trim()) throw new Error("The concierge could not provide an answer. Please try again.");
      setMessages((current) => [...current, { role: "assistant", content: result.reply as string }]);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "The concierge is unavailable. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(draft);
  }

  function retry() {
    const lastQuestion = [...messages].reverse().find((message) => message.role === "user");
    if (lastQuestion) void send(lastQuestion.content, false);
  }

  return (
    <section className="sd-content sd-concierge" aria-labelledby="concierge-title">
      <header className="sd-page-intro">
        <p className="sd-eyebrow">A THOUGHTFUL GUIDE TO YOUR STAY</p>
        <h1 id="concierge-title">AI Concierge</h1>
        <p className="sd-muted">Ask about available experiences, eligible campaigns, your reservations, or loyalty rewards.</p>
      </header>

      <div className="sd-concierge-note" role="note">
        <span aria-hidden="true">✦</span>
        <p>Recommendations use current resort availability and your account eligibility. The concierge can answer questions, but bookings and account changes stay in their usual secure screens.</p>
      </div>

      <div className="sd-chat-card">
        <ol className="sd-chat-messages" role="log" aria-live="polite" aria-relevant="additions text">
          {messages.map((message, index) => (
            <li className={`sd-chat-message sd-chat-${message.role}`} key={`${index}-${message.role}`}>
              <span className="sd-chat-speaker">{message.role === "assistant" ? "ResortOS Concierge" : "You"}</span>
              <p>{message.content}</p>
            </li>
          ))}
          {busy && <li className="sd-chat-message sd-chat-assistant" aria-label="Concierge is thinking">
            <span className="sd-chat-speaker">ResortOS Concierge</span>
            <p className="sd-chat-loading"><span /><span /><span /> <span className="sd-chat-loading-label">Checking resort information…</span></p>
          </li>}
        </ol>

        {error && <div className="sd-chat-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={retry} disabled={busy || !messages.some((message) => message.role === "user")}>Try again</button>
        </div>}

        {messages.length === 1 && <div className="sd-chat-suggestions" aria-label="Suggested questions">
          {SUGGESTIONS.map((suggestion) => <button key={suggestion} type="button" onClick={() => void send(suggestion)} disabled={busy}>{suggestion}</button>)}
        </div>}

        <form className="sd-chat-form" onSubmit={submit}>
          <label htmlFor="concierge-message">Your question</label>
          <textarea id="concierge-message" value={draft} maxLength={1500} rows={2}
            placeholder="What would you like to know about your stay?" onChange={(event) => setDraft(event.target.value)} disabled={busy} />
          <div className="sd-chat-form-footer">
            <span>Resort information only. No account actions are performed here.</span>
            <button type="submit" disabled={busy || !draft.trim()}>{busy ? "Please wait…" : "Send message"}</button>
          </div>
        </form>
      </div>
      <p className="sd-concierge-footnote">The concierge may not have every detail. Please confirm time-sensitive arrangements with resort staff.</p>
    </section>
  );
}
