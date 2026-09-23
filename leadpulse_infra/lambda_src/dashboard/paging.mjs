/**
 * DynamoDB Query pagination (pure — no SDK import, unit-tested in
 * tests/dashboard_paging.test.mjs).
 *
 * A single Query returns at most 1 MB / `Limit` items and applies
 * FilterExpression AFTER the limit, so "first page only" silently under-counts
 * once a tenant has more than a page of rows. Every dashboard read that feeds a
 * number or a list goes through here.
 *
 * @param {(params: object) => Promise<{Items?: object[], LastEvaluatedKey?: object}>} send
 *        one Query round-trip (the caller wraps QueryCommand + client)
 * @param {object} params   Query input; ExclusiveStartKey is managed here
 * @param {{maxItems?: number, maxPages?: number}} opts
 *        maxItems — stop once at least this many items are collected (result is trimmed)
 *        maxPages — hard cap on round-trips (runaway guard for filtered scans)
 */
export async function queryPages(send, params, { maxItems = Infinity, maxPages = 50 } = {}) {
  const items = [];
  let ExclusiveStartKey;
  let pages = 0;
  do {
    const page = await send(ExclusiveStartKey ? { ...params, ExclusiveStartKey } : { ...params });
    for (const it of page.Items ?? []) items.push(it);
    ExclusiveStartKey = page.LastEvaluatedKey;
    pages += 1;
  } while (ExclusiveStartKey && items.length < maxItems && pages < maxPages);
  return items.length > maxItems ? items.slice(0, maxItems) : items;
}

/** GSI1 (lead-status-index) recency feed for a team: newest lead first. */
export function leadsFeedParams({ tableName, teamId, sub = null, pageSize = 100 }) {
  const params = {
    TableName:                 tableName,
    IndexName:                 "lead-status-index",
    KeyConditionExpression:    "gsi1pk = :pk",
    ExpressionAttributeValues: { ":pk": `TEAM#${teamId}#LEAD` },
    ScanIndexForward:          false,   // gsi1sk = created_at ISO → newest first
    Limit:                     pageSize,
  };
  if (sub) {
    params.FilterExpression                  = "assigned_agent = :sub";
    params.ExpressionAttributeValues[":sub"] = sub;
  }
  return params;
}
