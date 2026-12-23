import assert from "node:assert/strict";
import test from "node:test";
import { EventStore, rangeStart } from "../lib/event-store.js";

test("health identifies literal NFKC ledger search without querying the database", () => {
  const store = new EventStore();
  store.pool = {query() {assert.fail('diagnostics must not query the database');}};
  assert.equal(store.status().listenerSearchPolicy, 'literal-nfkc-stable-membership-v2');
});

test("gift and comment experience combine before pagination", async () => {
  for (const gift of ['all','yes','no']) for (const comment of ['all','yes','no']) {
    const store=new EventStore();store.ready=true;let sql;
    store.pool={async query(q){sql=q;return {rows:[]};}};
    await store.listeners({username:'host',giftExperience:gift,commentExperience:comment});
    if(gift!=='all')assert.ok(sql.includes(`COALESCE(c.gifts, 0) ${gift==='yes'?'>':'='} 0`));
    if(comment!=='all')assert.ok(sql.includes(`COALESCE(c.comments, 0) ${comment==='yes'?'>':'='} 0`));
  }
});

test("ranking experience filters include cheap gifts and apply before paging", async () => {
  const store=new EventStore();store.ready=true;
  store.listenerContributionRankings=async()=>({lifetimeOrder:['cheap','silent','talk'],recentOrder:['cheap','silent','talk'],byUserId:new Map(),generatedAt:1});
  store.pool={async query(){return {rows:[{user_id:'cheap',gifts:1,comments:0},{user_id:'silent',gifts:0,comments:0},{user_id:'talk',gifts:0,comments:5}]};}};
  store.listenerRowsByIds=async ids=>ids.map(userId=>({userId}));
  const gifts=await store.listenerContributionPage({giftExperience:'yes',commentExperience:'no'});
  assert.deepEqual(gifts.items.map(x=>x.userId),['cheap']);
  const comments=await store.listenerContributionPage({giftExperience:'no',commentExperience:'yes'});
  assert.deepEqual(comments.items.map(x=>x.userId),['talk']);
});

test("combined lurker and unblocked visit sort pages before loading profiles", async () => {
  const store=new EventStore();store.ready=true;
  let sql;
  store.pool={async query(q){sql=q;return {rows:[]};}};
  await store.listeners({username:'host',classification:'lurker',blocked:'unblocked',sort:'visits'});
  const matched=sql.slice(sql.indexOf('WITH matched_listeners'),sql.indexOf('), totals AS'));
  assert.doesNotMatch(matched,/avatar_url|avatar_data|l\.tags/);
  assert.match(sql,/page AS MATERIALIZED/);
  assert.match(sql,/FROM page p JOIN listeners l/);
  assert.match(sql,/ORDER BY p\.visits DESC/);
});

test("summary materializes only small profile fields before aggregate join", async () => {
  const store = new EventStore();store.ready=true;
  let sql,values;
  store.pool={async query(q,v){sql=q;values=v;return {rows:[{listeners:'12',comments:'50',avatars:'9'}]};}};
  const result=await store.listenerSummary({username:'test-host'});
  assert.match(sql,/profiles AS MATERIALIZED/);
  assert.match(sql,/totals AS MATERIALIZED/);
  assert.match(sql,/\(avatar_data IS NOT NULL\) AS has_avatar/);
  assert.match(sql,/JOIN profiles l/);
  assert.equal(values[0],'test-host');
  assert.equal(result.comments,50);
  assert.equal(result.avatars,9);
});

test("event writes enforce listener then alias then stats dependencies", async () => {
  const store = new EventStore();
  store.ready = true;
  let captured;
  store.pool = { async query(sql) { captured = sql; return {rows:[]}; } };
  assert.equal(await store.recordEvent({id:"session",username:"host"},
    {id:"event",type:"comment",userId:"listener",at:Date.now()}),true);
  const alias = captured.slice(captured.indexOf("upsert_alias AS"), captured.indexOf("INSERT INTO listener_stream_stats"));
  const stats = captured.slice(captured.indexOf("INSERT INTO listener_stream_stats"));
  assert.match(alias,/EXISTS \(SELECT 1 FROM upsert_listener\)/);
  assert.match(stats,/EXISTS \(SELECT 1 FROM upsert_alias\)/);
});

test("recovery probes inbox without awaiting enrichment or running schema SQL", async () => {
  const store = new EventStore({connectionString:"test"});
  store.schemaReady = true;
  store.pool = {query(){throw new Error("must not run general SQL");}};
  store.visitEnrichmentTail = new Promise(()=>{});
  store.close = async () => {throw new Error("must not drain pools");};
  const queries=[];
  store.inboxPool={async query(sql){queries.push(sql);return {rows:[]};}};
  assert.equal(await store.ensureReady(),true);
  assert.deepEqual(queries,["SELECT 1"]);
  assert.equal(store.ready,true);
});

