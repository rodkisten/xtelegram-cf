import type {
  RelayQueueOutcome,
} from "./repository";

function record(value: unknown): Record<string, unknown> {
  return value &&
    typeof value === "object" &&
    !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function contains(
  value: unknown,
  destination: string,
): boolean {
  return Array.isArray(value) &&
    value.some((item) => String(item) === destination);
}

export function resolverDiagnostics(payload: unknown) {
  const body = record(payload);
  if (body.stage !== "social-resolver" || !Array.isArray(body.attempts)) {
    return undefined;
  }
  return {
    resolverAttempts: body.attempts.slice(0, 12).map(record).map((attempt) => {
      const error = typeof attempt.error === "string" ? attempt.error : "";
      const http = /^HTTP ([1-5][0-9]{2}):/.exec(error);
      return {
        provider: typeof attempt.provider === "string" &&
          /^[a-zA-Z0-9_-]{1,40}$/.test(attempt.provider)
          ? attempt.provider : "unknown",
        ok: attempt.ok === true,
        durationMs: typeof attempt.durationMs === "number" &&
          Number.isFinite(attempt.durationMs)
          ? Math.max(0, Math.min(3600000, Math.round(attempt.durationMs))) : null,
        httpStatus: http ? Number(http[1]) : null,
        reason: http ? "http" : /timeout|timed out|abort/i.test(error)
          ? "timeout" : "unclassified",
      };
    }),
  };
}

export function classifyRelayDelivery(
  status: number,
  payload: unknown,
  destination: string,
  attempts: number,
  retryAfter?: string | null,
): RelayQueueOutcome {
  const body = record(payload);
  const channels = record(body.channels);

  const failures = Array.isArray(channels.notSent)
    ? channels.notSent.map(record).filter(
        (entry) =>
          String(entry.channelId) === destination,
      )
    : [];

  const alreadySent = failures.some(
    (entry) => entry.reason === "already_sent",
  );

  const hasFailure = failures.some(
    (entry) => entry.reason !== "already_sent",
  );

  const covered =
    contains(channels.covered, destination) ||
    contains(channels.inserted, destination) ||
    alreadySent;

  if (
    covered &&
    !hasFailure &&
    body.partial !== true &&
    (
      (status >= 200 && status < 300) ||
      status === 409
    )
  ) {
    return {
      status: "sent",
      result: {
        destination,
        alreadySent,
        confirmed: true,
        httpStatus: status,
      },
    };
  }

  const reasons = failures
    .map((entry) => entry.reason)
    .filter((reason): reason is string =>
      typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason)
    );
  const codes = [body.code, body.stage, ...reasons].filter(
    (code): code is string =>
      typeof code === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(code),
  );
  const suffix = [...new Set(codes)].slice(0, 4).join(", ");
  const error = `Relay delivery HTTP ${status}${suffix ? " · " + suffix : ""}`;

  const resolverUnavailable =
    status === 503 &&
    body.stage === "social-resolver" &&
    body.code === "resolver_temporarily_unavailable";

  if (
    (status === 429 || resolverUnavailable) &&
    !covered &&
    body.partial !== true
  ) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds)
      ? seconds
      : Math.max(0, (Date.parse(retryAfter ?? "") - Date.now()) / 1000 || 0);

    return {
      status: "retry",
      error,
      result: resolverDiagnostics(body),
      delaySeconds: Math.max(
        60,
        delay,
        Math.min(3600, 15 * 2 ** attempts),
      ),
    };
  }

  if (
    [400, 401, 403, 404, 422].includes(status) &&
    !covered &&
    body.partial !== true
  ) {
    return {
      status: "failed",
      error,
      result: resolverDiagnostics(body),
    };
  }

  return {
    status: "uncertain",
    error: `${error}; destination not fully confirmed`,
  };
}
