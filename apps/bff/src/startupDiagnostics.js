const SENSITIVE_ENV_NAME =
  /(PASSWORD|PASSWD|SECRET|TOKEN|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTHORIZATION|CONNECTION[_-]?STRING|(?:^|_)(URL|URI)$)/i;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeStartupMessage(message, env = process.env) {
  let sanitized = String(message || "No error message provided.");

  const sensitiveValues = Object.entries(env)
    .filter(([name, value]) => SENSITIVE_ENV_NAME.test(name) && typeof value === "string" && value.length > 0)
    .map(([, value]) => value)
    .sort((left, right) => right.length - left.length);

  for (const value of sensitiveValues) {
    sanitized = sanitized.replace(new RegExp(escapeRegExp(value), "g"), "[REDACTED]");
  }

  return sanitized
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[REDACTED URL]")
    .replace(
      /\b(password|passwd|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|credential|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1$2[REDACTED]"
    )
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED JWT]")
    .slice(0, 500);
}

function wrapStartupError(stage, error) {
  return new Error(`BFF startup failed during ${stage}.`, { cause: error });
}

function getErrorCode(error) {
  for (let current = error; current; current = current.cause) {
    if (typeof current.code === "string" && current.code.length > 0) {
      return current.code;
    }
  }
  return "UNKNOWN";
}

function getErrorMessages(error) {
  const messages = [];
  const seen = new Set();

  for (let current = error; current && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (typeof current.message === "string" && current.message.length > 0) {
      messages.push(current.message);
    }
  }

  return messages.length > 0 ? messages.join("; caused by: ") : "No error message provided.";
}

function logStartupFailure(stage, error, logger = console, env = process.env) {
  const code = sanitizeStartupMessage(getErrorCode(error), env);
  const message = sanitizeStartupMessage(getErrorMessages(error), env);
  logger.error(`ResortOS BFF startup failure (stage: ${stage}, code: ${code}): ${message}`);
}

module.exports = {
  logStartupFailure,
  sanitizeStartupMessage,
  wrapStartupError,
};