test("failed recovery preserves pools and can recover on next probe", async () => {
  const store = new EventStore({connectionString:"test"});
  store.schemaReady = true;
  const general = store.pool = {};
  let attempts=0;
  store.inboxPool={async query(){if(++attempts===1) throw new Error("ECONNREFUSED");return {rows:[]};}};
  assert.equal(await store.ensureReady(),false);
  assert.equal(store.pool,general);
  assert.equal(store.ready,false);
  assert.equal(await store.ensureReady(),true);
  assert.equal(store.lastError,"");
});

test("visit judgments continue while enrichment is slow and enrichment stays serial", async () => {
  const store = new EventStore();
  store.ready = true;
  let releaseFirst;
  let enrichmentStarts = 0;
  const delivered = [];
  store.pool = { async query(sql) {
    if (sql.includes("COUNT(DISTINCT")) return {rows:[{visitCount:3}]};
    if (sql.includes("WITH upsert_listener AS")) {
      enrichmentStarts += 1;
      if (enrichmentStarts === 1) await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {rows:[]};
  }};
  store.heartMeHistory = async () => ({known:true,pastCount:2,lastAt:123});
  const session = {id:"session",username:"streamer"};
  const options = {deferEnrichment:true,onEnriched:summary=>delivered.push(summary)};
  const first = await store.recordVisit(session,{userId:"a"},options);
  const second = await store.recordVisit(session,{userId:"b"},options);
  assert.equal(first.visitHistoryKnown,true);
  assert.equal(second.visitCount,3);
  assert.equal(delivered.length,0);
  assert.equal(enrichmentStarts,1);
  assert.equal(store.visitEnrichmentPending,2);
  releaseFirst();
  await store.visitEnrichmentTail;
  assert.equal(delivered.length,2);
  assert.equal(delivered[0].pastHeartMeGiftCount,2);
  assert.equal(store.visitEnrichmentPending,0);
});

test("live event persistence retries a transient PostgreSQL deadlock", async () => {
  const store = new EventStore();
  store.ready = true;
  let calls = 0;
  store.pool = {
    async query() {
      calls += 1;
      if (calls === 1) {
        const error = new Error("deadlock detected");
        error.code = "40P01";
        throw error;
      }
      return { rows: [] };
    }
  };
  const event = { id: "event-1", type: "comment", userId: "listener", at: Date.now(), text: "test" };
  const stored = await store.recordEvent({ id: "session-1", username: "streamer" }, event);
  assert.equal(stored, true);
  assert.equal(calls, 2);
  assert.equal(event.__databaseRetryCount, undefined);
  assert.equal(store.status().lastError, "");
});

test("identity-less unknown events are consumed without creating a listener", async () => {
  const store = new EventStore();
  store.ready = true;
  let calls = 0;
  store.pool = {
    async query() {
      calls += 1;
      return { rows: [] };
    }
  };

  const stored = await store.recordEvent({ id: "session-1", username: "streamer" }, {
    id: "anonymous-member-1",
    type: "join",
    userId: "unknown",
    uniqueId: "",
    nickname: "unknown",
    at: Date.now()
  });

  assert.equal(stored, true);
  assert.equal(calls, 0);
});

test("identity-less unknown visits are ignored", async () => {
  const store = new EventStore();
  store.ready = true;
  let calls = 0;
  store.pool = {
    async query() {
      calls += 1;
      return { rows: [] };
    }
  };

  const result = await store.recordVisit({ id: "session-1", username: "streamer" }, {
    userId: "unknown",
    uniqueId: "",
    nickname: "unknown",
    at: Date.now()
  });

  assert.equal(result.visitHistoryKnown, false);
  assert.equal(calls, 0);
});

test("today starts at midnight in Japan even when the server runs in UTC", () => {
  assert.equal(rangeStart("today", new Date("2026-08-11T00:30:00Z")).toISOString(), "2026-08-10T15:00:00.000Z");
  assert.equal(rangeStart("today", new Date("2026-08-10T14:00:00Z")).toISOString(), "2026-08-09T15:00:00.000Z");
});

test("listener export returns every matching row without the screen limit", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.doesNotMatch(sql, /LIMIT\s+250/i);
      assert.deepEqual(values, ["streamer", "viewer"]);
      return { rows: [{ user_id: "1", latest_unique_id: "viewer", latest_nickname: "Viewer", visits: "2" }] };
    }
  };
  const rows = await store.listenerExportRows({ username: "streamer", search: "viewer" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].visits, 2);
});

