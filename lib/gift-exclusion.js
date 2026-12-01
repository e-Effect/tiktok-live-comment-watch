// Use the gift ID when supplied; a different gift with a similar name is not a match.
export function isExcludedPerformanceGift(gift) {
  if (gift?.source === "initial" || !gift?.userId) return false;
  const id = String(gift.giftId || "");
  return id ? id === "14007" : String(gift.giftName || "").normalize("NFKC").trim() === "だいすき";
}

export async function createGiftExclusionAlert(gift, lookup) {
  if (!isExcludedPerformanceGift(gift) || !await lookup(String(gift.userId))) return null;
  return {
    id: `gift-excluded:${gift.id}`,
    type: "gift_excluded_alert",
    userId: String(gift.userId), uniqueId: gift.uniqueId || "",
    nickname: gift.nickname || gift.uniqueId || "TikTokユーザー",
    avatarUrl: gift.avatarUrl || "",
    text: "パフォーマンス対象外です。",
    at: Date.now(), source: gift.source || "live",
    payload: { giftId: gift.giftId || "14007", triggerEventId: gift.id },
  };
}

export async function lookupGiftExclusion(store, userId, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (!store.ready) throw Object.assign(new Error("Database not ready"), {code:"NOT_READY"});
      const pool = (attempt === 1 ? store.pool : store.visitPool) || store.pool;
      const result = await pool.query("SELECT gift_excluded FROM listeners WHERE user_id = $1", [userId]);
      return result.rows[0]?.gift_excluded === true;
    } catch (error) {
      const transient = /^(08|53|57P0[123]|57014|NOT_READY|ECONNRESET|ECONNREFUSED|ETIMEDOUT)/.test(error.code || "")
        || /timeout exceeded when trying to connect|connection terminated/i.test(error.message || "");
      if (!transient || attempt >= 2) throw error;
      await wait(attempt === 0 ? 250 : 750);
    }
  }
}
