import type { Env } from "../types";
import { json } from "../http/response";

const statuses = new Set([
  "queued", "processing", "retry", "uncertain", "sent", "failed", "cancelled",
]);

export async function handleRelayAdmin(request: Request, env: Env): Promise<Response> {
  const db = env.RELAY_DB;
  if (!db) return json({ ok: false, error: "Database unavailable" }, 503);
  const url = new URL(request.url);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 50)));
  const offset = Math.min(100000, Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0)));
  const destination = url.searchParams.get("destination");
  const status = url.searchParams.get("status");
  if (status && !statuses.has(status)) return json({ ok: false, error: "Invalid status" }, 400);
  if (destination && destination.length > 128) return json({ ok: false, error: "Invalid destination" }, 400);
  try {
    if (url.pathname === "/relay/admin/overview") {
      const [jobs, deliveries, claims] = await db.batch([
        db.prepare("SELECT status, COUNT(*) AS count FROM relay_delivery_jobs GROUP BY status"),
        db.prepare("SELECT COUNT(*) AS deliveries, COUNT(DISTINCT media_key) AS media, COUNT(DISTINCT channel_id) AS channels, COALESCE(SUM(send_count), 0) AS sends FROM media_deliveries"),
        db.prepare("SELECT COUNT(*) AS active FROM delivery_claims WHERE expires_at > ?").bind(new Date().toISOString()),
      ]);
      if (!jobs || !deliveries || !claims) throw new Error("Incomplete batch");
      return json({ ok: true, jobs: jobs.results, deliveries: deliveries.results[0], claims: claims.results[0] });
    }
    if (url.pathname === "/relay/admin/channel-stats") {
      const [jobs, deliveries] = await db.batch([
        db.prepare("SELECT destination, status, COUNT(*) AS count FROM relay_delivery_jobs GROUP BY destination, status"),
        db.prepare("SELECT channel_id AS destination, COUNT(*) AS media, SUM(send_count) AS sends, MAX(last_sent_at) AS lastSentAt FROM media_deliveries GROUP BY channel_id"),
      ]);
      if (!jobs || !deliveries) throw new Error("Incomplete batch");
      return json({ ok: true, jobs: jobs.results, deliveries: deliveries.results });
    }
    if (url.pathname === "/relay/admin/queue") {
      const rows = await db.prepare(
        "SELECT id, source_url AS url, destination, action, status, attempts, next_at AS nextAt, created_at AS createdAt, updated_at AS updatedAt, sent_at AS sentAt, CASE WHEN last_error IS NULL THEN 0 ELSE 1 END AS hasError FROM relay_delivery_jobs WHERE (?1 IS NULL OR status = ?1) AND (?2 IS NULL OR destination = ?2) ORDER BY created_at DESC, id DESC LIMIT ?3 OFFSET ?4",
      ).bind(status, destination, limit + 1, offset).all();
      return json({ ok: true, items: rows.results.slice(0, limit), nextOffset: rows.results.length > limit ? offset + limit : null });
    }
    if (url.pathname === "/relay/admin/deliveries") {
      const rows = await db.prepare(
        "SELECT d.media_key, d.channel_id, d.telegram_chat_title, d.last_message_ids_json, d.send_count, d.first_sent_at, d.last_sent_at, m.provider, m.media_type, m.canonical_url FROM media_deliveries d JOIN media m ON m.media_key = d.media_key WHERE (?1 IS NULL OR d.channel_id = ?1) ORDER BY d.last_sent_at DESC, d.media_key, d.channel_id LIMIT ?2 OFFSET ?3",
      ).bind(destination, limit + 1, offset).all();
      return json({ ok: true, items: rows.results.slice(0, limit), nextOffset: rows.results.length > limit ? offset + limit : null });
    }
    return json({ ok: false, error: "Not found" }, 404);
  } catch {
    return json({ ok: false, error: "Administrative query unavailable" }, 503);
  }
}