test("listener search narrows people before aggregating their stream totals", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /visible AS MATERIALIZED/);
      assert.match(sql, /LOWER\(l\.user_id\) <> 'unknown'/);
      assert.match(sql, /page_ids AS \(SELECT user_id FROM visible\)/);
      assert.match(sql, /FROM page_ids selected CROSS JOIN LATERAL[\s\S]*?ss\.user_id = selected\.user_id/);
      assert.deepEqual(values, ["streamer", "viewer", 251, 0]);
      return { rows: [{ user_id:"1", latest_unique_id:"viewer", latest_nickname:"Viewer", visits:"2", full_count:"1" }] };
    }
  };
  const result = await store.listeners({ username:"streamer", search:"viewer", limit:250 });
  assert.equal(result.total, 1);
  assert.equal(result.items[0].visits, 2);
});

test("listener classification filters and sorts lurkers from aggregate activity", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /AS is_lurker/);
      assert.match(sql, /WHERE c\.is_lurker = TRUE/);
      assert.match(sql, /ORDER BY lurker_score DESC/);
      assert.deepEqual(values, ["streamer", "", 101, 0]);
      return { rows: [{ user_id:"silent", visits:"8", comments:"1", coins:"0", full_count:"1" }] };
    }
  };
  const result = await store.listeners({ username:"streamer", classification:"lurker", sort:"lurker" });
  assert.equal(result.total, 1);
  assert.equal(result.items[0].isLurker, true);
  assert.equal(result.items[0].commentsPerVisit, 0.13);
});

test("listener comment history is paginated while remaining fully reachable", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /event_type = 'comment'/);
      assert.match(sql, /COUNT\(\*\) OVER\(\)/);
      assert.deepEqual(values, ["listener-1", "streamer", 200, 200]);
      return { rows: [{ id:"event-201", at:new Date("2026-08-22T12:00:00Z"), text:"続き", streamUsername:"streamer", fullCount:"401" }] };
    }
  };
  const result = await store.listenerHistory("listener-1", { username:"streamer", kind:"comments", limit:200, offset:200 });
  assert.equal(result.total, 401);
  assert.equal(result.items[0].text, "続き");
  assert.equal(typeof result.items[0].at, "number");
});

test("listener visit history groups every recorded day in Japan", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /Asia\/Tokyo/);
      assert.match(sql, /GROUP BY TO_CHAR/);
      assert.deepEqual(values, ["listener-1", "", 200, 0]);
      return { rows: [{ day:"2026-08-22", firstSeenAt:new Date("2026-08-22T10:00:00Z"), lastSeenAt:new Date("2026-08-22T12:00:00Z"), liveCount:"2", streamUsernames:["streamer"], fullCount:"12" }] };
    }
  };
  const result = await store.listenerHistory("listener-1", { kind:"visits" });
  assert.equal(result.total, 12);
  assert.equal(result.items[0].day, "2026-08-22");
  assert.equal(result.items[0].liveCount, 2);
});

test("listener attention flag is saved independently from super fan", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /needs_attention = COALESCE/);
      assert.deepEqual(values, ["listener-1", null, true, null, null, null, null, null, null, null, null, null]);
      return { rows: [{ user_id:"listener-1", needs_attention:true }] };
    }
  };
  const result = await store.updateListener("listener-1", { needsAttention:true });
  assert.equal(result.needsAttention, true);
  assert.equal(result.isSuperFan, false);
});

test("super lurker flag is saved independently and returned by identity", async () => {
  const store = new EventStore();
  store.ready = true;
  let call = 0;
  store.pool = {
    async query(sql, values) {
      call += 1;
      if (call === 1) {
        assert.match(sql, /is_super_lurker = COALESCE/);
        assert.deepEqual(values, ["listener-1", null, null, true, null, null, null, null, null, null, null, null]);
        return { rows: [{ user_id:"listener-1", is_super_lurker:true }] };
      }
      assert.match(sql, /listener_aliases/);
      assert.deepEqual(values, ["listener-1", "viewer"]);
      return { rows: [{ userId:"listener-1", uniqueId:"viewer", nickname:"Viewer", avatarUrl:"https://example.com/avatar.jpg", avatarCached:true, isSuperLurker:true }] };
    }
  };
  const updated = await store.updateListener("listener-1", { isSuperLurker:true });
  assert.equal(updated.isSuperLurker, true);
  const flags = await store.listenerManagementFlags({ userId:"listener-1", uniqueId:"viewer" });
  assert.deepEqual(flags, { known:true, userId:"listener-1", uniqueId:"viewer", nickname:"Viewer", avatarUrl:"https://example.com/avatar.jpg", avatarCached:true, isSuperLurker:true });
});

