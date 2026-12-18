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

  const error = `Relay delivery HTTP ${status}`;

  if (status === 429 && !covered && body.partial !== true) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds)
      ? seconds
      : Math.max(0, (Date.parse(retryAfter ?? "") - Date.now()) / 1000 || 0);

    return {
      status: "retry",
      error,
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
    };
  }

  return {
    status: "uncertain",
    error: `${error}; destination not fully confirmed`,
  };
}
