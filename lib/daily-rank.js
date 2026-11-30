// In Japan noon is 03:00 UTC, and there is no daylight saving time.
export function noonToday(now) {
  const start = Math.floor((now + 9 * 3600000) / 86400000) * 86400000;
  return start + 3 * 3600000;
}

export function dailyRank(store, username, clock = Date.now) {
  let completed = 0, busy = false, retryAt = 0;
  return async () => {
    const now = clock(), noon = noonToday(now);
    if (!store.ready || busy || now < noon || completed === noon || now < retryAt) return;
    if (store.contributionRankPromises.size && !store.contributionRankPromises.has(username)) return;
    busy = true;
    let client, locked = false, broken = false;
    try {
      client = await store.pool.connect();
      locked = (await client.query("SELECT pg_try_advisory_lock(74322019) AS ok")).rows[0].ok;
      if (!locked) return;
      const saved = await client.query("SELECT updated_at FROM shared_app_states WHERE state_key=$1",
        ["contribution-ranks:v2-90d:" + username]);
      if (!(new Date(saved.rows[0]?.updated_at).getTime() >= noon)) {
        await store.refreshListenerContributionRankings(username);
      }
      completed = noon;
    } catch (err) {
      retryAt = clock() + 15 * 60000;
      console.error("[daily-rank]", err.code || "REFRESH_FAILED");
    } finally {
      if (locked) {
        try { await client.query("SELECT pg_advisory_unlock(74322019)"); } catch { broken = true; }
      }
      client?.release(broken);
      busy = false;
    }
  };
}