test("blocked flag is saved independently and normalized for the ledger", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /is_blocked = COALESCE/);
      assert.deepEqual(values, ["listener-1", null, null, null, true, null, null, null, null, null, null, null]);
      return { rows: [{ user_id:"listener-1", is_blocked:true }] };
    }
  };
  const result = await store.updateListener("listener-1", { isBlocked:true });
  assert.equal(result.isBlocked, true);
  assert.equal(result.isSuperFan, false);
});

test("listener profile fields are returned without turning missing counts into zero", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql) {
      assert.match(sql, /host_follow_status/);
      return { rows: [{
        user_id:"listener-1", latest_unique_id:"viewer", latest_nickname:"Viewer",
        host_follow_status:"following", host_follow_status_updated_at:new Date("2026-08-24T10:00:00Z"),
        profile_follower_count:"4567", profile_following_count:null,
        profile_counts_updated_at:new Date("2026-08-24T10:00:00Z")
      }] };
    }
  };
  const result = await store.listeners({ search:"viewer", sort:"last_seen" });
  assert.equal(result.items[0].hostFollowStatus, "following");
  assert.equal(result.items[0].followerCount, 4567);
  assert.equal(result.items[0].followingCount, null);
  assert.equal(typeof result.items[0].hostFollowStatusUpdatedAt, "number");
});

test("listener contribution rankings use 90 days and eligibility thresholds and reuse the cache", async () => {
  const store = new EventStore();
  store.ready = true;
  let calls = 0;
  store.pool = {
    async query(sql, values) {
      if (sql.includes("shared_app_states")) return {rows:[]};
      calls += 1;
      if(sql.includes('listener_stream_stats')) {
        assert.deepEqual(values, ["", "streamer", 500]);
        assert.match(sql, /GROUP BY user_id ORDER BY user_id LIMIT \$3/);
        assert.doesNotMatch(sql, /HAVING/);
      }
      if(sql.includes('FROM live_events')) {
        assert.match(sql, /NULLIF\(item_count,0\)>10/);
        assert.equal(values[3]-values[2], 90*86400000);
        assert.ok(values[0].length<=10);
      }
      return { rows: [
        { user_id:"top", search_text:"top listener", visits:"8", comments:"30", coins:"500", stats_last_seen_at:new Date("2026-08-25T10:00:00Z"), recent_visits:"3", recent_comments:"10", recent_coins:"100", recent_last_seen_at:new Date("2026-08-25T10:00:00Z") },
        { user_id:"other", search_text:"other listener", visits:"2", comments:"1", coins:"0", stats_last_seen_at:new Date("2026-08-20T10:00:00Z"), recent_visits:"1", recent_comments:"1", recent_coins:"0", recent_last_seen_at:new Date("2026-08-20T10:00:00Z") }
      ] };
    }
  };

  const first = await store.listenerContributionRankings({ username:"streamer" });
  const second = await store.listenerContributionRankings({ username:"streamer" });
  assert.equal(calls, 4);
  assert.equal(first.byUserId.get("top").contributionPosition, 1);
  assert.equal(first.byUserId.get("top").recentContributionPosition, 1);
  assert.equal(first.byUserId.has("other"), false);
  assert.deepEqual(first.lifetimeOrder, ["top"]);
  assert.equal(second.generatedAt, first.generatedAt);
});

test("normal listener pages do not launch a cold contribution-rank refresh", async () => {
  const store = new EventStore();
  store.ready = true;
  let calls = 0;
  store.pool = {
    query() {
      calls += 1;
      return Promise.resolve({ rows: [] });
    }
  };

  const result = await store.listenerContributionRankings({ waitForRefresh:false });
  assert.equal(result.generatedAt, 0);
  assert.equal(calls, 1); // One indexed snapshot lookup, not an aggregation.
});

test("contribution snapshots survive a new store and restore without aggregation", async () => {
  let saved=null, aggregates=0, restores=0;
  const pool={async query(sql,args){
    if(sql.includes('SELECT state FROM shared_app_states')){restores++;return {rows:saved?[{state:saved}]:[]};}
    if(sql.includes('INSERT INTO shared_app_states')){saved=JSON.parse(args[1]);return {rows:[]};}
    aggregates++;return {rows:[{user_id:'known',comments:20,coins:100,recent_comments:20,recent_coins:100,recent_visits:3}]};
  }};
  const first=new EventStore();first.ready=true;first.pool=pool;
  const ranked=await first.listenerContributionRankings();
  assert.ok(saved.generatedAt>0);assert.equal(aggregates,4);
  const second=new EventStore();second.ready=true;second.pool=pool;
  const restored=await second.listenerContributionRankings({waitForRefresh:false});
  assert.deepEqual(restored.byUserId.get('known'),JSON.parse(JSON.stringify(ranked.byUserId.get('known'))));
  await second.listenerContributionRankings({waitForRefresh:false});
  assert.equal(aggregates,4);assert.equal(restores,2);
});

