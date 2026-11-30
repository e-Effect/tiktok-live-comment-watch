import test from "node:test";
import assert from "node:assert/strict";
import { dailyRank } from "../lib/daily-rank.js";

test("Japan noon, restart, busy manual job, and following day", async () => {
  let now = Date.parse("2026-12-01T02:59:59Z"), runs = 0, saved;
  const client = {release(){}, async query(sql) {
    if (sql.includes("try_advisory")) return {rows:[{ok:true}]};
    return {rows:saved ? [{updated_at:new Date(saved)}] : []};
  }};
  const store = {ready:true, pool:{connect:async()=>client}, contributionRankPromises:new Map(),
    async refreshListenerContributionRankings(){ runs++; saved=now; }};
  const make = () => dailyRank(store,"mentalist_k",()=>now);
  let tick=make();
  await tick(); assert.equal(runs,0);
  now+=1000; store.contributionRankPromises.set("other",true);
  await tick(); assert.equal(runs,0);
  store.contributionRankPromises.clear();
  await Promise.all([tick(),tick()]); assert.equal(runs,1);
  tick=make(); await tick(); assert.equal(runs,1);
  now+=86400000; await tick(); assert.equal(runs,2);
});
