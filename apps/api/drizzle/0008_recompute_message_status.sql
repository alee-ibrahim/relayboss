-- Recompute every message's overall status from its live (not superseded) deliveries, with the same rules as
-- aggregateMessageStatus in packages/shared. Messages written by older versions could keep a stale status
-- (e.g. "sending" while their only delivery was already "sent").
WITH agg AS (
	SELECT
		m.id,
		count(d.id) FILTER (WHERE d.status NOT IN ('skipped', 'cancelled')) AS relevant,
		count(d.id) FILTER (WHERE d.status IN ('delivered', 'read')) AS ok,
		count(d.id) FILTER (WHERE d.status = 'failed') AS failed,
		count(d.id) FILTER (WHERE d.status = 'sent') AS sent
	FROM "messages" m
	LEFT JOIN "deliveries" d ON d.message_id = m.id AND d.superseded_by IS NULL
	GROUP BY m.id
), computed AS (
	SELECT
		id,
		CASE
			WHEN relevant = 0 THEN 'failed'
			WHEN relevant - ok - failed - sent > 0 THEN CASE WHEN sent > 0 OR ok > 0 THEN 'sending' ELSE 'queued' END
			WHEN ok = relevant THEN 'delivered'
			WHEN failed = 0 THEN 'sent'
			WHEN ok > 0 OR sent > 0 THEN 'partial'
			ELSE 'failed'
		END AS status
	FROM agg
)
UPDATE "messages" m
SET "status" = c.status, "updated_at" = now()
FROM computed c
WHERE c.id = m.id AND m.status IS DISTINCT FROM c.status;