test("listener totals are counted in the background and then reused", async () => {
  const store = new EventStore();
  store.ready = true;
  let resolveQuery;
  let calls = 0;
  store.pool = {
    query() {
      calls += 1;
      return new Promise((resolve) => { resolveQuery = resolve; });
    }
  };

  const pending = await store.listenerCount({ search:"viewer", waitForRefresh:false });
  assert.deepEqual(pending, { total:null, pending:true });
  resolveQuery({ rows: [{ total:"72956" }] });
  await new Promise((resolve) => setImmediate(resolve));

  const cached = await store.listenerCount({ search:"viewer" });
  assert.equal(cached.total, 72956);
  assert.equal(cached.pending, false);
  assert.equal(calls, 1);
});

test("live events save the latest TikTok profile snapshot with the listener", async () => {
  const store = new EventStore();
  store.ready = true;
  let insertCall;
  store.pool = {
    async query(sql, values) {
      if (/SELECT user_id FROM listeners/.test(sql)) return { rows: [] };
      insertCall = { sql, values };
      return { rows: [] };
    }
  };
  const at = Date.parse("2026-08-24T11:00:00Z");
  assert.equal(await store.recordEvent({ id:"session-1", username:"streamer" }, {
    id:"comment-1", type:"comment", at, userId:"123456", uniqueId:"viewer",
    signals:{ profile:{ followStatus:"following", followerCount:4567, followingCount:123 } }
  }), true);
  assert.match(insertCall.sql, /profile_follower_count/);
  assert.equal(insertCall.values[17], "following");
  assert.equal(insertCall.values[19], 4567);
  assert.equal(insertCall.values[20], 123);
  assert.equal(insertCall.values[21].getTime(), at);
});

test("visit history counts distinct live room ids instead of re-entries", async () => {
  const store = new EventStore();
  const calls = [];
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("COUNT(DISTINCT")) {
        return {
          rows: [{
            visitCount: "3",
            firstVisitAt: new Date("2026-07-01T00:00:00Z"),
            lastVisitAt: new Date("2026-07-28T00:00:00Z"),
            previousVisitAt: new Date("2026-07-20T00:00:00Z")
          }]
        };
      }
      if (sql.includes("AS \"pastCount\"") && sql.includes("is_heart_me")) {
        return {
          rows: [{
            pastCount: "2",
            lastAt: new Date("2026-07-20T00:00:00Z")
          }]
        };
      }
      return { rows: [] };
    }
  };

  const summary = await store.recordVisit({
    id: "session-id",
    username: "streamer"
  }, {
    userId: "viewer-id",
    nickname: "Viewer",
    at: Date.parse("2026-07-28T00:00:00Z"),
    source: "member"
  });

  assert.equal(summary.visitCount, 3);
  assert.equal(summary.visitHistoryKnown, true);
  assert.equal(summary.previousVisitAt, Date.parse("2026-07-20T00:00:00Z"));
  assert.equal(summary.heartMeHistoryKnown, true);
  assert.equal(summary.pastHeartMeGiftCount, 2);
  assert.equal(summary.lastPastHeartMeAt, Date.parse("2026-07-20T00:00:00Z"));
  assert.match(calls[0].sql, /ON CONFLICT \(session_id, user_id\)/);
  assert.match(calls[1].sql, /FILTER/);
  assert.match(calls[1].sql, /COALESCE\(NULLIF\(s\.room_id, ''\), v\.session_id::text\)/);
  assert.deepEqual(calls[1].values, ["streamer", "viewer-id", "session-id"]);
  assert.match(calls[2].sql, /is_heart_me = TRUE/);
  assert.deepEqual(calls[2].values, ["streamer", "viewer-id", "session-id"]);
  assert.match(calls[3].sql, /latest_unique_id/);
  assert.match(calls[3].sql, /avatar_url/);
  assert.equal(calls[3].values[1], "");
  assert.equal(calls[3].values[3], "");
});

test("visit judgment checks Heart Me history and syncs the ledger in parallel", async () => {
  const store = new EventStore();
  store.ready = true;
  let releaseHeartMe;
  let releaseListenerSync;
  let heartMeStarted = false;
  let listenerSyncStarted = false;
  store.pool = {
    async query(sql) {
      if (sql.includes("COUNT(DISTINCT")) return { rows: [{ visitCount: "2" }] };
      if (sql.includes("AS \"pastCount\"") && sql.includes("is_heart_me")) {
        heartMeStarted = true;
        return new Promise((resolve) => { releaseHeartMe = () => resolve({ rows: [{}] }); });
      }
      if (sql.includes("WITH upsert_listener AS")) {
        listenerSyncStarted = true;
        return new Promise((resolve) => { releaseListenerSync = () => resolve({ rows: [] }); });
      }
      return { rows: [] };
    }
  };

  const pending = store.recordVisit({ id: "session-id", username: "streamer" }, {
    userId: "viewer-id",
    at: Date.parse("2026-08-28T00:00:00Z")
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(heartMeStarted, true);
  assert.equal(listenerSyncStarted, true);
  releaseHeartMe();
  releaseListenerSync();
  assert.equal((await pending).visitCount, 2);
});

test("visit judgment is published before slower profile enrichment finishes", async () => {
  const store = new EventStore();
  store.ready = true;
  let releaseHeartMe;
  let releaseListenerSync;
  let publishedJudgment = null;
  let completed = false;
  store.pool = {
    async query(sql) {
      if (sql.includes("COUNT(DISTINCT")) {
        return { rows: [{ visitCount: "4", previousVisitAt: new Date("2026-08-20T00:00:00Z") }] };
      }
      if (sql.includes("AS \"pastCount\"") && sql.includes("is_heart_me")) {
        return new Promise((resolve) => { releaseHeartMe = () => resolve({ rows: [{}] }); });
      }
      if (sql.includes("WITH upsert_listener AS")) {
        return new Promise((resolve) => { releaseListenerSync = () => resolve({ rows: [] }); });
      }
      return { rows: [] };
    },
  };

  const pending = store.recordVisit({ id: "session-id", username: "streamer" }, {
    userId: "viewer-id",
    at: Date.parse("2026-08-30T00:00:00Z"),
  }, {
    onJudgment(judgment) {
      publishedJudgment = judgment;
    },
  }).then((summary) => {
    completed = true;
    return summary;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publishedJudgment?.visitCount, 4);
  assert.equal(publishedJudgment?.previousVisitAt, Date.parse("2026-08-20T00:00:00Z"));
  assert.equal(completed, false);
  releaseHeartMe();
  releaseListenerSync();
  assert.equal((await pending).visitCount, 4);
});

test("does not label a visitor as first-time while the database is unavailable", async () => {
  const store = new EventStore();
  const summary = await store.recordVisit({ id: "session-id", username: "streamer" }, {
    userId: "viewer-id",
    at: Date.parse("2026-08-11T00:00:00Z")
  });

  assert.equal(summary.visitHistoryKnown, false);
  assert.equal(summary.visitCount, 0);
  assert.equal(summary.firstVisitAt, null);
  assert.equal(summary.lastVisitAt, null);
});

test("prior listener history excludes the current live and matches stable IDs plus aliases", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /WITH identity_ids AS/);
      assert.match(sql, /VALUES \('like'\), \('comment'\), \('gift'\)/);
      assert.match(sql, /CROSS JOIN LATERAL/);
      assert.match(sql, /e.user_id = i.user_id AND e.event_type = kinds.event_type/);
      assert.match(sql, /ORDER BY e.event_at DESC LIMIT 1/);
      assert.match(sql, /SELECT COUNT\(\*\) FROM prior_visits/);
      assert.match(sql, /GROUP BY live_key/);
      assert.match(sql, /viewer_visits/);
      assert.match(sql, /live_events/);
      assert.match(sql, /<> \$4/);
      assert.deepEqual(values, ["streamer", "700000000001", "viewer_name", "room-current"]);
      return {
        rows: [{
          priorVisitCount: "4",
          lastPriorVisitAt: new Date("2026-08-10T12:00:00Z"),
        }],
      };
    },
  };

  const history = await store.priorListenerHistory({
    sessionId: "session-current",
    roomId: "room-current",
    username: "streamer",
    userId: "700000000001",
    uniqueId: "@viewer_name",
  });

  assert.deepEqual(history, {
    known: true,
    priorVisitCount: 4,
    hasPriorInteraction: false,
    lastPriorVisitAt: Date.parse("2026-08-10T12:00:00Z"),
  });
});

test("prior listener history stays unconfirmed while the database is unavailable", async () => {
  const store = new EventStore();
  assert.deepEqual(await store.priorListenerHistory({
    sessionId: "session-current",
    username: "streamer",
    userId: "viewer-id",
  }), {
    known: false,
    priorVisitCount: 0,
    lastPriorVisitAt: null,
  });
});

test("first-visit alerts restore numeric timestamp strings from JSON payloads", async () => {
  const store = new EventStore();
  const previousVisitAt = Date.parse("2026-08-05T12:00:00+09:00");
  store.ready = true;
  store.pool = {
    async query() {
      return {
        rows: [{
          id: "first-claim:test",
          type: "first_visit_claim_alert",
          at: new Date("2026-08-24T12:00:00+09:00"),
          priorVisitCount: "2",
          lastPriorVisitAt: String(previousVisitAt),
        }],
      };
    },
  };

  const [alert] = await store.recentListenerEvents({ limit: 1 });

  assert.equal(alert.lastPriorVisitAt, previousVisitAt);
  assert.equal(alert.priorVisitCount, 2);
});

test("shares one reconnect attempt and marks connection timeouts unavailable", async () => {
  const store = new EventStore({ connectionString: "postgres://example" });
  let attempts = 0;
  store.initialize = async () => {
    attempts += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.ready = true;
    store.pool = {};
    return true;
  };

  assert.deepEqual(await Promise.all([store.ensureReady(), store.ensureReady()]), [true, true]);
  assert.equal(attempts, 1);
  store.rememberError(new Error("connect ETIMEDOUT 10.0.0.1:5432"));
  assert.equal(store.ready, false);
});

test("stores and reads Heart Me gift history from past live rooms", async () => {
  const store = new EventStore();
  const calls = [];
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("INSERT INTO live_events")) return { rows: [] };
      return {
        rows: [{
          pastCount: "7",
          lastAt: new Date("2026-08-01T12:00:00Z")
        }]
      };
    }
  };

  const stored = await store.recordEvent({ id: "session-id", username: "streamer" }, {
    id: "gift-event",
    type: "gift",
    at: Date.parse("2026-08-09T12:00:00Z"),
    userId: "viewer-id",
    giftName: "ハートミー",
    repeatCount: 1,
    isHeartMe: true
  });
  assert.equal(stored, true);
  assert.match(calls[0].sql, /source, is_heart_me, payload/);
  assert.equal(calls[0].values[15], true);

  const history = await store.heartMeHistory({
    sessionId: "session-id",
    roomId: "room-id",
    username: "streamer",
    userId: "viewer-id"
  });
  assert.deepEqual(history, {
    known: true,
    pastCount: 7,
    lastAt: Date.parse("2026-08-01T12:00:00Z")
  });
  assert.match(calls[1].sql, /COALESCE\(NULLIF\(s.room_id, ''\), e.session_id::text\) <> \$3/);
  assert.deepEqual(calls[1].values, ["streamer", "viewer-id", "room-id"]);
});

test("clears only unedited Count Pocket super-fan imports", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /manually_updated_at IS NULL/);
      assert.match(sql, /tags @> \$2::jsonb/);
      assert.deepEqual(values, ["count-pocket", JSON.stringify(["スタンプカード"])]);
      return { rowCount: 482, rows: [] };
    }
  };

  assert.deepEqual(await store.clearImportedSuperFans(), { updated: 482 });
});

test("does not import Count Pocket users as super fans", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /INSERT INTO listeners/);
      assert.equal(values[6], false);
      return { rows: [] };
    }
  };

  const result = await store.importListeners([{
    userId: "username:listener",
    uniqueId: "listener",
    nickname: "Listener",
    isSuperFan: true,
    tags: ["スタンプカード"]
  }], { source: "count-pocket" });

  assert.deepEqual(result, { imported: 1, importedStamps: 0 });
});

test("shared stamp polling returns a small unchanged response", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql) {
      if (/FROM shared_app_states/.test(sql)) {
        return { rows: [{ state: { users: [{ id: "saved" }] }, revision: "27", sourceRevision: "26", superFanRevision: "3:1000", updatedAt: new Date(1000) }] };
      }
      if (/COUNT\(\*\)::bigint AS count/.test(sql)) {
        assert.match(sql, /WHERE is_super_fan = TRUE/);
        return { rows: [{ count: "3", changed: "1000" }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const result = await store.sharedStampState({ revision: 27, superFanRevision: "3:1000" });

  assert.deepEqual(result, {
    unchanged: true,
    revision: 27,
    sourceRevision: 26,
    superFanRevision: "3:1000",
    updatedAt: 1000
  });
  assert.equal("state" in result, false);
});

test("receipt printing is idempotent by external event id", async () => {
  const store = new EventStore();
  const calls = [];
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (/SELECT user_id AS "userId"/.test(sql)) return { rows: [{ userId: "700000000000001" }] };
      if (/INSERT INTO listeners/.test(sql)) return { rows: [] };
      if (/INSERT INTO receipt_prints/.test(sql)) return { rows: [] };
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const result = await store.recordReceiptPrint({
    userId: "700000000000001",
    uniqueId: "listener",
    eventId: "gift-event-1",
    giftName: "Rose",
    count: 1,
    coins: 1
  });

  assert.equal(result.recorded, false);
  assert.equal(result.duplicate, true);
  assert.match(calls.at(-1).sql, /ON CONFLICT \(external_event_id\)/);
  assert.equal(calls.at(-1).values.at(-1), "gift-event-1");
});

test("stores a profile icon resolved for an existing listener", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /avatar_url = \$4/);
      assert.deepEqual(values, ["listener-id", "listener", "Listener", "https://cdn.example/avatar.jpg"]);
      return { rows: [{ user_id: "listener-id", avatar_url: values[3] }] };
    }
  };

  const updated = await store.updateListenerAvatar("listener-id", {
    uniqueId: "listener",
    nickname: "Listener",
    avatarUrl: "https://cdn.example/avatar.jpg"
  });

  assert.equal(updated.avatarUrl, "https://cdn.example/avatar.jpg");
});

test("matches an imported avatar by numeric id or exact TikTok id", async () => {
  const store = new EventStore();
  const calls = [];
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      assert.match(sql, /LOWER\(latest_unique_id\) = LOWER\(\$2\)/);
      return { rows: [{ userId: values[0] || `username:${values[1]}` }] };
    }
  };

  assert.equal(await store.listenerIdForIdentity({ userId: "123", uniqueId: "viewer" }), "123");
  assert.equal(await store.listenerIdForIdentity({ uniqueId: "viewer" }), "username:viewer");
  assert.deepEqual(calls[1].values, ["", "viewer"]);
});

test("stores avatar image bytes without replacing an existing cache", async () => {
  const store = new EventStore();
  store.ready = true;
  store.pool = {
    async query(sql, values) {
      assert.match(sql, /avatar_data = \$2/);
      assert.match(sql, /avatar_data IS NULL/);
      assert.equal(values[0], "listener-id");
      assert.ok(Buffer.isBuffer(values[1]));
      assert.equal(values[2], "image/webp");
      return { rows: [{ user_id: "listener-id" }] };
    }
  };

  assert.equal(await store.storeListenerAvatarData("listener-id", {
    data: Buffer.from([1, 2, 3]),
    mime: "image/webp"
  }), true);
});

test("preserves cached avatar bytes when a placeholder listener is merged", async () => {
  const store = new EventStore();
  const queries = [];
  store.ready = true;
  store.pool = {
    async connect() {
      return {
        async query(sql) {
          queries.push(sql);
          return { rows: [] };
        },
        release() {}
      };
    }
  };

  assert.equal(await store.mergeListenerRecords("username:viewer", "123456"), true);
  assert.match(queries[1], /avatar_data, avatar_mime/);
  assert.match(queries[1], /avatar_data = COALESCE\(listeners\.avatar_data, EXCLUDED\.avatar_data\)/);
});

test('viewer reads a bounded comment window without a full count',async()=>{
  const store=new EventStore();
  store.ready=true;
  store.pool={query:async(sql,args)=>{
    assert.deepEqual(args,['viewer','host',40]);
    assert.doesNotMatch(sql,/count\s*\(/i);
    assert.match(sql,/WITH TIES/);
    assert.match(sql,/NOT comment_body_pruned/);
    return {rows:[]};
  }};
  await store.listenerHistory('viewer',{username:'host',viewer:true,limit:40});
});

test('viewer gets at most five distinct recent broadcasts with only its history fields',async()=>{
  const store=new EventStore();
  const at=Date.parse('2026-11-03T00:00:00Z');
  store.listenerHistory=async(userId,options)=>{
    assert.equal(userId,'viewer');
    assert.deepEqual(options,{username:'host',kind:'visits',limit:5,viewer:true});
    const lives=Array.from({length:7},(_,i)=>({liveKey:String(i),streamUsername:'host',
      firstSeenAt:new Date(at+i*1000).toISOString(),observedStayMs:i*1000}));
    return {items:[{broadcasts:lives},{broadcasts:[{...lives[6],streamUsername:'HOST'}]}]};
  };
  const recent=await store.recentListenerVisits('viewer','host');
  assert.deepEqual(recent.map(row=>row.observedStayMs),[6000,5000,4000,3000,2000]);
  assert.deepEqual(Object.keys(recent[0]),['enteredAt','firstSeenAt','observedStayMs']);
});
