import { createHash, randomUUID } from "node:crypto";
import {answerSchema} from './performance-answers.js';
import { NoonRetentionWindow } from "./noon-retention-window.js";
import { RuntimeDiagnostics } from "./runtime-diagnostics.js";
import { readTrialMetrics } from "./trial-metrics.js";
import { readRankMetrics } from "./rank-metrics.js";
import { buildContributionRankings, noContributionRank } from "./contribution-rank-v2.js";
import { classifyLurker, LURKER_RULES } from "./lurker-classification.js";
import { giftRewardsSchema, mergeGiftRewards } from "./gift-rewards.js";
import {screenshotRecordsSchema,screenshotListenerCondition} from './screenshot-records.js';
import {directoryReady,buildDirectory} from './ledger-directory.js';
import {LedgerReader,installReader,removeReader} from './ledger-reader.js';

const MAX_QUERY_ROWS = 200;
const COMMENT_BODY_LIMIT = 1500;
const COMMENT_PRUNE_BATCH = 250;
const CONTRIBUTION_RANK_CACHE_MS = 6 * 60 * 60 * 1000;
const LISTENER_COUNT_CACHE_MS = 5 * 60 * 1000;
const LISTENER_IDENTITY_CACHE_MAX = 20000;
const LISTENER_SEARCH_INDEX_NAME = 'listeners_search_nfkc_trgm_idx';
const SCOPED_COINS_INDEX_NAME = 'listener_stats_scope_coins_cover_idx';
const SCOPED_RECENT_INDEX_NAME = 'listener_stats_scope_recent_order_idx';
const LISTENER_SEARCH_INDEX_BUDGET_MS = 600000;
// The operator-only character index scans the whole profile heap and needs a
// second pass for concurrent validation. Normal queries keep their own timeout.
const SHORT_SEARCH_INDEX_BUDGET_MS = 25 * 60 * 1000;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function experienceCondition(mode, column) {
  return mode === "yes" ? `COALESCE(${column}, 0) > 0`
    : mode === "no" ? `COALESCE(${column}, 0) = 0` : "TRUE";
}

function matchesExperience(mode, count) {
  return mode === "yes" ? Number(count || 0) > 0 : mode === "no" ? Number(count || 0) === 0 : true;
}

function isRetryableDatabaseMessage(message) {
  return /deadlock detected|serialization failure|could not serialize|lock not available|lock timeout/i.test(String(message || ""));
}

function isRetryableDatabaseError(error) {
  return ["40P01", "40001", "55P03"].includes(String(error?.code || ""))
    || isRetryableDatabaseMessage(error?.message || error);
}

export class EventStore {
  constructor({ connectionString = "", ssl } = {}) {
    this.connectionString = String(connectionString || "").trim();
    this.ssl = ssl;
    this.runtimeDiagnostics = new RuntimeDiagnostics();
    this.pool = null;
    this.inboxPool = null;
    this.visitPool = null;
    this.writePool = null;
    this.rankPool = null;
    this.eventWriteStats = { count: 0, failures: 0, identityMaxMs: 0, writeMaxMs: 0, lastFailurePhase: "" };
    this.visitBatchStats = { batches: 0, users: 0, failures: 0, lastMs: 0, maxMs: 0 };
    this.firstVisitHistoryStats = { checks: 0, unknown: 0, failures: 0, lastMs: 0, maxMs: 0 };
    this.ready = false;
    this.lastError = "";
    this.initPromise = null;
    this.schemaReady = false;
    this.contributionRankCache = new Map();
    this.contributionRankPromises = new Map();
    this.contributionRankRestorePromises = new Map();
    this.contributionRankJobs = new Map();
    this.rankAbortController = null;
    this.visitEnrichmentTail = Promise.resolve();
    this.visitEnrichmentPending = 0;
    this.listenerCountCache = new Map();
    this.listenerCountPromises = new Map();
    this.listenerPageCounts = new Map();
    this.directory = {state:'disabled'};
    this.activeListenerPageCount = null;
    this.listenerPageCountRevision = 0;
    this.listenerScopeIndexReady = false;
    this.listenerSearchIndexReady = false;
    this.listenerSearchIndexError = '';
    this.listenerSearchIndexPromise = null;
    this.listenerSearchIndexStage = 'idle';
    this.listenerSearchIndexFailedStage = '';
    this.listenerSearchIndexRetryTimer = null;
    this.listenerSearchIndexStartupPool = null;
    this.listenerSearchIndexBackendPid = null;
    this.listenerSearchIndexBackendPool = null;
    this.scopedCoinsIndexReady = false;
    this.scopedCoinsIndexError = '';
    this.scopedCoinsIndexPromise = null;
    this.scopedCoinsIndexStage = 'idle';
    this.scopedCoinsIndexFailedStage = '';
    this.listenerSearchIndexTarget = 'search';
    this.listenerMergePromises = new Map();
    this.listenerIdentityCache = new Map();
    this.inboxRecovery = { recovered: 0, lastCheckedAt: null, lastError: "" };
    this.commentRetentionQueue = new Set();
    this.commentRetentionSeedAt = 0;
    this.commentRetentionWindow = new NoonRetentionWindow();
    this.commentRetention = { limitPerUser: COMMENT_BODY_LIMIT, prunedBodies: 0, lastCheckedAt: null, lastError: "" };
  }

  async init() {
    if (!this.connectionString) return false;
    if (this.ready && this.pool) return true;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initialize();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  async ensureReady() {
    return this.ready && this.pool ? true : this.init();
  }

  async initialize() {
    // Recover existing pools without draining enrichment or rerunning migrations.
    if (this.schemaReady && this.pool && this.inboxPool) {
      try {
        await this.inboxPool.query("SELECT 1");
        this.ready = true;
        this.lastError = "";
        return true;
      } catch (error) {
        this.rememberError(error, { unavailable: true });
        return false;
      }
    }
    await this.close();
    let pool = null;
    try {
      const { Pool } = await import("pg");
      const useSsl = this.ssl ?? !/localhost|127\.0\.0\.1/i.test(this.connectionString);
      pool = new Pool({
        connectionString: this.connectionString,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: 3,
        connectionTimeoutMillis: 10000,
        statement_timeout: 30000,
        query_timeout: 35000,
        application_name: "live-ledger-general"
      });
      pool.on("error", (error) => {
        if (this.pool !== pool) return;
        this.rememberError(error);
      });
      this.pool = pool;
      this.rankPool = new Pool({connectionString:this.connectionString,
        ssl:useSsl?{rejectUnauthorized:false}:false,max:1,connectionTimeoutMillis:5000,
        statement_timeout:8000,query_timeout:10000,idleTimeoutMillis:10000,
        application_name:"listener-rank-refresh"});
      this.rankPool.on("error", () => {});
      this.runtimeDiagnostics.instrument(this.rankPool, "ranking");
      this.writePool = new Pool({connectionString:this.connectionString,
        ssl:useSsl?{rejectUnauthorized:false}:false,max:2,connectionTimeoutMillis:3000,
        statement_timeout:5000,query_timeout:6000,application_name:"live-event-writer"});
      this.writePool.on("error",error=>this.rememberError(error));
      this.visitPool = new Pool({
        connectionString: this.connectionString,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: 1, connectionTimeoutMillis: 3000, statement_timeout: 4000,
        query_timeout: 5000, application_name: "live-visit-judgment"
      });
      this.visitPool.on("error", error => this.rememberError(error));
      // Reserve one connection for the small receipt ACK. Slow ledger reads
      // must not occupy every connection and delay the next collector batch.
      this.inboxPool = new Pool({
        connectionString: this.connectionString,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: 1,
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000,
        query_timeout: 6000
      });
      this.inboxPool.on("error", error => this.rememberError(error));
      for (const [name, target] of [["general",pool],["writer",this.writePool],["visits",this.visitPool],["inbox",this.inboxPool]]) {
        this.runtimeDiagnostics.instrument(target, name);
      }
      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_sessions (
          id UUID PRIMARY KEY,
          stream_username TEXT NOT NULL,
          display_name TEXT NOT NULL DEFAULT '',
          provider TEXT NOT NULL DEFAULT 'legacy',
          status TEXT NOT NULL DEFAULT 'connecting',
          auto_resume BOOLEAN NOT NULL DEFAULT TRUE,
          room_id TEXT NOT NULL DEFAULT '',
          started_at TIMESTAMPTZ NOT NULL,
          connected_at TIMESTAMPTZ,
          stopped_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS live_sessions_resume_idx
          ON live_sessions (auto_resume, status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS live_event_inbox (
          event_key TEXT PRIMARY KEY,
          session_data JSONB NOT NULL,
          event_data JSONB NOT NULL,
          received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS live_event_inbox_time_idx ON live_event_inbox (received_at);
        ALTER TABLE live_sessions
          ADD COLUMN IF NOT EXISTS room_id TEXT NOT NULL DEFAULT '';
        CREATE TABLE IF NOT EXISTS live_events (
          event_key TEXT PRIMARY KEY,
          session_id UUID NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
          stream_username TEXT NOT NULL,
          event_type TEXT NOT NULL,
          event_at TIMESTAMPTZ NOT NULL,
          user_id TEXT NOT NULL DEFAULT '',
          nickname TEXT NOT NULL DEFAULT '',
          comment_text TEXT NOT NULL DEFAULT '',
          gift_id TEXT NOT NULL DEFAULT '',
          gift_name TEXT NOT NULL DEFAULT '',
          item_count INTEGER NOT NULL DEFAULT 0,
          diamonds INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'live',
          payload JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS live_events_stream_time_idx
          ON live_events (stream_username, event_at DESC);
        ALTER TABLE live_events ADD COLUMN IF NOT EXISTS comment_body_pruned BOOLEAN NOT NULL DEFAULT FALSE;
        CREATE INDEX IF NOT EXISTS live_events_time_idx
          ON live_events (event_at DESC);
        CREATE INDEX IF NOT EXISTS live_events_gift_idx
          ON live_events (event_type, gift_id, gift_name, event_at DESC);
        CREATE INDEX IF NOT EXISTS live_events_user_type_time_idx
          ON live_events (user_id, event_type, event_at DESC);
        CREATE TABLE IF NOT EXISTS viewer_visits (
          session_id UUID NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
          stream_username TEXT NOT NULL,
          user_id TEXT NOT NULL,
          nickname TEXT NOT NULL DEFAULT '',
          first_seen_at TIMESTAMPTZ NOT NULL,
          last_seen_at TIMESTAMPTZ NOT NULL,
          first_source TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (session_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS viewer_visits_lookup_idx
          ON viewer_visits (stream_username, user_id, first_seen_at DESC);
        CREATE INDEX IF NOT EXISTS viewer_visits_user_time_idx
          ON viewer_visits (user_id, first_seen_at DESC);
        CREATE INDEX IF NOT EXISTS viewer_visits_stream_time_idx
          ON viewer_visits (stream_username, last_seen_at DESC);
        ALTER TABLE live_events
          ADD COLUMN IF NOT EXISTS unique_id TEXT NOT NULL DEFAULT '';
        ALTER TABLE live_events
          ADD COLUMN IF NOT EXISTS avatar_url TEXT NOT NULL DEFAULT '';
        ALTER TABLE live_events
          ADD COLUMN IF NOT EXISTS is_heart_me BOOLEAN NOT NULL DEFAULT FALSE;
        UPDATE live_events
        SET is_heart_me = TRUE
        WHERE event_type = 'gift'
          AND is_heart_me = FALSE
          AND (
            LOWER(gift_name) ~ 'heart[[:space:]_.・-]*me'
            OR gift_name LIKE '%ハートミー%'
          );
        CREATE INDEX IF NOT EXISTS live_events_heart_me_idx
          ON live_events (stream_username, user_id, event_at DESC)
          WHERE is_heart_me = TRUE;
        CREATE TABLE IF NOT EXISTS listeners (
          user_id TEXT PRIMARY KEY,
          latest_unique_id TEXT NOT NULL DEFAULT '',
          latest_nickname TEXT NOT NULL DEFAULT '',
          avatar_url TEXT NOT NULL DEFAULT '',
          first_seen_at TIMESTAMPTZ NOT NULL,
          last_seen_at TIMESTAMPTZ NOT NULL,
          is_super_fan BOOLEAN NOT NULL DEFAULT FALSE,
          is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
          notes TEXT NOT NULL DEFAULT '',
          tags JSONB NOT NULL DEFAULT '[]'::jsonb,
          manually_updated_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS koguma_links(host TEXT PRIMARY KEY, verifier TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS koguma_meetings(host TEXT NOT NULL,uid TEXT NOT NULL,day DATE NOT NULL,first_day DATE NOT NULL,PRIMARY KEY(host,uid));
        CREATE TABLE IF NOT EXISTS koguma_names(host TEXT NOT NULL,uid TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(host,uid));
        CREATE TABLE IF NOT EXISTS koguma_days(host TEXT NOT NULL,uid TEXT NOT NULL,day DATE NOT NULL,PRIMARY KEY(host,uid,day));
        CREATE TABLE IF NOT EXISTS listener_birthdays (
          user_id TEXT PRIMARY KEY,
          birthday TEXT NOT NULL,
          pending_birthday TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS listener_birthday_celebrations (
          stream_username TEXT NOT NULL, user_id TEXT NOT NULL, day DATE NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY(stream_username,user_id,day)
        );
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS avatar_data BYTEA;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS avatar_mime TEXT NOT NULL DEFAULT '';
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS needs_attention BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners ADD COLUMN IF NOT EXISTS welcome_notice BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners ADD COLUMN IF NOT EXISTS stamp_message_enabled BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners ADD COLUMN IF NOT EXISTS stamp_message TEXT NOT NULL DEFAULT '';
        ALTER TABLE listeners ADD COLUMN IF NOT EXISTS gift_excluded BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners ADD COLUMN IF NOT EXISTS good_impression BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS is_super_lurker BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS host_follow_status TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS host_follow_status_updated_at TIMESTAMPTZ;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS profile_follower_count BIGINT;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS profile_following_count BIGINT;
        ALTER TABLE listeners
          ADD COLUMN IF NOT EXISTS profile_counts_updated_at TIMESTAMPTZ;
        CREATE INDEX IF NOT EXISTS listeners_last_seen_idx
          ON listeners (last_seen_at DESC);
        CREATE INDEX IF NOT EXISTS listeners_first_seen_idx
          ON listeners (first_seen_at ASC);
        CREATE INDEX IF NOT EXISTS listeners_display_name_idx
          ON listeners (LOWER(COALESCE(NULLIF(latest_nickname, ''), NULLIF(latest_unique_id, ''), user_id)) ASC);
        CREATE INDEX IF NOT EXISTS listeners_super_fan_revision_idx
          ON listeners (manually_updated_at DESC)
          WHERE is_super_fan = TRUE;
        CREATE INDEX IF NOT EXISTS listeners_unique_id_idx
          ON listeners (LOWER(latest_unique_id));
        CREATE TABLE IF NOT EXISTS listener_aliases (
          user_id TEXT NOT NULL REFERENCES listeners(user_id) ON DELETE CASCADE,
          unique_id TEXT NOT NULL DEFAULT '',
          nickname TEXT NOT NULL DEFAULT '',
          first_seen_at TIMESTAMPTZ NOT NULL,
          last_seen_at TIMESTAMPTZ NOT NULL,
          seen_count BIGINT NOT NULL DEFAULT 1,
          PRIMARY KEY (user_id, unique_id, nickname)
        );
        CREATE INDEX IF NOT EXISTS listener_aliases_unique_idx
          ON listener_aliases (LOWER(unique_id));
        CREATE TABLE IF NOT EXISTS listener_stream_stats (
          stream_username TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES listeners(user_id) ON DELETE CASCADE,
          visit_count BIGINT NOT NULL DEFAULT 0,
          comment_count BIGINT NOT NULL DEFAULT 0,
          gift_count BIGINT NOT NULL DEFAULT 0,
          gift_coins BIGINT NOT NULL DEFAULT 0,
          share_count BIGINT NOT NULL DEFAULT 0,
          like_count BIGINT NOT NULL DEFAULT 0,
          follow_count BIGINT NOT NULL DEFAULT 0,
          subscribe_count BIGINT NOT NULL DEFAULT 0,
          join_count BIGINT NOT NULL DEFAULT 0,
          first_seen_at TIMESTAMPTZ NOT NULL,
          last_seen_at TIMESTAMPTZ NOT NULL,
          last_comment_at TIMESTAMPTZ,
          last_gift_at TIMESTAMPTZ,
          PRIMARY KEY (stream_username, user_id)
        );
        CREATE INDEX IF NOT EXISTS listener_stream_stats_rank_idx
          ON listener_stream_stats (stream_username, gift_coins DESC, comment_count DESC);
        CREATE INDEX IF NOT EXISTS listener_stream_stats_user_idx
          ON listener_stream_stats (user_id);
        CREATE TABLE IF NOT EXISTS listener_stamps (
          id UUID PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES listeners(user_id) ON DELETE CASCADE,
          stamp_type TEXT NOT NULL DEFAULT 'standard',
          quantity INTEGER NOT NULL DEFAULT 1,
          source TEXT NOT NULL DEFAULT 'manual',
          note TEXT NOT NULL DEFAULT '',
          stamped_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE listener_stamps
          ADD COLUMN IF NOT EXISTS external_key TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS listener_stamps_user_idx
          ON listener_stamps (user_id, stamped_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS listener_stamps_external_key_idx
          ON listener_stamps (external_key) WHERE external_key <> '';
        CREATE TABLE IF NOT EXISTS receipt_prints (
          id UUID PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES listeners(user_id) ON DELETE CASCADE,
          gift_id TEXT NOT NULL DEFAULT '',
          gift_name TEXT NOT NULL DEFAULT '',
          item_count INTEGER NOT NULL DEFAULT 0,
          coins INTEGER NOT NULL DEFAULT 0,
          template_id TEXT NOT NULL DEFAULT '',
          printed_at TIMESTAMPTZ NOT NULL,
          source TEXT NOT NULL DEFAULT 'receipt-app',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE receipt_prints
          ADD COLUMN IF NOT EXISTS external_event_id TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS receipt_prints_user_idx
          ON receipt_prints (user_id, printed_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS receipt_prints_external_event_idx
          ON receipt_prints (external_event_id) WHERE external_event_id <> '';
        CREATE TABLE IF NOT EXISTS shared_app_states (
          state_key TEXT PRIMARY KEY,
          state JSONB NOT NULL DEFAULT '{}'::jsonb,
          revision BIGINT NOT NULL DEFAULT 0,
          source_revision BIGINT NOT NULL DEFAULT 0,
          super_fan_revision TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(giftRewardsSchema);
      await pool.query(screenshotRecordsSchema);
      await pool.query("CREATE TABLE IF NOT EXISTS attention_reserved_handles (scope TEXT NOT NULL, handle TEXT NOT NULL, PRIMARY KEY(scope,handle))");
      try {
        await pool.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS listener_stats_lower_stream_user_idx
          ON listener_stream_stats (LOWER(stream_username), user_id)`);
        const index = await pool.query(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('listener_stats_lower_stream_user_idx')`);
        this.listenerScopeIndexReady = Boolean(index.rows[0]?.indisvalid);
      } catch (error) {
        console.warn("Listener scope index unavailable:", error.code || "CONNECTION");
      }
      try {
        await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS listeners_search_trgm_idx
          ON listeners USING GIN (
            (LOWER(user_id || ' ' || latest_unique_id || ' ' || latest_nickname || ' ' || notes)) gin_trgm_ops
          )
        `);
      } catch (searchIndexError) {
        console.warn(`Listener search index unavailable: ${String(searchIndexError?.message || searchIndexError).slice(0, 160)}`);
      }
      await pool.query(answerSchema);
      this.directory = {state:(await pool.query(directoryReady).catch(()=>null))?.rows[0]?.ready?'ready':'disabled'};
      if(this.directory.state==='ready' && (await pool.query("SELECT 1 FROM pg_trigger WHERE tgrelid='listeners'::regclass AND tgname='ledger_change_v1'").catch(()=>null))?.rows.length)
        this.openReader();
      this.schemaReady = true;
      this.ready = true;
      this.lastError = "";
      // Index maintenance must not hold application readiness for its build budget.
      void this.startViewerMarksMaintenance(pool).then(() => this.startViewerAlertMaintenance(pool)).catch(() => {});
      void this.startListenerSearchIndexMaintenance(pool).catch(() => {});
      return true;
    } catch (error) {
      this.rememberError(error, { unavailable: true });
      if (this.pool === pool) await this.close();
      else await pool?.end().catch(() => {});
      return false;
    }
  }

  async startViewerAlertMaintenance(pool) {
    if (!this.ready || this.pool !== pool) return;
    if (await this.initializeListenerSearchIndex(pool, 'alerts')) return;
    if (!['55P03','BUILD_BUSY'].includes(this.viewerAlertIndexError)) return;
    const retry = setTimeout(() => {
      if (this.ready && this.pool === pool && !this.viewerAlertIndexReady)
        void this.initializeListenerSearchIndex(pool, 'alerts').catch(()=>{});
    }, 60000);
    retry.unref();
  }

  async startViewerMarksMaintenance(pool) {
    if (await this.initializeListenerSearchIndex(pool,'marks')) return;
    // A rolling deploy can briefly contend with the previous maintenance session.
    const retry=setTimeout(()=>{
      if(this.ready && this.pool===pool && !this.viewerMarksIndexReady)
        void this.initializeListenerSearchIndex(pool,'marks').catch(()=>{});
    },30000);
    retry.unref();
  }

  startListenerSearchIndexMaintenance(pool = this.pool) {
    if (this.listenerSearchIndexStartupPool === pool) {
      return this.listenerSearchIndexPromise || Promise.resolve(this.listenerSearchIndexReady);
    }
    this.listenerSearchIndexStartupPool = pool;
    return this.initializeListenerSearchIndex(pool).then(ready => {
      if (ready && this.ready && this.pool === pool) void this.initializeScopedCoinsIndex(pool).catch(() => {});
      if (!ready && this.ready && this.pool === pool && ['55P03','BUILD_BUSY'].includes(this.listenerSearchIndexError)) {
        this.listenerSearchIndexRetryTimer = setTimeout(() => {
          this.listenerSearchIndexRetryTimer = null;
          if (!this.ready || this.pool !== pool || this.listenerSearchIndexReady) return;
          // Only the initial attempt schedules a retry, never this second attempt.
          void this.initializeListenerSearchIndex(pool).then(ready => {
            if (ready && this.ready && this.pool === pool) void this.initializeScopedCoinsIndex(pool).catch(() => {});
          }).catch(() => {});
        }, 15000);
        this.listenerSearchIndexRetryTimer.unref();
      }
      return ready;
    });
  }

  initializeScopedCoinsIndex(pool = this.pool) {
    if (this.scopedCoinsIndexPromise) return this.scopedCoinsIndexPromise;
    if (this.listenerSearchIndexPromise) return this.listenerSearchIndexPromise.then(() => this.initializeScopedCoinsIndex(pool));
    if (!this.ready || this.pool !== pool || !this.listenerSearchIndexReady) return Promise.resolve(false);
    return this.initializeListenerSearchIndex(pool, true);
  }

  initializeListenerSearchIndex(pool = this.pool, scopedCoins = false) {
    const recent = scopedCoins === 'recent', short = scopedCoins === 'short';
    const marks = scopedCoins === 'marks', alerts = scopedCoins === 'alerts';
    const prefix = alerts ? 'viewerAlertIndex' : marks ? 'viewerMarksIndex' : short ? 'shortSearchIndex' : recent ? 'scopedRecentIndex' : scopedCoins ? 'scopedCoinsIndex' : 'listenerSearchIndex';
    const other = this.listenerSearchIndexPromise || this.scopedCoinsIndexPromise || this.scopedRecentIndexPromise || this.shortSearchIndexPromise || this.viewerAlertIndexPromise || this.viewerMarksIndexPromise;
    if (this[prefix + 'Promise']) return this[prefix + 'Promise'];
    if (other) return other.then(() => this.initializeListenerSearchIndex(pool,scopedCoins));
    const indexName = alerts ? 'listeners_viewer_alerts_idx' : marks ? 'listeners_viewer_marks_idx' : short ? 'listeners_search_character_idx' : recent ? SCOPED_RECENT_INDEX_NAME : scopedCoins ? SCOPED_COINS_INDEX_NAME : LISTENER_SEARCH_INDEX_NAME;
    const table = scopedCoins && !short && !marks && !alerts ? 'listener_stream_stats' : 'listeners';
    const definition = alerts ? 'ON listeners (user_id) INCLUDE (needs_attention, welcome_notice) WHERE needs_attention OR welcome_notice'
      : marks ? 'ON listeners (user_id) INCLUDE (good_impression, gift_excluded) WHERE good_impression OR gift_excluded'
      : short ? `ON listeners USING GIN (${searchCharactersSql(listenerSearchTextSql())})`
      : recent ? "ON listener_stream_stats (stream_username, last_seen_at DESC, user_id) WHERE LOWER(user_id) <> 'unknown'" : scopedCoins
      // INCLUDE the source column too: expression predicates otherwise prevent an index-only plan.
      ? 'ON listener_stream_stats (LOWER(stream_username), user_id) INCLUDE (stream_username, gift_coins, last_seen_at)'
      : `ON listeners USING GIN ((${listenerSearchTextSql()}) gin_trgm_ops)`;
    this[prefix + 'Ready'] = false;
    this[prefix + 'Error'] = '';
    this[prefix + 'Stage'] = 'checking';
    this[prefix + 'FailedStage'] = '';
    this.listenerSearchIndexTarget = alerts ? 'viewer-alerts' : marks ? 'viewer-marks' : short ? 'short-text' : recent ? 'scoped-recent' : scopedCoins ? 'scoped-coins' : 'search';
    const failed = code => {
      this[prefix + 'Ready'] = false;
      this[prefix + 'Error'] = code;
      this[prefix + 'FailedStage'] = this[prefix + 'Stage'];
      this[prefix + 'Stage'] = 'failed';
      return false;
    };
    this[prefix + 'Promise'] = (async () => {
      let client;
      try {
        client = await pool.connect();
        const deadline = Date.now() + (short ? SHORT_SEARCH_INDEX_BUDGET_MS : LISTENER_SEARCH_INDEX_BUDGET_MS);
        const remainingBudget = () => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw Object.assign(new Error('Index attempt timed out'), {code:'57014'});
          return remaining;
        };
        // Override the general pool's 35s driver timeout on this session only.
        const execute = (text, values) => client.query({text, values, query_timeout:remainingBudget() + 1000});
        await execute("SET statement_timeout = '600s'");
        // Concurrent validation may need to outlive a long-running ledger snapshot.
        await execute(alerts ? "SET lock_timeout = '180s'" : "SET lock_timeout = '30s'");
        const query = async (sql, args) => {
          await execute("SELECT set_config('statement_timeout', $1, false)", [`${remainingBudget()}ms`]);
          return execute(sql, args);
        };
        const validity = () => query(`SELECT indisvalid FROM pg_index
          WHERE indexrelid = to_regclass($1) AND indrelid = '${table}'::regclass`, [indexName]);
        const backend = await query('SELECT pg_backend_pid() AS pid');
        const pid = Number(backend.rows[0]?.pid);
        if (!Number.isSafeInteger(pid) || pid <= 0) return failed('INDEX_PID_UNAVAILABLE');
        this.listenerSearchIndexBackendPid = pid;
        this.listenerSearchIndexBackendPool = pool;
        let index = await validity();
        if (!index.rows[0]?.indisvalid) {
          const lock = await query('SELECT pg_try_advisory_lock(hashtext($1), 20261116) AS acquired', [LISTENER_SEARCH_INDEX_NAME]);
          if (!lock.rows[0]?.acquired) {
            return failed('BUILD_BUSY');
          }
          index = await validity();
          if (index.rows[0] && !index.rows[0].indisvalid) {
            this[prefix + 'Stage'] = 'dropping-invalid';
            await query(`DROP INDEX CONCURRENTLY IF EXISTS ${indexName}`);
          }
          if (!index.rows[0]?.indisvalid) {
            this[prefix + 'Stage'] = 'building';
            await query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexName} ${definition}`);
            this[prefix + 'Stage'] = 'verifying';
            index = await validity();
          }
        }
        this[prefix + 'Ready'] = Boolean(index.rows[0]?.indisvalid);
        if (!this[prefix + 'Ready']) return failed('INDEX_NOT_VALID');
        this[prefix + 'Stage'] = 'ready';
        return true;
      } catch (error) {
        return failed(String(error.code || 'INDEX_ERROR').slice(0, 40));
      } finally {
        this.listenerSearchIndexBackendPid = null;
        this.listenerSearchIndexBackendPool = null;
        // Discard this maintenance session: its timeouts and advisory lock must
        // never leak into a pooled LIVE query, including after a failed build.
        client?.release(true);
      }
    })().finally(() => { this[prefix + 'Promise'] = null; });
    return this[prefix + 'Promise'];
  }

  async listenerSearchIndexProgress() {
    const stage = () => this.listenerSearchIndexTarget === 'viewer-alerts' ? this.viewerAlertIndexStage : this.listenerSearchIndexTarget === 'viewer-marks' ? this.viewerMarksIndexStage : this.listenerSearchIndexTarget === 'short-text' ? this.shortSearchIndexStage : this.listenerSearchIndexTarget === 'scoped-recent' ? this.scopedRecentIndexStage : this.listenerSearchIndexTarget === 'scoped-coins' ? this.scopedCoinsIndexStage : this.listenerSearchIndexStage;
    const pending = () => this.listenerSearchIndexPromise || this.scopedCoinsIndexPromise || this.scopedRecentIndexPromise || this.shortSearchIndexPromise || this.viewerAlertIndexPromise || this.viewerMarksIndexPromise;
    const empty = () => ({phase:'', blocksDoneTotal:{done:0,total:0}, tuplesDoneTotal:{done:0,total:0},
      waitEventType:'', waitEvent:'', indexStage:stage(), indexTarget:this.listenerSearchIndexTarget});
    const pool = this.pool;
    const pid = this.listenerSearchIndexBackendPid;
    if (!this.ready || !pool || pool !== this.listenerSearchIndexBackendPool
      || !pending() || !Number.isSafeInteger(pid) || pid <= 0) return empty();
    try {
      const result = await pool.query({
        text:`SELECT p.phase, p.blocks_done, p.blocks_total, p.tuples_done, p.tuples_total,
          a.wait_event_type, a.wait_event
          FROM pg_stat_activity a LEFT JOIN pg_stat_progress_create_index p ON p.pid = a.pid
          WHERE a.pid = $1`,
        values:[pid], query_timeout:5000
      });
      if (!this.ready || this.pool !== pool || this.listenerSearchIndexBackendPid !== pid
        || this.listenerSearchIndexBackendPool !== pool || !pending()) return empty();
      const row = result.rows[0] || {};
      const text = value => typeof value === 'string' ? value.slice(0, 128) : '';
      const count = value => {
        const number = Number(value);
        return Number.isFinite(number) && number >= 0 ? Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER) : 0;
      };
      return {phase:text(row.phase), blocksDoneTotal:{done:count(row.blocks_done),total:count(row.blocks_total)},
        tuplesDoneTotal:{done:count(row.tuples_done),total:count(row.tuples_total)},
        waitEventType:text(row.wait_event_type), waitEvent:text(row.wait_event), indexStage:stage(), indexTarget:this.listenerSearchIndexTarget};
    } catch {
      return empty();
    }
  }

  rememberError(error, { unavailable = false } = {}) {
    this.lastError = shortError(error);
    if (unavailable || /ECONN|ETIMEDOUT|connection terminated|connection closed|socket hang up/i.test(this.lastError)) {
      this.ready = false;
    }
  }

  status() {
    return {
      configured: Boolean(this.connectionString),
      ready: this.ready,
      inboxRecovery: this.inboxRecovery,
      commentRetention: { ...this.commentRetention, pendingUsers: this.commentRetentionQueue.size, schedule: "12:00 Asia/Tokyo", catchUp: false, stopAt: "12:15 Asia/Tokyo" },
      recoveryPolicy: "probe-existing-pools-v1",
      diagnosticsPolicy: "metadata-only-no-db-poll-v1",
      eventLockPolicy: "listener-alias-stats-v1",
      stampSyncPolicy: "serialized-delta-readonly-refresh-v1",
      eventWriteStats: this.eventWriteStats,
      firstVisitHistoryStats: this.firstVisitHistoryStats,
      pools: Object.fromEntries([['general',this.pool],['visits',this.visitPool],['writer',this.writePool],['inbox',this.inboxPool],['ranking',this.rankPool]].map(([name,pool])=>[name,{total:pool?.totalCount||0,idle:pool?.idleCount||0,waiting:pool?.waitingCount||0}])),
      listenerSearchPolicy: "literal-nfkc-stable-membership-v2",
      listenerScopeIndexReady: this.listenerScopeIndexReady,
      listenerSearchIndexReady: this.listenerSearchIndexReady,
      listenerSearchIndexError: this.listenerSearchIndexError,
      listenerSearchIndexPending: Boolean(this.listenerSearchIndexPromise),
      listenerSearchIndexBudgetMs: LISTENER_SEARCH_INDEX_BUDGET_MS,
      listenerSearchIndexStage: this.listenerSearchIndexStage,
      listenerSearchIndexFailedStage: this.listenerSearchIndexFailedStage,
      listenerSearchIndexRetryPending: Boolean(this.listenerSearchIndexRetryTimer),
      scopedCoinsIndexReady: this.scopedCoinsIndexReady,
      scopedCoinsIndexError: this.scopedCoinsIndexError,
      scopedCoinsIndexPending: Boolean(this.scopedCoinsIndexPromise),
      scopedCoinsIndexStage: this.scopedCoinsIndexStage,
      scopedCoinsIndexFailedStage: this.scopedCoinsIndexFailedStage,
      lastError: this.lastError
    };
  }

  async saveSession(session, { autoResume = true } = {}) {
    if (!this.ready) return false;
    try {
      await this.pool.query(`
        INSERT INTO live_sessions (
          id, stream_username, display_name, provider, status, auto_resume,
          room_id, started_at, connected_at, stopped_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT (id) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          provider = EXCLUDED.provider,
          status = EXCLUDED.status,
          auto_resume = EXCLUDED.auto_resume,
          room_id = CASE
            WHEN EXCLUDED.room_id <> '' THEN EXCLUDED.room_id
            ELSE live_sessions.room_id
          END,
          connected_at = EXCLUDED.connected_at,
          stopped_at = EXCLUDED.stopped_at,
          updated_at = NOW()
      `, [
        session.id,
        session.username,
        session.displayName || session.username,
        session.provider || "legacy",
        session.status,
        Boolean(autoResume && !session.stoppedAt),
        String(session.roomId || ""),
        new Date(session.startedAt),
        session.connectedAt ? new Date(session.connectedAt) : null,
        session.stoppedAt ? new Date(session.stoppedAt) : null
      ]);
      return true;
    } catch (error) {
      this.rememberError(error);
      return false;
    }
  }

  // A small append-only inbox is committed before the PC discards its copy.
  // Expensive listener/statistics work is deliberately not part of this ACK.
  async stageEvents(session, events) {
    if (!this.ready) return false;
    if (!events.length) return true;
    const sessionData = { id: session.id, username: session.username, startedAt: session.startedAt,
      roomId: session.roomId || "", provider: session.provider || "collector" };
    try {
      await (this.inboxPool || this.pool).query(`
        INSERT INTO live_event_inbox (event_key, session_data, event_data)
        SELECT item->>'key', $1::jsonb, item->'event'
        FROM jsonb_array_elements($2::jsonb) item
        ON CONFLICT (event_key) DO NOTHING
      `, [JSON.stringify(sessionData), JSON.stringify(events.map(event => ({
        key: `${session.id}:${event.id}`, event
      })))]);
      return true;
    } catch (error) {
      this.rememberError(error);
      return false;
    }
  }

  async pendingInbox(limit = 100, excludedSessionIds = []) {
    if (!this.ready) return [];
    const result = await this.pool.query(`
      SELECT session_data, event_data FROM live_event_inbox
      WHERE NOT (session_data->>'id' = ANY($2::text[]))
      ORDER BY received_at, event_key LIMIT $1
    `, [Math.min(1000, Math.max(1, limit)), excludedSessionIds]);
    return result.rows.map(row => ({ session: row.session_data, event: row.event_data }));
  }

  async recoverInbox(excludedSessionIds = []) {
    // Replays persistence only. Never replay SSE, slots, stamps or printing.
    // Active sessions already own their queued items and are excluded.
    try {
      const pending = await this.pendingInbox(100, excludedSessionIds);
      const ensured = new Set();
      for (const { session, event } of pending) {
        if (!ensured.has(session.id)) {
          await this.pool.query(`
            INSERT INTO live_sessions (id, stream_username, started_at, status, auto_resume)
            VALUES ($1, $2, $3, 'stopped', FALSE) ON CONFLICT (id) DO NOTHING
          `, [session.id, session.username, new Date(session.startedAt)]);
          ensured.add(session.id);
        }
        if (!await this.recordEvent(session, event)) {
          this.inboxRecovery.lastCheckedAt = Date.now();
          this.inboxRecovery.lastError = this.lastError || "Inbox replay is waiting for persistence";
          return;
        }
        this.inboxRecovery.recovered += 1;
      }
      this.inboxRecovery.lastCheckedAt = Date.now();
      this.inboxRecovery.lastError = "";
    } catch (error) {
      this.inboxRecovery.lastError = String(error?.message || error).slice(0, 200);
    }
  }

  async recordEvent(session, event) {
    if (!this.ready || !event?.type || !event?.id) return false;
    // An identity-less TikFinity member notification is a transport event, not
    // a listener. Treat it as consumed so it is not retried into the database.
    if (isAnonymousListenerIdentity(event)) return true;
    if (event.type === 'room_user_visit') return this.recordRoomUserVisit(session,event);
    if (event.type === 'room_user_stay') return this.recordRoomUserStay(session,event);
    let phase = "identity";
    let phaseAt = Date.now();
    try {
      event.userId = await this.resolveListenerId(event.userId, event.uniqueId);
      this.eventWriteStats.identityMaxMs = Math.max(this.eventWriteStats.identityMaxMs,Date.now()-phaseAt);
      phase = "write";
      phaseAt = Date.now();
      const payload = event.payload && typeof event.payload === "object" ? { ...event.payload } : {};
      if (event.giftImageUrl) payload.giftImageUrl = String(event.giftImageUrl).slice(0, 2000);
      for (const field of ["collectorReceivedAt", "collectorQueuedAt", "serverReceivedAt", "durableAt", "persistenceStartedAt"]) {
        const value = Number(event[field]);
        if (Number.isFinite(value) && value > 0) payload[field] = value;
      }
      const profile = listenerProfileFromEvent(event);
      await (this.writePool || this.pool).query(`
        WITH inserted AS (
          INSERT INTO live_events (
            event_key, session_id, stream_username, event_type, event_at,
            user_id, unique_id, nickname, avatar_url, comment_text, gift_id, gift_name,
            item_count, diamonds, source, is_heart_me, payload
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb)
          ON CONFLICT (event_key) DO NOTHING
          RETURNING *
        ), consumed_inbox AS (
          DELETE FROM live_event_inbox WHERE event_key = $1
        ), upsert_listener AS (
          INSERT INTO listeners (
            user_id, latest_unique_id, latest_nickname, avatar_url,
            first_seen_at, last_seen_at, host_follow_status, host_follow_status_updated_at,
            profile_follower_count, profile_following_count, profile_counts_updated_at, updated_at
          )
          SELECT user_id, unique_id, nickname, avatar_url, event_at, event_at,
            COALESCE($18::text, 'unknown'), $19::timestamptz,
            $20::bigint, $21::bigint, $22::timestamptz, NOW()
          FROM inserted WHERE user_id <> ''
          ON CONFLICT (user_id) DO UPDATE SET
            latest_unique_id = CASE WHEN EXCLUDED.latest_unique_id <> '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
            latest_nickname = CASE WHEN EXCLUDED.latest_nickname <> '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
            avatar_url = CASE WHEN EXCLUDED.avatar_url <> '' THEN EXCLUDED.avatar_url ELSE listeners.avatar_url END,
            first_seen_at = LEAST(listeners.first_seen_at, EXCLUDED.first_seen_at),
            last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
            host_follow_status = CASE
              WHEN EXCLUDED.host_follow_status_updated_at IS NOT NULL
                AND (listeners.host_follow_status_updated_at IS NULL OR EXCLUDED.host_follow_status_updated_at >= listeners.host_follow_status_updated_at)
              THEN EXCLUDED.host_follow_status ELSE listeners.host_follow_status END,
            host_follow_status_updated_at = GREATEST(listeners.host_follow_status_updated_at, EXCLUDED.host_follow_status_updated_at),
            profile_follower_count = CASE
              WHEN EXCLUDED.profile_counts_updated_at IS NOT NULL
                AND (listeners.profile_counts_updated_at IS NULL OR EXCLUDED.profile_counts_updated_at >= listeners.profile_counts_updated_at)
                AND EXCLUDED.profile_follower_count IS NOT NULL
              THEN EXCLUDED.profile_follower_count ELSE listeners.profile_follower_count END,
            profile_following_count = CASE
              WHEN EXCLUDED.profile_counts_updated_at IS NOT NULL
                AND (listeners.profile_counts_updated_at IS NULL OR EXCLUDED.profile_counts_updated_at >= listeners.profile_counts_updated_at)
                AND EXCLUDED.profile_following_count IS NOT NULL
              THEN EXCLUDED.profile_following_count ELSE listeners.profile_following_count END,
            profile_counts_updated_at = GREATEST(listeners.profile_counts_updated_at, EXCLUDED.profile_counts_updated_at),
            updated_at = NOW()
          RETURNING user_id
        ), upsert_alias AS (
          INSERT INTO listener_aliases (
            user_id, unique_id, nickname, first_seen_at, last_seen_at, seen_count
          )
          SELECT user_id, unique_id, nickname, event_at, event_at, 1
          FROM inserted WHERE user_id <> ''
            AND EXISTS (SELECT 1 FROM upsert_listener)
          ON CONFLICT (user_id, unique_id, nickname) DO UPDATE SET
            first_seen_at = LEAST(listener_aliases.first_seen_at, EXCLUDED.first_seen_at),
            last_seen_at = GREATEST(listener_aliases.last_seen_at, EXCLUDED.last_seen_at),
            seen_count = listener_aliases.seen_count + 1
          RETURNING user_id
        )
        INSERT INTO listener_stream_stats (
          stream_username, user_id, comment_count, gift_count, gift_coins,
          share_count, like_count, follow_count, subscribe_count, join_count,
          first_seen_at, last_seen_at, last_comment_at, last_gift_at
        )
        SELECT
          stream_username, user_id,
          CASE WHEN event_type = 'comment' THEN 1 ELSE 0 END,
          CASE WHEN event_type = 'gift' THEN item_count ELSE 0 END,
          CASE WHEN event_type = 'gift' THEN diamonds ELSE 0 END,
          CASE WHEN event_type = 'share' THEN 1 ELSE 0 END,
          CASE WHEN event_type = 'like' THEN GREATEST(item_count, 1) ELSE 0 END,
          CASE WHEN event_type = 'follow' THEN 1 ELSE 0 END,
          CASE WHEN event_type = 'subscribe' THEN 1 ELSE 0 END,
          CASE WHEN event_type = 'join' THEN 1 ELSE 0 END,
          event_at, event_at,
          CASE WHEN event_type = 'comment' THEN event_at ELSE NULL END,
          CASE WHEN event_type = 'gift' THEN event_at ELSE NULL END
        FROM inserted WHERE user_id <> ''
          AND EXISTS (SELECT 1 FROM upsert_alias)
        ON CONFLICT (stream_username, user_id) DO UPDATE SET
          comment_count = listener_stream_stats.comment_count + EXCLUDED.comment_count,
          gift_count = listener_stream_stats.gift_count + EXCLUDED.gift_count,
          gift_coins = listener_stream_stats.gift_coins + EXCLUDED.gift_coins,
          share_count = listener_stream_stats.share_count + EXCLUDED.share_count,
          like_count = listener_stream_stats.like_count + EXCLUDED.like_count,
          follow_count = listener_stream_stats.follow_count + EXCLUDED.follow_count,
          subscribe_count = listener_stream_stats.subscribe_count + EXCLUDED.subscribe_count,
          join_count = listener_stream_stats.join_count + EXCLUDED.join_count,
          first_seen_at = LEAST(listener_stream_stats.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listener_stream_stats.last_seen_at, EXCLUDED.last_seen_at),
          last_comment_at = GREATEST(listener_stream_stats.last_comment_at, EXCLUDED.last_comment_at),
          last_gift_at = GREATEST(listener_stream_stats.last_gift_at, EXCLUDED.last_gift_at)
      `, [
        `${session.id}:${event.id}`,
        session.id,
        session.username,
        event.type,
        new Date(event.at || Date.now()),
        event.userId || "",
        event.uniqueId || "",
        event.nickname || "",
        event.avatarUrl || "",
        event.text || "",
        String(event.giftId || ""),
        event.giftName || "",
        Math.max(0, Number(event.count || event.repeatCount || event.likeCount || 0)),
        Math.max(0, Number(event.diamonds || event.totalDiamonds || 0)),
        event.source || "live",
        Boolean(event.isHeartMe),
        JSON.stringify(payload),
        profile.followStatus,
        profile.followStatus ? new Date(event.at || Date.now()) : null,
        profile.followerCount,
        profile.followingCount,
        profile.hasCounts ? new Date(event.at || Date.now()) : null
      ]);
      delete event.__databaseRetryCount;
      if (event.type === "comment" && event.userId) this.commentRetentionQueue.add(String(event.userId));
      this.eventWriteStats.count += 1;
      this.eventWriteStats.writeMaxMs = Math.max(this.eventWriteStats.writeMaxMs,Date.now()-phaseAt);
      this.clearTransientError();
      return true;
    } catch (error) {
      this.eventWriteStats.failures += 1;
      this.eventWriteStats.lastFailurePhase = phase;
      const retryCount = Math.max(0, Number(event.__databaseRetryCount || 0));
      if (isRetryableDatabaseError(error) && retryCount < 3) {
        event.__databaseRetryCount = retryCount + 1;
        await delay(40 * (2 ** retryCount) + Math.floor(Math.random() * 30));
        return this.recordEvent(session, event);
      }
      delete event.__databaseRetryCount;
      this.rememberError(error);
      return false;
    }
  }

  async recordRoomUserStay(session,event) {
    const roomId=event.payload?.roomId;
    if(!roomId||(session.roomId&&session.roomId!==roomId))return false;
    try{
      await (this.writePool||this.pool).query(`
        WITH stored AS (
          INSERT INTO live_events(event_key,session_id,stream_username,event_type,event_at,user_id,source,payload)
          VALUES ($1,$2,$3,'room_user_stay',$4,$5,'roomUser',$6::jsonb)
          ON CONFLICT (event_key) DO NOTHING
        )
        DELETE FROM live_event_inbox WHERE event_key=$7
      `,[
        'roomUserStay:'+session.username.toLowerCase()+':'+event.id,
        session.id,session.username,new Date(event.at),event.userId,
        JSON.stringify(event.payload),session.id+':'+event.id,
      ]);
      this.eventWriteStats.count++;
      this.clearTransientError();
      return true;
    }catch(error){
      this.eventWriteStats.failures++;
      this.eventWriteStats.lastFailurePhase='roomUserStay';
      this.rememberError(error);
      return false;
    }
  }

  async recordRoomUserVisit(session,event) {
    const roomId=String(event.payload?.roomId || '');
    if (!roomId || (session.roomId && String(session.roomId)!==roomId)) return false;
    try {
      event.userId=await this.resolveListenerId(event.userId,event.uniqueId);
      const pool=this.writePool || this.pool;
      await pool.query(`INSERT INTO live_sessions
        (id,stream_username,room_id,started_at,status,auto_resume)
        VALUES ($1,$2,$3,$4,'live',FALSE)
        ON CONFLICT (id) DO UPDATE SET room_id=CASE WHEN COALESCE(live_sessions.room_id,'')=''
          THEN EXCLUDED.room_id ELSE live_sessions.room_id END`,
        [session.id,session.username,roomId,new Date(session.startedAt || event.at)]);
      // Include the INSERT's RETURNING row explicitly: sibling CTEs share a
      // snapshot and cannot otherwise see a visit created in this statement.
      await pool.query(`
        WITH new_visit AS (
          INSERT INTO viewer_visits
            (session_id,stream_username,user_id,nickname,first_seen_at,last_seen_at,first_source)
          SELECT $2,$3,$6,$8,$5,$5,'roomUser'
          WHERE NOT EXISTS (
            SELECT 1 FROM viewer_visits v JOIN live_sessions s ON s.id=v.session_id
            WHERE LOWER(v.stream_username)=LOWER($3) AND v.user_id=$6 AND s.room_id=$4
          )
          ON CONFLICT (session_id,user_id) DO NOTHING RETURNING *
        ), visit_total AS (
          SELECT COUNT(DISTINCT live_key)::bigint AS visits FROM (
            SELECT COALESCE(NULLIF(s.room_id,''),v.session_id::text) AS live_key
            FROM viewer_visits v JOIN live_sessions s ON s.id=v.session_id
            WHERE LOWER(v.stream_username)=LOWER($3) AND v.user_id=$6
            UNION SELECT $4 FROM new_visit
          ) all_visits
        ), profile AS (
          INSERT INTO listeners(user_id,latest_unique_id,latest_nickname,avatar_url,
            first_seen_at,last_seen_at,updated_at)
          SELECT user_id,$7,nickname,$9,first_seen_at,last_seen_at,NOW() FROM new_visit
          ON CONFLICT (user_id) DO UPDATE SET
            latest_unique_id=CASE WHEN EXCLUDED.latest_unique_id<>'' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
            latest_nickname=CASE WHEN EXCLUDED.latest_nickname<>'' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
            avatar_url=CASE WHEN EXCLUDED.avatar_url<>'' THEN EXCLUDED.avatar_url ELSE listeners.avatar_url END,
            first_seen_at=LEAST(listeners.first_seen_at,EXCLUDED.first_seen_at),
            last_seen_at=GREATEST(listeners.last_seen_at,EXCLUDED.last_seen_at),updated_at=NOW()
          RETURNING user_id
        ), aliases AS (
          INSERT INTO listener_aliases(user_id,unique_id,nickname,first_seen_at,last_seen_at,seen_count)
          SELECT user_id,$7,nickname,first_seen_at,last_seen_at,1 FROM new_visit
          WHERE EXISTS (SELECT 1 FROM profile)
          ON CONFLICT (user_id,unique_id,nickname) DO UPDATE SET
            last_seen_at=GREATEST(listener_aliases.last_seen_at,EXCLUDED.last_seen_at),
            seen_count=listener_aliases.seen_count+1 RETURNING user_id
        ), stats AS (
          INSERT INTO listener_stream_stats(stream_username,user_id,visit_count,first_seen_at,last_seen_at)
          SELECT $3,v.user_id,t.visits,v.first_seen_at,v.last_seen_at FROM new_visit v CROSS JOIN visit_total t
          WHERE EXISTS (SELECT 1 FROM aliases)
          ON CONFLICT (stream_username,user_id) DO UPDATE SET
            visit_count=GREATEST(listener_stream_stats.visit_count,EXCLUDED.visit_count),
            first_seen_at=LEAST(listener_stream_stats.first_seen_at,EXCLUDED.first_seen_at),
            last_seen_at=GREATEST(listener_stream_stats.last_seen_at,EXCLUDED.last_seen_at)
          RETURNING user_id
        ), stored AS (
          INSERT INTO live_events(event_key,session_id,stream_username,event_type,event_at,
            user_id,unique_id,nickname,avatar_url,source,payload)
          SELECT $1,$2,$3,'room_user_visit',$5,$6,$7,$8,$9,'roomUser',$10::jsonb
          FROM new_visit WHERE EXISTS (SELECT 1 FROM stats)
          ON CONFLICT (event_key) DO NOTHING RETURNING event_key
        )
        DELETE FROM live_event_inbox WHERE event_key=$11
      `,[
        'roomUser:'+session.username.toLowerCase()+':'+roomId+':'+event.userId,
        session.id,session.username,roomId,new Date(event.at),event.userId,
        event.uniqueId || '',event.nickname || '',event.avatarUrl || '',
        JSON.stringify({...event.payload,detectedAt:event.at}),session.id+':'+event.id,
      ]);
      this.eventWriteStats.count++;
      this.clearTransientError();
      return true;
    } catch(error) {
      this.eventWriteStats.failures++;
      this.eventWriteStats.lastFailurePhase='roomUserVisit';
      this.rememberError(error);
      return false;
    }
  }

  async resolveListenerId(rawUserId, rawUniqueId) {
    const userId = String(rawUserId || "").trim();
    const uniqueId = String(rawUniqueId || "").trim();
    if (!this.ready || !/^\d{5,}$/.test(userId) || !uniqueId) return userId;
    const identityKey = `${userId}\u0000${uniqueId.toLowerCase()}`;
    if (this.listenerIdentityCache.has(identityKey)) return userId;
    const match = await (this.writePool || this.pool).query(`
      SELECT user_id FROM listeners
      WHERE user_id <> $1
        AND (LOWER(latest_unique_id) = LOWER($2) OR user_id = $3)
      ORDER BY CASE WHEN user_id = $3 THEN 0 ELSE 1 END, last_seen_at DESC
      LIMIT 1
    `, [userId, uniqueId, `username:${uniqueId.toLowerCase()}`]);
    const sourceId = String(match.rows[0]?.user_id || "");
    if (sourceId && sourceId !== userId) {
      const mergeKey = `${sourceId}->${userId}`;
      let mergePromise = this.listenerMergePromises.get(mergeKey);
      if (!mergePromise) {
        mergePromise = this.mergeListenerRecords(sourceId, userId)
          .finally(() => this.listenerMergePromises.delete(mergeKey));
        this.listenerMergePromises.set(mergeKey, mergePromise);
      }
      await mergePromise;
    }
    this.listenerIdentityCache.set(identityKey, true);
    if (this.listenerIdentityCache.size > LISTENER_IDENTITY_CACHE_MAX) {
      const oldestKey = this.listenerIdentityCache.keys().next().value;
      if (oldestKey !== undefined) this.listenerIdentityCache.delete(oldestKey);
    }
    return userId;
  }

  clearTransientError() {
    if (isRetryableDatabaseMessage(this.lastError)) this.lastError = "";
  }

  async mergeListenerRecords(sourceId, targetId) {
    if (!this.ready || !sourceId || !targetId || sourceId === targetId) return false;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        INSERT INTO listeners (
          user_id, latest_unique_id, latest_nickname, avatar_url, avatar_data, avatar_mime,
          first_seen_at, last_seen_at, is_super_fan, is_super_lurker, is_blocked, notes, tags,
          host_follow_status, host_follow_status_updated_at,
          profile_follower_count, profile_following_count, profile_counts_updated_at,
          manually_updated_at, created_at, updated_at
        )
        SELECT $2, latest_unique_id, latest_nickname, avatar_url, avatar_data, avatar_mime,
          first_seen_at, last_seen_at, is_super_fan, is_super_lurker, is_blocked, notes, tags,
          host_follow_status, host_follow_status_updated_at,
          profile_follower_count, profile_following_count, profile_counts_updated_at,
          manually_updated_at, created_at, NOW()
        FROM listeners WHERE user_id = $1
        ON CONFLICT (user_id) DO UPDATE SET
          latest_unique_id = CASE WHEN listeners.latest_unique_id = '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
          latest_nickname = CASE WHEN listeners.latest_nickname = '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
          avatar_url = CASE WHEN listeners.avatar_url = '' THEN EXCLUDED.avatar_url ELSE listeners.avatar_url END,
          avatar_data = COALESCE(listeners.avatar_data, EXCLUDED.avatar_data),
          avatar_mime = CASE WHEN listeners.avatar_mime = '' THEN EXCLUDED.avatar_mime ELSE listeners.avatar_mime END,
          first_seen_at = LEAST(listeners.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
          is_super_fan = listeners.is_super_fan OR EXCLUDED.is_super_fan,
          is_super_lurker = listeners.is_super_lurker OR EXCLUDED.is_super_lurker,
          is_blocked = listeners.is_blocked OR EXCLUDED.is_blocked,
          host_follow_status = CASE
            WHEN EXCLUDED.host_follow_status_updated_at IS NOT NULL
              AND (listeners.host_follow_status_updated_at IS NULL OR EXCLUDED.host_follow_status_updated_at > listeners.host_follow_status_updated_at)
            THEN EXCLUDED.host_follow_status ELSE listeners.host_follow_status END,
          host_follow_status_updated_at = GREATEST(listeners.host_follow_status_updated_at, EXCLUDED.host_follow_status_updated_at),
          profile_follower_count = CASE
            WHEN EXCLUDED.profile_counts_updated_at IS NOT NULL
              AND (listeners.profile_counts_updated_at IS NULL OR EXCLUDED.profile_counts_updated_at > listeners.profile_counts_updated_at)
            THEN EXCLUDED.profile_follower_count ELSE listeners.profile_follower_count END,
          profile_following_count = CASE
            WHEN EXCLUDED.profile_counts_updated_at IS NOT NULL
              AND (listeners.profile_counts_updated_at IS NULL OR EXCLUDED.profile_counts_updated_at > listeners.profile_counts_updated_at)
            THEN EXCLUDED.profile_following_count ELSE listeners.profile_following_count END,
          profile_counts_updated_at = GREATEST(listeners.profile_counts_updated_at, EXCLUDED.profile_counts_updated_at),
          notes = CASE WHEN listeners.notes = '' THEN EXCLUDED.notes ELSE listeners.notes END,
          tags = CASE WHEN jsonb_array_length(listeners.tags) = 0 THEN EXCLUDED.tags ELSE listeners.tags END,
          updated_at = NOW()
      `, [sourceId, targetId]);
      await client.query(`
        INSERT INTO listener_stream_stats (
          stream_username, user_id, visit_count, comment_count, gift_count, gift_coins,
          share_count, like_count, follow_count, subscribe_count, join_count,
          first_seen_at, last_seen_at, last_comment_at, last_gift_at
        )
        SELECT stream_username, $2, visit_count, comment_count, gift_count, gift_coins,
          share_count, like_count, follow_count, subscribe_count, join_count,
          first_seen_at, last_seen_at, last_comment_at, last_gift_at
        FROM listener_stream_stats WHERE user_id = $1
        ON CONFLICT (stream_username, user_id) DO UPDATE SET
          visit_count = listener_stream_stats.visit_count + EXCLUDED.visit_count,
          comment_count = listener_stream_stats.comment_count + EXCLUDED.comment_count,
          gift_count = listener_stream_stats.gift_count + EXCLUDED.gift_count,
          gift_coins = listener_stream_stats.gift_coins + EXCLUDED.gift_coins,
          share_count = listener_stream_stats.share_count + EXCLUDED.share_count,
          like_count = listener_stream_stats.like_count + EXCLUDED.like_count,
          follow_count = listener_stream_stats.follow_count + EXCLUDED.follow_count,
          subscribe_count = listener_stream_stats.subscribe_count + EXCLUDED.subscribe_count,
          join_count = listener_stream_stats.join_count + EXCLUDED.join_count,
          first_seen_at = LEAST(listener_stream_stats.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listener_stream_stats.last_seen_at, EXCLUDED.last_seen_at),
          last_comment_at = GREATEST(listener_stream_stats.last_comment_at, EXCLUDED.last_comment_at),
          last_gift_at = GREATEST(listener_stream_stats.last_gift_at, EXCLUDED.last_gift_at)
      `, [sourceId, targetId]);
      await client.query(`DELETE FROM listener_stream_stats WHERE user_id = $1`, [sourceId]);
      await client.query(`
        INSERT INTO listener_aliases (user_id, unique_id, nickname, first_seen_at, last_seen_at, seen_count)
        SELECT $2, unique_id, nickname, first_seen_at, last_seen_at, seen_count
        FROM listener_aliases WHERE user_id = $1
        ON CONFLICT (user_id, unique_id, nickname) DO UPDATE SET
          first_seen_at = LEAST(listener_aliases.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listener_aliases.last_seen_at, EXCLUDED.last_seen_at),
          seen_count = listener_aliases.seen_count + EXCLUDED.seen_count
      `, [sourceId, targetId]);
      await client.query(`DELETE FROM listener_aliases WHERE user_id = $1`, [sourceId]);
      await client.query(`UPDATE listener_stamps SET user_id = $2 WHERE user_id = $1`, [sourceId, targetId]);
      await client.query(`UPDATE receipt_prints SET user_id = $2 WHERE user_id = $1`, [sourceId, targetId]);
      await client.query(`UPDATE live_events SET user_id = $2 WHERE user_id = $1`, [sourceId, targetId]);
      await mergeGiftRewards(client, sourceId, targetId);
      await client.query(`
        INSERT INTO viewer_visits (session_id, stream_username, user_id, nickname, first_seen_at, last_seen_at, first_source)
        SELECT session_id, stream_username, $2, nickname, first_seen_at, last_seen_at, first_source
        FROM viewer_visits WHERE user_id = $1
        ON CONFLICT (session_id, user_id) DO UPDATE SET
          first_seen_at = LEAST(viewer_visits.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(viewer_visits.last_seen_at, EXCLUDED.last_seen_at),
          nickname = CASE WHEN viewer_visits.nickname = '' THEN EXCLUDED.nickname ELSE viewer_visits.nickname END
      `, [sourceId, targetId]);
      await client.query(`DELETE FROM viewer_visits WHERE user_id = $1`, [sourceId]);
      await client.query(`DELETE FROM listeners WHERE user_id = $1`, [sourceId]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      this.rememberError(error);
      return false;
    } finally {
      client.release();
    }
  }

  async recordVisitBatch(session, visits) {
    if (!this.ready || !visits.length) return new Map();
    const pool = this.visitPool || this.pool;
    const started = Date.now();
    this.visitBatchStats.batches += 1;
    this.visitBatchStats.users += visits.length;
    try {
      // Stable ordering prevents overlapping reconnect batches taking row locks in opposite order.
      await pool.query(`INSERT INTO viewer_visits
        (session_id,stream_username,user_id,nickname,first_seen_at,last_seen_at,first_source)
        SELECT $1,$2,x."userId",x.nickname,to_timestamp(x.at/1000.0),to_timestamp(x.at/1000.0),x.source
        FROM jsonb_to_recordset($3::jsonb) AS x("userId" text,nickname text,at double precision,source text)
        ORDER BY x."userId"
        ON CONFLICT (session_id,user_id) DO UPDATE SET nickname=EXCLUDED.nickname,
          last_seen_at=GREATEST(viewer_visits.last_seen_at,EXCLUDED.last_seen_at)`,
        [session.id,session.username,JSON.stringify(visits)]);
      const result = await pool.query(`SELECT v.user_id AS "userId",
        COUNT(DISTINCT COALESCE(NULLIF(s.room_id,''),v.session_id::text))::bigint AS "visitCount",
        MIN(v.first_seen_at) AS "firstVisitAt",MAX(v.last_seen_at) AS "lastVisitAt",
        MAX(v.last_seen_at) FILTER (WHERE COALESCE(NULLIF(s.room_id,''),v.session_id::text)<>$3) AS "previousVisitAt"
        FROM viewer_visits v JOIN live_sessions s ON s.id=v.session_id
        WHERE v.user_id=ANY($2::text[]) AND LOWER(v.stream_username)=LOWER($1)
        GROUP BY v.user_id`,[session.username,visits.map(v=>String(v.userId)),String(session.roomId||session.id)]);
      const rows = await this.addQuietReturnHighlights(session, result.rows);
      return new Map(rows.map(row=>[row.userId,{
        visitHistoryKnown:true,visitCount:Number(row.visitCount),
        quietReturnHighlight:row.quietReturnHighlight,
        firstVisitAt:row.firstVisitAt?new Date(row.firstVisitAt).getTime():null,
        lastVisitAt:row.lastVisitAt?new Date(row.lastVisitAt).getTime():null,
        previousVisitAt:row.previousVisitAt?new Date(row.previousVisitAt).getTime():null
      }]));
    } catch(error) {
      this.visitBatchStats.failures += 1;
      this.rememberError(error);
      return new Map();
    } finally {
      this.visitBatchStats.lastMs=Date.now()-started;
      this.visitBatchStats.maxMs=Math.max(this.visitBatchStats.maxMs,this.visitBatchStats.lastMs);
    }
  }

  async addQuietReturnHighlights(session, rows) {
    const candidates = rows.filter(row => Number(row.visitCount) === 2).map(row => String(row.userId));
    if (!candidates.length) return rows.map(row => ({ ...row, quietReturnHighlight: false }));
    // Ignore this entire LIVE, including reconnect sessions and its first comment.
    const result = await (this.visitPool || this.pool).query(`
      SELECT candidate.user_id AS "userId" FROM unnest($2::text[]) AS candidate(user_id)
      WHERE EXISTS (
        SELECT 1 FROM live_events e JOIN live_sessions s ON s.id = e.session_id
        WHERE e.user_id = candidate.user_id
          AND LOWER(e.stream_username) = LOWER($1)
          AND e.event_type IN ('comment', 'gift', 'like')
          AND COALESCE(NULLIF(s.room_id, ''), e.session_id::text) <> $3
      )
    `, [session.username, candidates, String(session.roomId || session.id)]);
    const interacted = new Set(result.rows.map(row => String(row.userId)));
    return rows.map(row => ({
      ...row,
      quietReturnHighlight: Number(row.visitCount) === 2 && !interacted.has(String(row.userId)),
    }));
  }

  async recordVisit(session, visit, options = {}) {
    const fallback = {
      visitHistoryKnown: false,
      visitCount: 0,
      quietReturnHighlight: false,
      firstVisitAt: null,
      lastVisitAt: null,
      previousVisitAt: null,
      heartMeHistoryKnown: false,
      pastHeartMeGiftCount: 0,
      lastPastHeartMeAt: null
    };
    if (!this.ready || !visit?.userId || isAnonymousListenerIdentity(visit)) return fallback;
    try {
      const at = new Date(visit.at || Date.now());
      const currentVisitKey = String(session.roomId || session.id);
      let row = options.precomputed;
      if (!row) {
      await (this.visitPool || this.pool).query(`
        INSERT INTO viewer_visits (
          session_id, stream_username, user_id, nickname,
          first_seen_at, last_seen_at, first_source
        )
        VALUES ($1, $2, $3, $4, $5, $5, $6)
        ON CONFLICT (session_id, user_id) DO UPDATE SET
          nickname = EXCLUDED.nickname,
          last_seen_at = GREATEST(viewer_visits.last_seen_at, EXCLUDED.last_seen_at)
      `, [
        session.id,
        session.username,
        String(visit.userId),
        visit.nickname || "",
        at,
        visit.source || ""
      ]);
      const result = await (this.visitPool || this.pool).query(`
        SELECT
          COUNT(DISTINCT COALESCE(NULLIF(s.room_id, ''), v.session_id::text))::bigint AS "visitCount",
          MIN(v.first_seen_at) AS "firstVisitAt",
          MAX(v.last_seen_at) AS "lastVisitAt",
          MAX(v.last_seen_at) FILTER (
            WHERE COALESCE(NULLIF(s.room_id, ''), v.session_id::text) <> $3
          ) AS "previousVisitAt"
        FROM viewer_visits v
        JOIN live_sessions s ON s.id = v.session_id
        WHERE LOWER(v.stream_username) = LOWER($1)
          AND v.user_id = $2
      `, [session.username, String(visit.userId), currentVisitKey]);
      [row] = await this.addQuietReturnHighlights(session, [{ ...result.rows[0], userId: String(visit.userId) }]);
      }
      const visitJudgment = {
        visitHistoryKnown: true,
        visitCount: Math.max(1, Number(row.visitCount || 1)),
        quietReturnHighlight: row.quietReturnHighlight === true,
        firstVisitAt: row.firstVisitAt ? new Date(row.firstVisitAt).getTime() : fallback.firstVisitAt,
        lastVisitAt: row.lastVisitAt ? new Date(row.lastVisitAt).getTime() : fallback.lastVisitAt,
        previousVisitAt: row.previousVisitAt ? new Date(row.previousVisitAt).getTime() : null,
      };
      if (typeof options.onJudgment === "function") {
        await options.onJudgment(visitJudgment);
      }
      const enrich = async () => {
      const heartMeHistoryPromise = this.heartMeHistory({
        sessionId: session.id,
        roomId: session.roomId,
        username: session.username,
        userId: String(visit.userId)
      });
      const listenerSyncPromise = this.pool.query(`
        WITH upsert_listener AS (
        INSERT INTO listeners (
          user_id, latest_unique_id, latest_nickname, avatar_url,
          first_seen_at, last_seen_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $5, NOW())
        ON CONFLICT (user_id) DO UPDATE SET
          latest_unique_id = CASE WHEN EXCLUDED.latest_unique_id <> '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
          latest_nickname = CASE WHEN EXCLUDED.latest_nickname <> '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
          avatar_url = CASE WHEN EXCLUDED.avatar_url <> '' THEN EXCLUDED.avatar_url ELSE listeners.avatar_url END,
          first_seen_at = LEAST(listeners.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
          updated_at = NOW()
        RETURNING user_id
        )
        INSERT INTO listener_stream_stats (
          stream_username, user_id, visit_count, first_seen_at, last_seen_at
        ) SELECT $6, user_id, $7, $5, $5 FROM upsert_listener
        ON CONFLICT (stream_username, user_id) DO UPDATE SET
          visit_count = GREATEST(listener_stream_stats.visit_count, EXCLUDED.visit_count),
          first_seen_at = LEAST(listener_stream_stats.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listener_stream_stats.last_seen_at, EXCLUDED.last_seen_at)
      `, [
        String(visit.userId),
        String(visit.uniqueId || "").slice(0, 120),
        visit.nickname || "",
        String(visit.avatarUrl || "").slice(0, 1000),
        at,
        session.username,
        Math.max(1, Number(row.visitCount || 1))
      ]);
      const [heartMeResult, listenerSyncResult] = await Promise.allSettled([heartMeHistoryPromise, listenerSyncPromise]);
      if (listenerSyncResult.status === "rejected") this.rememberError(listenerSyncResult.reason);
      const heartMeHistory = heartMeResult.status === "fulfilled"
        ? heartMeResult.value
        : { known: false, pastCount: 0, lastAt: null };
      return {
        ...visitJudgment,
        heartMeHistoryKnown: heartMeHistory.known,
        pastHeartMeGiftCount: heartMeHistory.pastCount,
        lastPastHeartMeAt: heartMeHistory.lastAt
      };
      };
      if (options.deferEnrichment) {
        // Do not hold up the next visit judgment for these auxiliary lookups.
        // A single shared tail bounds their database concurrency across sessions.
        this.visitEnrichmentPending += 1;
        this.visitEnrichmentTail = this.visitEnrichmentTail.then(enrich)
          .then((summary) => options.onEnriched?.(summary))
          .catch((error) => this.rememberError(error))
          .finally(() => { this.visitEnrichmentPending -= 1; });
        return visitJudgment;
      }
      return await enrich();
    } catch (error) {
      this.rememberError(error);
      return fallback;
    }
  }

  async heartMeHistory({ sessionId = "", roomId = "", username = "", userId = "" } = {}) {
    const fallback = { known: false, pastCount: 0, lastAt: null };
    if (!this.ready || !username || !userId) return fallback;
    try {
      const currentLiveKey = String(roomId || sessionId);
      const result = await this.pool.query(`
        SELECT
          COALESCE(SUM(GREATEST(e.item_count, 1)), 0)::bigint AS "pastCount",
          MAX(e.event_at) AS "lastAt"
        FROM live_events e
        JOIN live_sessions s ON s.id = e.session_id
        WHERE LOWER(e.stream_username) = LOWER($1)
          AND e.user_id = $2
          AND e.is_heart_me = TRUE
          AND COALESCE(NULLIF(s.room_id, ''), e.session_id::text) <> $3
      `, [username, userId, currentLiveKey]);
      const row = result.rows[0] || {};
      return {
        known: true,
        pastCount: Math.max(0, Number(row.pastCount || 0)),
        lastAt: row.lastAt ? new Date(row.lastAt).getTime() : null
      };
    } catch (error) {
      this.rememberError(error);
      return fallback;
    }
  }

  async priorListenerHistory({ sessionId = "", roomId = "", username = "", userId = "", uniqueId = "" } = {}) {
    const fallback = { known: false, priorVisitCount: 0, lastPriorVisitAt: null };
    const stats = this.firstVisitHistoryStats;
    stats.checks += 1;
    if (!this.ready || !username || (!userId && !uniqueId)) { stats.unknown += 1; return fallback; }
    const startedAt = Date.now();
    try {
      const currentLiveKey = String(roomId || sessionId);
      // User/type/time probes stop at the latest prior action; never aggregate a fan's entire event history.
      const result = await this.pool.query(`/* first-visit:history */
        WITH identity_ids AS (
          SELECT $2::text AS user_id WHERE $2 <> ''
          UNION
          SELECT user_id FROM listeners
          WHERE $3 <> '' AND LOWER(latest_unique_id) = LOWER($3)
          UNION
          SELECT user_id FROM listener_aliases
          WHERE $3 <> '' AND LOWER(unique_id) = LOWER($3)
        ), prior_visits AS (
          SELECT COALESCE(NULLIF(s.room_id, ''), v.session_id::text) AS live_key,
                 MAX(v.last_seen_at) AS seen_at
          FROM viewer_visits v
          JOIN live_sessions s ON s.id = v.session_id
          WHERE LOWER(v.stream_username) = LOWER($1)
            AND v.user_id IN (SELECT user_id FROM identity_ids)
            AND COALESCE(NULLIF(s.room_id, ''), v.session_id::text) <> $4
          GROUP BY live_key
        ), last_prior_actions AS (
          SELECT previous.event_at AS seen_at
          FROM identity_ids i
          CROSS JOIN (VALUES ('like'), ('comment'), ('gift')) AS kinds(event_type)
          CROSS JOIN LATERAL (
            SELECT e.event_at
            FROM live_events e
            JOIN live_sessions s ON s.id = e.session_id
            WHERE e.user_id = i.user_id AND e.event_type = kinds.event_type
              AND LOWER(e.stream_username) = LOWER($1)
              AND COALESCE(NULLIF(s.room_id, ''), e.session_id::text) <> $4
            ORDER BY e.event_at DESC LIMIT 1
          ) previous
        )
        SELECT (SELECT COUNT(*) FROM prior_visits)::bigint AS "priorVisitCount",
               EXISTS(SELECT 1 FROM last_prior_actions) AS "hasPriorInteraction",
               GREATEST((SELECT MAX(seen_at) FROM prior_visits),
                        (SELECT MAX(seen_at) FROM last_prior_actions)) AS "lastPriorVisitAt"
      `, [username, String(userId || ""), String(uniqueId || "").replace(/^@/, ""), currentLiveKey]);
      const row = result.rows[0] || {};
      return {
        known: true,
        priorVisitCount: Math.max(0, Number(row.priorVisitCount || 0)),
        hasPriorInteraction: Boolean(row.hasPriorInteraction),
        lastPriorVisitAt: row.lastPriorVisitAt ? new Date(row.lastPriorVisitAt).getTime() : null,
      };
    } catch (error) {
      stats.unknown += 1;
      stats.failures += 1;
      this.rememberError(error);
      return fallback;
    } finally {
      stats.lastMs = Date.now() - startedAt;
      stats.maxMs = Math.max(stats.maxMs, stats.lastMs);
    }
  }

  async restorableSessions(maxAgeHours = 12) {
    if (!this.ready) return [];
    const result = await this.pool.query(`
      SELECT s.id, s.stream_username AS username, s.room_id AS "roomId", s.started_at AS "startedAt",
        s.updated_at AS "lastCollectorAt",
        (SELECT MAX(e.event_at) FROM live_events e WHERE e.session_id = s.id) AS "lastCollectorEventAt"
      FROM live_sessions s
      WHERE auto_resume = TRUE
        AND status IN ('connecting', 'live', 'disconnected', 'waiting')
        AND s.updated_at >= NOW() - ($1::double precision * INTERVAL '1 hour')
      ORDER BY s.updated_at DESC
    `, [Math.max(1, Number(maxAgeHours || 12))]);
    return result.rows;
  }

  async listenerSummary({ username = "" } = {}) {
    if (!this.ready) return emptyListenerSummary();
    const result = await this.pool.query(`
      WITH profiles AS MATERIALIZED (
        SELECT user_id, is_super_fan, is_blocked,
          (avatar_data IS NOT NULL) AS has_avatar
        FROM listeners WHERE LOWER(user_id) <> 'unknown'
      ), totals AS MATERIALIZED (
        SELECT user_id,
          SUM(visit_count)::bigint AS visits,
          SUM(comment_count)::bigint AS comments,
          SUM(gift_count)::bigint AS gifts,
          SUM(gift_coins)::bigint AS coins,
          SUM(share_count)::bigint AS shares,
          MAX(last_seen_at) AS last_seen_at
        FROM listener_stream_stats
        WHERE ($1 = '' OR LOWER(stream_username) = LOWER($1))
        GROUP BY user_id
      )
      SELECT
        COUNT(*)::bigint AS listeners,
        COUNT(*) FILTER (WHERE l.is_super_fan)::bigint AS "superFans",
        COUNT(*) FILTER (WHERE l.is_blocked)::bigint AS blocked,
        COUNT(*) FILTER (WHERE l.has_avatar)::bigint AS avatars,
        COALESCE(SUM(t.visits), 0)::bigint AS visits,
        COALESCE(SUM(t.comments), 0)::bigint AS comments,
        COALESCE(SUM(t.gifts), 0)::bigint AS gifts,
        COALESCE(SUM(t.coins), 0)::bigint AS coins,
        COALESCE(SUM(t.shares), 0)::bigint AS shares,
        COUNT(*) FILTER (WHERE t.last_seen_at >= $2)::bigint AS "activeToday",
        COUNT(*) FILTER (WHERE t.visits >= 2)::bigint AS returning,
        COUNT(*) FILTER (WHERE ${lurkerSqlCondition("t")})::bigint AS lurkers
      FROM totals t JOIN profiles l ON l.user_id = t.user_id
    `, [username, rangeStart("today")]);
    return normalizeSummaryRow(result.rows[0]);
  }

  async listeners({ username = "", search = "", sort = "last_seen", direction = "desc", classification = "all", blocked = "all", attention = "all", welcome = "all", screenshot = "all", giftExperience = "all", commentExperience = "all", limit = 100, offset = 0, fresh = false } = {}) {
    if (!this.ready) return { items: [], total: 0 };
    const sortColumns = {
      last_seen: "stats_last_seen_at",
      first_seen: "stats_first_seen_at",
      visits: "visits",
      comments: "comments",
      gifts: "gifts",
      coins: "coins",
      shares: "shares",
      lurker: "lurker_score",
      name: "display_name_sort"
    };
    const orderBy = sortColumns[sort] || sortColumns.last_seen;
    const orderDirection = String(direction).toLowerCase() === "asc" ? "ASC" : "DESC";
    const boundedLimit = Math.min(250, Math.max(1, Number(limit || 100)));
    const boundedOffset = Math.max(0, Number(offset || 0));
    const query = normalizeListenerSearch(search);
    const classificationMode = normalizeListenerClassification(classification);
    const blockedMode = normalizeListenerBlockedFilter(blocked);
    const fastSortColumns = {
      last_seen: "last_seen_at",
      first_seen: "first_seen_at",
      name: "display_name_sort"
    };
    const experienceFiltered = [giftExperience, commentExperience].some(v => v === "yes" || v === "no");
    const attentionFiltered = [attention, welcome].some(value => value === "yes" || value === "no");
    const recentSearch = query && sort === 'last_seen' && orderDirection === 'DESC' && boundedOffset <= 500
      && classificationMode === 'all' && blockedMode === 'all' && !attentionFiltered && !experienceFiltered && screenshot !== 'yes';
    const fastOrderBy = screenshot !== 'yes' && !attentionFiltered && !username && !experienceFiltered && classificationMode === "all" && blockedMode === "all" ? fastSortColumns[sort] : null;
    const simple = !query && classificationMode==='all' && blockedMode==='all' &&
      !attentionFiltered && !experienceFiltered && screenshot!=='yes';
    // Retain the existing ordered index-only paths for plain browsing.
    const directory = this.directory.state==='ready' && (!query || !this.connectionString || this.reader?.status.state==='ready') && !(simple && (fastOrderBy ||
      (username && ['last_seen','coins'].includes(sort) && orderDirection==='DESC')));
    if (fastOrderBy && !directory) {
      // last_seen_at is NOT NULL; match the existing DESC index's null ordering.
      const nullOrder = fastOrderBy === 'last_seen_at' && orderDirection === 'DESC' ? '' : ' NULLS LAST';
      const matchFirst = profileCountLimit(query) === null && /[\p{L}\p{N}]{3}/u.test(query);
      const orderedPage = `ORDER BY ${fastOrderBy} ${orderDirection}${nullOrder}, last_seen_at DESC, user_id
          LIMIT $2 OFFSET $3`;
      // With a selective substring, an ordered index scan can read the entire ledger
      // waiting for enough matches. Rank narrow candidate keys before loading profiles.
      const candidateCtes = recentSearch ? recentSearchPageSql(query, false) : matchFirst ? `matches AS MATERIALIZED (
        SELECT l.user_id, l.last_seen_at, l.first_seen_at${fastOrderBy === 'display_name_sort'
          ? ", LOWER(COALESCE(NULLIF(l.latest_nickname, ''), NULLIF(l.latest_unique_id, ''), l.user_id)) AS display_name_sort" : ''}
        FROM listeners l WHERE LOWER(l.user_id) <> 'unknown' AND ${listenerSearchCondition('l', '$1', query)}
      ), visible AS MATERIALIZED (SELECT user_id FROM matches ${orderedPage}),` : '';
      // Fetch the visible page before starting the expensive all-listener
      // count. Running both together made the small production database fight
      // for I/O and delayed the rows the user was actually waiting to see.
      const fastResult = await this.pool.query(`/* ledger:page */
        WITH ${candidateCtes} page AS MATERIALIZED (
          SELECT l.user_id, l.latest_unique_id, l.latest_nickname, l.avatar_url,
            (l.avatar_data IS NOT NULL) AS avatar_cached,
            l.first_seen_at, l.last_seen_at, l.is_super_fan, l.needs_attention, l.good_impression, l.gift_excluded, l.welcome_notice, l.stamp_message_enabled, l.stamp_message, l.is_super_lurker, l.is_blocked, l.notes, l.tags,
            l.host_follow_status, l.host_follow_status_updated_at,
            l.profile_follower_count, l.profile_following_count, l.profile_counts_updated_at,
            l.manually_updated_at, l.created_at, l.updated_at,
            LOWER(COALESCE(NULLIF(l.latest_nickname, ''), NULLIF(l.latest_unique_id, ''), l.user_id)) AS display_name_sort
          FROM listeners l
          ${recentSearch || matchFirst ? 'JOIN visible v USING (user_id)' : `WHERE LOWER(l.user_id) <> 'unknown'
            AND ${listenerSearchCondition('l', '$1', query)}
            AND ${blockedSqlCondition(blockedMode, "l")}
            AND ${attention === "yes" ? "l.needs_attention = TRUE" : attention === "no" ? "l.needs_attention = FALSE" : "TRUE"}
            AND ${welcome === "yes" ? "l.welcome_notice = TRUE" : welcome === "no" ? "l.welcome_notice = FALSE" : "TRUE"}
          ${orderedPage}`}
        )
        SELECT p.*, t.*, p.user_id
        FROM page p LEFT JOIN LATERAL (
          SELECT
            SUM(visit_count)::bigint AS visits,
            SUM(comment_count)::bigint AS comments,
            SUM(gift_count)::bigint AS gifts,
            SUM(gift_coins)::bigint AS coins,
            SUM(share_count)::bigint AS shares,
            SUM(like_count)::bigint AS likes,
            SUM(follow_count)::bigint AS follows,
            MIN(s.first_seen_at) AS stats_first_seen_at,
            MAX(s.last_seen_at) AS stats_last_seen_at,
            MAX(s.last_comment_at) AS last_comment_at,
            MAX(s.last_gift_at) AS last_gift_at
          FROM listener_stream_stats s
          WHERE s.user_id = p.user_id
        ) t ON TRUE
        ORDER BY p.${fastOrderBy} ${orderDirection}${nullOrder}, p.last_seen_at DESC, p.user_id
      `, [query, boundedLimit + 1, boundedOffset]);
      return listenerPageResult(fastResult.rows, boundedLimit, boundedOffset);
    }
    const scopedSortPage = Boolean(String(username || '').trim()) && ['coins','last_seen'].includes(sort) && !query
      && classificationMode === 'all' && blockedMode === 'all' && !attentionFiltered
      && !experienceFiltered && screenshot !== 'yes';
    const options={username,search:query,sort,classification:classificationMode,
      blocked:blockedMode,attention,welcome,screenshot,giftExperience,commentExperience};
    const local=directory && screenshot!=='yes' && sort!=='name' && this.reader
      ? await this.reader.find({...options,username:username.trim(),direction:orderDirection,profileOrder:Boolean(fastOrderBy),
        ceiling:profileCountLimit(query),limit:boundedLimit+1,offset:boundedOffset}) : null;
    const filter = directory ? directoryQuery(options,orderDirection,Boolean(fastOrderBy),local)
      : listenerFilterQuery(options,false,scopedSortPage ? orderDirection : null, Boolean(recentSearch && username));
    const result = await this.pool.query(`/* ledger:page */
      ${filter.sql}, page AS MATERIALIZED (
        SELECT * FROM filtered
        ${directory ? '' : `ORDER BY ${orderBy} ${orderDirection} NULLS LAST, stats_last_seen_at DESC, user_id`}
        ${directory || scopedSortPage || recentSearch ? '' : 'LIMIT $3 OFFSET $4'}
      )
      SELECT p.*, l.latest_unique_id, l.latest_nickname, l.avatar_url,
        (l.avatar_data IS NOT NULL) AS avatar_cached,
        l.first_seen_at, l.last_seen_at, l.is_super_fan, l.needs_attention, l.good_impression, l.gift_excluded, l.welcome_notice, l.stamp_message_enabled, l.stamp_message,
        l.is_super_lurker, l.is_blocked, l.notes, l.tags,
        l.host_follow_status, l.host_follow_status_updated_at,
        l.profile_follower_count, l.profile_following_count, l.profile_counts_updated_at,
        l.manually_updated_at, l.created_at, l.updated_at
      FROM page p JOIN listeners l ON l.user_id = p.user_id
      ORDER BY p.${directory?'val':orderBy} ${orderDirection} NULLS LAST, p.${directory?'seen':'stats_last_seen_at'} DESC, p.user_id
    `, local ? filter.args : [...filter.args, boundedLimit + 1, boundedOffset]).catch(error=>{
      if (!directory || !['42P01','42703','42501'].includes(error.code)) throw error;
      this.directory={state:'failed',code:error.code};
      return null;
    });
    if (!result) return this.listeners({...options,limit:boundedLimit,offset:boundedOffset,direction});
    if (directory && result.rows.length) {
      const total=Number(result.rows[0].matched_count);
      const rows=result.rows.map(({val,seen,matched_count,...row})=>row);
      if(result.rows[0].matched_count==null)return listenerPageResult(rows,boundedLimit,boundedOffset);
      return {...listenerPageResult(rows,boundedLimit,boundedOffset),total,totalPending:false};
    }
    return listenerPageResult(result.rows, boundedLimit, boundedOffset);
  }

  openReader() {
    this.reader?.close();
    const useSsl=this.ssl ?? !/localhost|127\.0\.0\.1/i.test(this.connectionString);
    this.reader=new LedgerReader({connectionString:this.connectionString,ssl:useSsl?{rejectUnauthorized:false}:false});
  }

  async configureReader(enable) {
    if(this.directory.state!=='ready') throw Error('directory unavailable');
    const client=await this.pool.connect();
    try {
      await client.query("SET lock_timeout='1500ms'");
      // One-time offline index creation can outlast the interactive timeout.
      // This dedicated connection is destroyed in finally.
      if(enable) await client.query("SET statement_timeout='300s'");
      await client.query({text:enable?installReader:removeReader,query_timeout:enable?305000:35000});
      if(enable)this.openReader();
      else this.reader?.close();
    } finally {client.release(true);}
  }

  startDirectory(quiet,remove=false) {
    this.reader?.close();
    const progress=this.directory={state:'building',done:0,blocks:0};
    this.directoryWork=buildDirectory(this.pool,progress,quiet,remove)
      .catch(error=>{ progress.state='failed';progress.code=error.code||'paused'; })
      .finally(()=>{ this.directoryWork=null; });
  }

  invalidateListenerPageCounts() {
    this.listenerPageCountRevision++;
    this.listenerPageCounts.clear();
  }

  listenerPageCount(options = {}) {
    const filter = listenerFilterQuery(options, true);
    const cached = this.listenerPageCounts.get(filter.key);
    if (cached && cached.at > Date.now() - 60000) return cached.value;
    // Only one detached count may run, regardless of open tabs or filter changes.
    if (this.activeListenerPageCount) return {total:null, pending:true};
    if (!this.ready) return {total:null, pending:false, error:true};
    const revision = this.listenerPageCountRevision;
    const pending = (async () => {
      let value;
      try {
        const result = await this.pool.query(`/* ledger:count */ ${filter.sql}`, filter.args);
        value = {total:Number(result.rows[0]?.total || 0), pending:false};
      } catch {
        value = {total:null, pending:false, error:true};
      }
      if (revision === this.listenerPageCountRevision) {
        this.listenerPageCounts.delete(filter.key);
        this.listenerPageCounts.set(filter.key, {at:Date.now(), value});
        if (this.listenerPageCounts.size > 100) this.listenerPageCounts.delete(this.listenerPageCounts.keys().next().value);
      }
    })();
    this.activeListenerPageCount = pending;
    pending.finally(() => { if (this.activeListenerPageCount === pending) this.activeListenerPageCount = null; });
    return {total:null, pending:true};
  }

  async listenerContributionRankings({ username = "", fresh = false, waitForRefresh = true } = {}) {
    if (!this.ready) return emptyContributionRankings();
    const cacheKey = String(username || "").trim().toLowerCase() || "*";
    let cached = this.contributionRankCache.get(cacheKey);
    if (!cached) cached = await this.restoreContributionRankings(cacheKey);
    // Normal ledger pages and listener details must never launch the expensive
    // all-listener ranking query. Ranking is refreshed only by an explicit
    // contribution-sort request, where waitForRefresh remains true.
    if (!waitForRefresh) return cached || emptyContributionRankings();
    // Failed refreshes require an explicit retry, never a polling loop.
    if (!fresh && this.contributionRankJobs.get(cacheKey)?.state === "failed") return cached || emptyContributionRankings();
    if (this.contributionRankPromises.size && !this.contributionRankPromises.has(cacheKey)) return cached || emptyContributionRankings();
    if (!fresh && cached) {
      if (cached.generatedAt < Date.now() - CONTRIBUTION_RANK_CACHE_MS) {
        this.refreshListenerContributionRankings(username, cacheKey).catch(() => {});
      }
      return cached;
    }
    return this.refreshListenerContributionRankings(username, cacheKey);
  }

  async restoreContributionRankings(cacheKey) {
    if (!this.contributionRankRestorePromises.has(cacheKey)) {
      const restore = (async () => {
        const result = await (this.rankPool || this.pool).query(
          "SELECT state FROM shared_app_states WHERE state_key = $1",
          ["contribution-ranks:v2-90d:" + cacheKey]
        );
        const saved = result.rows[0]?.state;
        if (!saved || !Array.isArray(saved.entries) || !Array.isArray(saved.lifetimeOrder) || !Array.isArray(saved.recentOrder)) return null;
        const restored = {byUserId:new Map(saved.entries), lifetimeOrder:saved.lifetimeOrder, recentOrder:saved.recentOrder, generatedAt:Number(saved.generatedAt)||0};
        if (!this.contributionRankCache.has(cacheKey)) this.contributionRankCache.set(cacheKey,restored);
        return this.contributionRankCache.get(cacheKey);
      })();
      this.contributionRankRestorePromises.set(cacheKey,restore);
      restore.catch(()=>this.contributionRankRestorePromises.delete(cacheKey));
    }
    return this.contributionRankRestorePromises.get(cacheKey);
  }

  async listenerCount({ search = "", fresh = false, waitForRefresh = true } = {}) {
    if (!this.ready) return { total: 0, pending: false };
    const normalizedSearch = normalizeListenerSearch(search).toLocaleLowerCase("ja-JP");
    const cacheKey = JSON.stringify(normalizedSearch);
    const cached = this.listenerCountCache.get(cacheKey);
    if (cached && !fresh) {
      if (cached.generatedAt < Date.now() - LISTENER_COUNT_CACHE_MS) {
        this.refreshListenerCount(normalizedSearch, cacheKey).catch(() => {});
      }
      return { total: cached.total, pending: false };
    }
    if (cached && !waitForRefresh) {
      this.refreshListenerCount(normalizedSearch, cacheKey).catch(() => {});
      return { total: cached.total, pending: false };
    }
    const refresh = this.refreshListenerCount(normalizedSearch, cacheKey);
    if (!waitForRefresh) {
      refresh.catch(() => {});
      return { total: cached?.total ?? null, pending: !cached };
    }
    return refresh;
  }

  async refreshListenerCount(search, cacheKey = JSON.stringify(normalizeListenerSearch(search).toLocaleLowerCase("ja-JP"))) {
    const pending = this.listenerCountPromises.get(cacheKey);
    if (pending) return pending;
    const refresh = (async () => {
      const result = await this.pool.query(`
        SELECT COUNT(*)::bigint AS total
        FROM listeners l
        WHERE LOWER(l.user_id) <> 'unknown'
          AND ${listenerSearchCondition('l', '$1', search)}
      `, [normalizeListenerSearch(search)]);
      const value = { total: Number(result.rows[0]?.total || 0), pending: false, generatedAt: Date.now() };
      this.listenerCountCache.set(cacheKey, value);
      return value;
    })();
    this.listenerCountPromises.set(cacheKey, refresh);
    try {
      return await refresh;
    } finally {
      if (this.listenerCountPromises.get(cacheKey) === refresh) this.listenerCountPromises.delete(cacheKey);
    }
  }

  async refreshListenerContributionRankings(username, cacheKey = String(username || "").trim().toLowerCase() || "*") {
    const pending = this.contributionRankPromises.get(cacheKey);
    if (pending) return pending;
    if (this.contributionRankPromises.size) throw new Error("Another ranking refresh is running");
    const job = {state:"running",stage:"candidates",startedAt:Date.now(),finishedAt:0,scanned:0,processed:0,total:0,errorCode:""};
    this.contributionRankJobs.set(cacheKey, job);
    const rankPool = this.rankPool || this.pool;
    const abort = new AbortController();
    this.rankAbortController = abort;
    const refresh = (async () => {
      const rows = await readRankMetrics(rankPool, username, {signal:abort.signal,onProgress:update=>Object.assign(job,update)});
      if (abort.signal.aborted) throw Object.assign(new Error('Ranking cancelled'),{code:'CANCELLED'});
      const rankings = {
        ...buildContributionRankings(rows),
        generatedAt: Date.now()
      };
      job.stage = "saving";
      await rankPool.query(`/* rank:saving */
        INSERT INTO shared_app_states (state_key,state,source,updated_at)
        VALUES ($1,$2::jsonb,'contribution-ranking',NOW())
        ON CONFLICT (state_key) DO UPDATE SET state=EXCLUDED.state,updated_at=NOW()
      `,["contribution-ranks:v2-90d:" + cacheKey,JSON.stringify({entries:[...rankings.byUserId],lifetimeOrder:rankings.lifetimeOrder,recentOrder:rankings.recentOrder,generatedAt:rankings.generatedAt})]);
      this.contributionRankCache.set(cacheKey, rankings);
      Object.assign(job,{state:"succeeded",stage:"done",finishedAt:Date.now()});
      return rankings;
    })();
    this.contributionRankPromises.set(cacheKey, refresh);
    try {
      return await refresh;
    } catch (error) {
      Object.assign(job,{state:"failed",stage:error.rankStage || job.stage,finishedAt:Date.now(),errorCode:String(error.code || "CONNECTION").slice(0,30)});
      console.error("[ranking-refresh-failed]", JSON.stringify({stage:job.stage,code:job.errorCode,processed:job.processed,total:job.total}));
      throw error;
    } finally {
      if (this.rankAbortController === abort) this.rankAbortController = null;
      if (this.contributionRankPromises.get(cacheKey) === refresh) this.contributionRankPromises.delete(cacheKey);
    }
  }

  async listenerRankingStatus(username = "") {
    const key = String(username || "").trim().toLowerCase() || "*";
    const saved = this.contributionRankCache.get(key) || await this.restoreContributionRankings(key);
    return {...(this.contributionRankJobs.get(key) || {state:"idle"}),generatedAt:saved?.generatedAt || 0,
      busy: this.contributionRankPromises.size > 0 && !this.contributionRankPromises.has(key)};
  }

  async listenerContributionForIds({ username = "", userIds = [], fresh = false } = {}) {
    const rankings = await this.listenerContributionRankings({ username, fresh, waitForRefresh: false });
    return new Map(userIds.map((userId) => [String(userId), publicContributionRank(rankings.byUserId.get(String(userId)) || noContributionRank(Boolean(rankings.generatedAt)))]));
  }

  async listenerContributionPage({ username = "", search = "", sort = "contribution", classification = "all", blocked = "all", attention = "all", welcome = "all", screenshot = "all", giftExperience = "all", commentExperience = "all", limit = 100, offset = 0, fresh = false } = {}) {
    let timer;
    const refresh = this.listenerContributionRankings({ username, fresh });
    refresh.catch(() => {});
    const rankings = await Promise.race([refresh, new Promise(resolve => {
      timer = setTimeout(() => resolve({...emptyContributionRankings(), pending:true}), 1000);
    })]).finally(() => clearTimeout(timer));
    if (rankings.pending) return {items:[], total:0, rankingGeneratedAt:0, rankingPending:true};
    const normalizedSearch = String(search || "").normalize("NFKC").trim().replace(/^@/, "").toLocaleLowerCase("ja-JP");
    const order = sort === "recent_contribution" ? rankings.recentOrder : rankings.lifetimeOrder;
    const countLimit = profileCountLimit(search);
    let filteredIds = countLimit === null && normalizedSearch
      ? order.filter((userId) => rankings.byUserId.get(userId)?.searchText.includes(normalizedSearch))
      : order;
    if (countLimit && filteredIds.length) {
      const result = await this.pool.query(`SELECT user_id FROM listeners WHERE user_id = ANY($1::text[]) AND ${countLimit.column} <= $2::bigint`, [filteredIds, countLimit.max]);
      const matches = new Set(result.rows.map(row => row.user_id));
      filteredIds = filteredIds.filter(id => matches.has(id));
    }
    if (screenshot === 'yes') {
      const result=await this.pool.query(`SELECT l.user_id FROM listeners l WHERE ${screenshotListenerCondition('l')}`,[username]);
      const ids=new Set(result.rows.map(row=>String(row.user_id)));
      filteredIds=filteredIds.filter(id=>ids.has(id));
    }
    if (welcome === "yes" || welcome === "no") {
      const welcomeIds = new Set(await this.welcomeListenerIds());
      filteredIds = filteredIds.filter(id => welcome === "yes" ? welcomeIds.has(id) : !welcomeIds.has(id));
    }
    if (attention === "yes" || attention === "no") {
      const attentionIds = new Set(await this.attentionListenerIds());
      filteredIds = filteredIds.filter(id => attention === "yes" ? attentionIds.has(id) : !attentionIds.has(id));
    }
    const classificationMode = normalizeListenerClassification(classification);
    if (classificationMode !== "all") {
      const lurkerIds = await this.listenerLurkerIds({ username });
      filteredIds = filteredIds.filter((userId) => classificationMode === "lurker" ? lurkerIds.has(userId) : !lurkerIds.has(userId));
    }
    const blockedMode = normalizeListenerBlockedFilter(blocked);
    if (blockedMode !== "all") {
      const blockedIds = await this.listenerBlockedIds();
      filteredIds = filteredIds.filter((userId) => blockedMode === "blocked" ? blockedIds.has(userId) : !blockedIds.has(userId));
    }
    if ([giftExperience, commentExperience].some(v => v === "yes" || v === "no")) {
      // Ranking excludes cheap gifts; experience must instead use all gift counts.
      const result = await this.pool.query(`SELECT user_id,
        SUM(gift_count)::bigint AS gifts, SUM(comment_count)::bigint AS comments
        FROM listener_stream_stats
        WHERE ($1 = '' OR LOWER(stream_username) = LOWER($1))
        GROUP BY user_id`, [username]);
      const counts = new Map(result.rows.map(row => [String(row.user_id), row]));
      filteredIds = filteredIds.filter(id => {
        const row = counts.get(id) || {};
        return matchesExperience(giftExperience, row.gifts) && matchesExperience(commentExperience, row.comments);
      });
    }
    const boundedLimit = Math.min(250, Math.max(1, Number(limit || 100)));
    const boundedOffset = Math.max(0, Number(offset || 0));
    const pageIds = filteredIds.slice(boundedOffset, boundedOffset + boundedLimit);
    const items = await this.listenerRowsByIds(pageIds, { username });
    return {
      items: items.map((item) => ({ ...item, ...publicContributionRank(rankings.byUserId.get(item.userId)) })),
      total: filteredIds.length,
      rankingGeneratedAt: rankings.generatedAt
    };
  }

  async listenerLurkerIds({ username = "" } = {}) {
    if (!this.ready) return new Set();
    const result = await this.pool.query(`
      SELECT user_id,
        SUM(visit_count)::bigint AS visits,
        SUM(comment_count)::bigint AS comments,
        SUM(gift_coins)::bigint AS coins
      FROM listener_stream_stats
      WHERE LOWER(user_id) <> 'unknown'
        AND ($1 = '' OR LOWER(stream_username) = LOWER($1))
      GROUP BY user_id
    `, [username]);
    return new Set(result.rows.filter((row) => classifyLurker(row).isLurker).map((row) => String(row.user_id)));
  }

  async listenerBlockedIds() {
    if (!this.ready) return new Set();
    const result = await this.pool.query(`SELECT user_id FROM listeners WHERE is_blocked = TRUE`);
    return new Set(result.rows.map((row) => String(row.user_id)));
  }

  async listenerRowsByIds(userIds = [], { username = "" } = {}) {
    const ids = [...new Set(userIds.map(String).filter(Boolean))];
    if (!this.ready || !ids.length) return [];
    const result = await this.pool.query(`
      WITH totals AS (
        SELECT user_id,
          SUM(visit_count)::bigint AS visits,
          SUM(comment_count)::bigint AS comments,
          SUM(gift_count)::bigint AS gifts,
          SUM(gift_coins)::bigint AS coins,
          SUM(share_count)::bigint AS shares,
          SUM(like_count)::bigint AS likes,
          SUM(follow_count)::bigint AS follows,
          MIN(first_seen_at) AS stats_first_seen_at,
          MAX(last_seen_at) AS stats_last_seen_at,
          MAX(last_comment_at) AS last_comment_at,
          MAX(last_gift_at) AS last_gift_at
        FROM listener_stream_stats
        WHERE user_id = ANY($2::text[])
          AND ($1 = '' OR LOWER(stream_username) = LOWER($1))
        GROUP BY user_id
      )
      SELECT l.user_id, l.latest_unique_id, l.latest_nickname, l.avatar_url,
        (l.avatar_data IS NOT NULL) AS avatar_cached,
        l.first_seen_at, l.last_seen_at, l.is_super_fan, l.needs_attention, l.good_impression, l.gift_excluded, l.welcome_notice, l.stamp_message_enabled, l.stamp_message, l.is_super_lurker, l.is_blocked, l.notes, l.tags,
        l.host_follow_status, l.host_follow_status_updated_at,
        l.profile_follower_count, l.profile_following_count, l.profile_counts_updated_at,
        l.manually_updated_at, l.created_at, l.updated_at, t.*
      FROM totals t JOIN listeners l ON l.user_id = t.user_id
    `, [username, ids]);
    const rows = new Map(result.rows.map((row) => {
      const normalized = normalizeListenerRow(row);
      return [normalized.userId, normalized];
    }));
    return ids.map((userId) => rows.get(userId)).filter(Boolean);
  }

  async listenerExportRows({ username = "", search = "" } = {}) {
    if (!this.ready) return [];
    const query = normalizeListenerSearch(search);
    const result = await this.pool.query(`
      WITH totals AS (
        SELECT user_id,
          SUM(visit_count)::bigint AS visits,
          SUM(comment_count)::bigint AS comments,
          SUM(gift_count)::bigint AS gifts,
          SUM(gift_coins)::bigint AS coins,
          SUM(share_count)::bigint AS shares,
          MIN(first_seen_at) AS stats_first_seen_at,
          MAX(last_seen_at) AS stats_last_seen_at
        FROM listener_stream_stats
        WHERE ($1 = '' OR LOWER(stream_username) = LOWER($1))
        GROUP BY user_id
      )
      SELECT t.*, l.user_id, l.latest_unique_id, l.latest_nickname, l.first_seen_at, l.last_seen_at,
        l.is_super_fan, l.needs_attention, l.good_impression, l.gift_excluded, l.welcome_notice, l.stamp_message_enabled, l.stamp_message, l.is_super_lurker, l.is_blocked, l.notes, l.tags,
        l.host_follow_status, l.host_follow_status_updated_at,
        l.profile_follower_count, l.profile_following_count, l.profile_counts_updated_at
      FROM listeners l LEFT JOIN totals t ON l.user_id = t.user_id
      WHERE LOWER(l.user_id) <> 'unknown'
        AND ($1 = '' OR t.user_id IS NOT NULL)
        AND ${listenerSearchCondition('l', '$2', query)}
      ORDER BY t.stats_last_seen_at DESC NULLS LAST, l.user_id
    `, [username, query]);
    return result.rows.map(normalizeListenerRow);
  }

  async sessionExportRows(sessionId) {
    if (!this.ready) return [];
    const result = await this.pool.query(`
      SELECT event_type AS type, source, event_at AS "at", user_id AS "userId",
        unique_id AS "uniqueId", nickname, comment_text AS text,
        gift_id AS "giftId", gift_name AS "giftName", item_count AS count,
        diamonds AS coins
      FROM live_events
      WHERE session_id = $1
      ORDER BY event_at ASC, event_key ASC
    `, [sessionId]);
    return result.rows.map(normalizeEventAggregate);
  }

  async listenerTrialMetrics(options) {
    if (!this.ready) throw new Error('DBを確認できません');
    return readTrialMetrics(this.pool, options);
  }

  async listenerDetail(userId, { username = "" } = {}) {
    if (!this.ready) return null;
    const listener = await this.pool.query(`
      SELECT user_id, latest_unique_id, latest_nickname, avatar_url,
        (avatar_data IS NOT NULL) AS avatar_cached,
        first_seen_at, last_seen_at, is_super_fan, needs_attention, good_impression, gift_excluded, welcome_notice, stamp_message_enabled, stamp_message, is_super_lurker, is_blocked, notes, tags,
        host_follow_status, host_follow_status_updated_at,
        profile_follower_count, profile_following_count, profile_counts_updated_at,
        manually_updated_at, created_at, updated_at
      FROM listeners WHERE user_id = $1
    `, [userId]);
    if (!listener.rows[0]) return null;
    const [stats, aliases, gifts, stamps, prints] = await Promise.all([
      this.pool.query(`SELECT * FROM listener_stream_stats WHERE user_id = $1 AND ($2 = '' OR LOWER(stream_username) = LOWER($2)) ORDER BY last_seen_at DESC`, [userId, username]),
      this.pool.query(`SELECT unique_id AS "uniqueId", nickname, first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt", seen_count::bigint AS "seenCount" FROM listener_aliases WHERE user_id = $1 ORDER BY last_seen_at DESC LIMIT 50`, [userId]),
      this.pool.query(`SELECT gift_id AS "giftId", gift_name AS "giftName", SUM(item_count)::bigint AS count, SUM(diamonds)::bigint AS coins, MAX(event_at) AS "lastAt" FROM live_events WHERE user_id = $1 AND event_type = 'gift' AND ($2 = '' OR LOWER(stream_username) = LOWER($2)) GROUP BY gift_id, gift_name ORDER BY SUM(diamonds) DESC, SUM(item_count) DESC LIMIT 100`, [userId, username]),
      this.pool.query(`SELECT id, stamp_type AS "stampType", quantity, source, note, stamped_at AS "stampedAt" FROM listener_stamps WHERE user_id = $1 ORDER BY stamped_at DESC LIMIT 100`, [userId]),
      this.pool.query(`SELECT id, gift_name AS "giftName", item_count AS count, coins, template_id AS "templateId", printed_at AS "printedAt" FROM receipt_prints WHERE user_id = $1 ORDER BY printed_at DESC LIMIT 100`, [userId])
    ]);
    return {
      listener: normalizeListenerRow(listener.rows[0]),
      stats: stats.rows.map(normalizeStreamStatsRow),
      aliases: aliases.rows.map(normalizeDates),
      gifts: gifts.rows.map(normalizeEventAggregate),
      stamps: stamps.rows.map(normalizeDates),
      receiptPrints: prints.rows.map(normalizeDates)
    };
  }

  async maintainCommentRetention({ blocked = false, now = Date.now } = {}) {
    if (!this.commentRetentionWindow.allow(now(), blocked || !this.ready)) return;
    try {
      if (Date.now() - this.commentRetentionSeedAt > 6 * 60 * 60 * 1000) {
        const candidates = await this.pool.query(`SELECT user_id FROM listener_stream_stats
          GROUP BY user_id HAVING SUM(comment_count) > $1`, [COMMENT_BODY_LIMIT]);
        for (const row of candidates.rows) this.commentRetentionQueue.add(String(row.user_id));
        this.commentRetentionSeedAt = Date.now();
      }
      // Small batches on the existing maintenance loop, never on the receive path.
      for (const userId of [...this.commentRetentionQueue].slice(0, 2)) {
        if (!this.commentRetentionWindow.allow(now(), blocked || !this.ready)) break;
        const result = await (this.writePool || this.pool).query(`
          WITH excess AS (
            SELECT event_key FROM live_events
            WHERE user_id = $1 AND event_type = 'comment' AND NOT comment_body_pruned
            ORDER BY event_at DESC, event_key DESC
            OFFSET $2 LIMIT $3
          )
          UPDATE live_events e SET comment_text = '', payload = '{}'::jsonb, comment_body_pruned = TRUE
          FROM excess WHERE e.event_key = excess.event_key
        `, [userId, COMMENT_BODY_LIMIT, COMMENT_PRUNE_BATCH]);
        this.commentRetentionQueue.delete(userId);
        if (result.rowCount === COMMENT_PRUNE_BATCH) this.commentRetentionQueue.add(userId);
        this.commentRetention.prunedBodies += Number(result.rowCount || 0);
      }
      this.commentRetention.lastCheckedAt = Date.now();
      this.commentRetention.lastError = "";
      if (!this.commentRetentionQueue.size) this.commentRetentionWindow.finish();
    } catch (error) {
      // Retain queue entries for retry; do not interrupt ingest or reset pools.
      this.commentRetention.lastError = shortError(error);
    }
  }

  async recentListenerVisits(userId,username) {
    const history=await this.listenerHistory(userId,{username,kind:'visits',limit:5,viewer:true});
    const ordered=history.items.flatMap(day=>day.broadcasts||[])
      .sort((a,b)=>Date.parse(b.firstSeenAt)-Date.parse(a.firstSeenAt));
    const seen=new Set(),recent=[];
    for(const live of ordered){
      const key=String(live.streamUsername||'').toLowerCase()+':'+live.liveKey;
      if(seen.has(key))continue;
      seen.add(key);
      recent.push({enteredAt:live.enteredAt||null,firstSeenAt:live.firstSeenAt,
        observedStayMs:live.observedStayMs??null});
      if(recent.length===5)break;
    }
    return recent;
  }

  async listenerHistory(userId, { username = "", kind = "comments", limit = 200, offset = 0, viewer = false } = {}) {
    if (!this.ready) return { items: [], total: 0 };
    const boundedLimit = Math.min(500, Math.max(1, Number(limit || 200)));
    const boundedOffset = Math.max(0, Number(offset || 0));
    if (kind === "visits") {
      // Bound signal reads to the oldest relevant broadcast, including reconnects.
      const recentWindow=viewer?`
        AND e.event_at >= (
          SELECT COALESCE(MIN(started_at) - INTERVAL '1 day','-infinity'::timestamptz)
          FROM live_sessions
          WHERE COALESCE(NULLIF(room_id,''),id::text) IN (
            SELECT "liveKey" FROM broadcasts WHERE day IN
              (SELECT DISTINCT day FROM broadcasts ORDER BY day DESC LIMIT 5)
          )
        )`:'';
      const result = await this.pool.query(`
        WITH broadcasts AS (
          SELECT TO_CHAR(v.first_seen_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS day,
            MIN(v.first_seen_at) AS "firstSeenAt",
            MAX(v.last_seen_at) AS "lastSeenAt",
            COALESCE(NULLIF(s.room_id,''),v.session_id::text) AS "liveKey",
            v.stream_username AS "streamUsername",
            MAX(s.room_id) AS "roomId",MIN(s.started_at) AS "recordStartedAt",
            ARRAY_AGG(DISTINCT v.first_source ORDER BY v.first_source) AS sources
          FROM viewer_visits v
          JOIN live_sessions s ON s.id = v.session_id
          WHERE v.user_id = $1
            AND ($2 = '' OR LOWER(v.stream_username) = LOWER($2))
          GROUP BY TO_CHAR(v.first_seen_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD'),
            COALESCE(NULLIF(s.room_id,''),v.session_id::text),v.stream_username
        ), signals AS (
          SELECT LOWER(e.stream_username) AS stream_key,
            COALESCE(NULLIF(e.payload->>'roomId',''),NULLIF(s.room_id,''),e.session_id::text) AS live_key,
            MIN(e.event_at) FILTER (WHERE e.event_type='join') AS entered_at,
            RANGE_AGG(CASE WHEN e.event_type='room_user_stay' THEN
              INT8RANGE((e.payload->>'firstAt')::bigint,(e.payload->>'lastAt')::bigint,'[)')
            END) AS spans
          FROM live_events e JOIN live_sessions s ON s.id=e.session_id
          WHERE e.user_id=$1 AND e.event_type IN ('join','room_user_stay')
            ${recentWindow}
            AND ($2='' OR LOWER(e.stream_username)=LOWER($2))
          GROUP BY 1,2
        ), days AS (
          SELECT day,MIN("firstSeenAt") AS "firstSeenAt",MAX("lastSeenAt") AS "lastSeenAt",
            COUNT(*)::bigint AS "liveCount",
            ARRAY_AGG(DISTINCT "streamUsername" ORDER BY "streamUsername") AS "streamUsernames",
            JSONB_AGG(JSONB_BUILD_OBJECT('liveKey',"liveKey",'roomId',"roomId",
              'streamUsername',"streamUsername",'recordStartedAt',"recordStartedAt",
              'firstSeenAt',"firstSeenAt",'lastSeenAt',"lastSeenAt",'sources',sources,
              'enteredAt',signals.entered_at,
              'observedStayMs',(SELECT SUM(UPPER(span)-LOWER(span)) FROM UNNEST(signals.spans) AS span))
              ORDER BY "firstSeenAt") AS broadcasts
          FROM broadcasts LEFT JOIN signals
            ON signals.stream_key=LOWER("streamUsername") AND signals.live_key="liveKey"
          GROUP BY day
        )
        SELECT *, COUNT(*) OVER()::bigint AS "fullCount"
        FROM days
        ORDER BY day DESC
        LIMIT $3 OFFSET $4
      `, [userId, username, boundedLimit, boundedOffset]);
      return {
        items: result.rows.map((row) => ({
          ...normalizeDates(row),
          liveCount: Number(row.liveCount || 0),
          streamUsernames: Array.isArray(row.streamUsernames) ? row.streamUsernames : [],
          broadcasts: Array.isArray(row.broadcasts) ? row.broadcasts : []
        })),
        total: Number(result.rows[0]?.fullCount || 0)
      };
    }
    if(viewer){
      // Stop the user/type/time index scan early, keeping timestamp ties deterministic.
      const result=await this.pool.query(`
        SELECT * FROM (
          SELECT event_key AS id, event_at AS "at", comment_text AS text, stream_username AS "streamUsername"
          FROM live_events
          WHERE user_id=$1 AND event_type='comment' AND NOT comment_body_pruned
            AND ($2='' OR LOWER(stream_username)=LOWER($2))
          ORDER BY event_at DESC FETCH FIRST $3 ROWS WITH TIES
        ) recent ORDER BY "at" DESC, id DESC LIMIT $3
      `,[userId,username,boundedLimit]);
      return {items:result.rows.map(normalizeDates)};
    }
    const result = await this.pool.query(`
      SELECT event_key AS id, event_at AS "at", comment_text AS text,
        stream_username AS "streamUsername", COUNT(*) OVER()::bigint AS "fullCount"
      FROM live_events
      WHERE user_id = $1 AND event_type = 'comment'
        AND NOT comment_body_pruned
        AND ($2 = '' OR LOWER(stream_username) = LOWER($2))
      ORDER BY event_at DESC, event_key DESC
      LIMIT $3 OFFSET $4
    `, [userId, username, boundedLimit, boundedOffset]);
    return {
      items: result.rows.map(normalizeDates),
      total: Number(result.rows[0]?.fullCount || 0)
    };
  }

  async updateListener(userId, { isSuperFan, needsAttention, isSuperLurker, isBlocked, notes, tags, goodImpression, giftExcluded, welcomeNotice, stampMessageEnabled, stampMessage } = {}) {
    if (!this.ready) return null;
    const result = await this.pool.query(`
      UPDATE listeners SET
        is_super_fan = COALESCE($2::boolean, is_super_fan),
        needs_attention = COALESCE($3::boolean, needs_attention),
        is_super_lurker = COALESCE($4::boolean, is_super_lurker),
        is_blocked = COALESCE($5::boolean, is_blocked),
        notes = COALESCE($6::text, notes),
        tags = COALESCE($7::jsonb, tags),
        good_impression = COALESCE($8::boolean, good_impression),
        gift_excluded = COALESCE($9::boolean, gift_excluded),
        welcome_notice = COALESCE($10::boolean, welcome_notice),
        stamp_message_enabled = COALESCE($11::boolean, stamp_message_enabled),
        stamp_message = COALESCE($12::text, stamp_message),
        manually_updated_at = NOW(),
        updated_at = NOW()
      WHERE user_id = $1
      RETURNING *
    `, [
      userId,
      typeof isSuperFan === "boolean" ? isSuperFan : null,
      typeof needsAttention === "boolean" ? needsAttention : null,
      typeof isSuperLurker === "boolean" ? isSuperLurker : null,
      typeof isBlocked === "boolean" ? isBlocked : null,
      typeof notes === "string" ? notes.slice(0, 4000) : null,
      Array.isArray(tags) ? JSON.stringify(tags.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)) : null,
      typeof goodImpression === "boolean" ? goodImpression : null,
      typeof giftExcluded === "boolean" ? giftExcluded : null,
      typeof welcomeNotice === "boolean" ? welcomeNotice : null,
      typeof stampMessageEnabled === "boolean" ? stampMessageEnabled : null,
      typeof stampMessage === "string" ? stampMessage.trim().slice(0, 120) : null
    ]);
    return result.rows[0] ? normalizeListenerRow(result.rows[0]) : null;
  }

  async welcomeListenerIds() {
    const result = await this.pool.query("SELECT user_id FROM listeners WHERE welcome_notice = TRUE");
    return result.rows.map(row => row.user_id);
  }

  async stampMessageConfig() {
    if (!this.ready) throw new Error('台帳の準備中です');
    if (this.stampMessageCache?.expires > Date.now()) return this.stampMessageCache.value;
    if (this.stampMessageRequest) return this.stampMessageRequest;
    this.stampMessageRequest = (async () => {
      const [people, days] = await Promise.all([
        this.pool.query(`SELECT user_id AS "userId", is_super_fan AS "isSuperFan",
          stamp_message AS message FROM listeners
          WHERE is_super_fan = TRUE OR stamp_message_enabled = TRUE`),
        this.stampBroadcastDays?.expires > Date.now()
          ? Promise.resolve({rows:this.stampBroadcastDays.rows})
          : this.pool.query(`SELECT DISTINCT to_char(first_seen_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS day
              FROM viewer_visits WHERE stream_username = 'mentalist_k' ORDER BY day`)
      ]);
      // Collector sessions may lack connected_at; observed visits prove actual
      // broadcast dates. Cache the calendar separately from editable messages.
      if (!this.stampBroadcastDays || this.stampBroadcastDays.expires <= Date.now()) {
        this.stampBroadcastDays = {rows:days.rows, expires:Date.now() + 600000};
      }
      const value = { items: people.rows, broadcastDays: days.rows.map(row => row.day), updatedAt: Date.now() };
      this.stampMessageCache = {value, expires: Date.now() + 30000};
      return value;
    })();
    try { return await this.stampMessageRequest; } finally { this.stampMessageRequest = null; }
  }

  async attentionListenerIds() {
    const result = await this.pool.query('SELECT user_id FROM listeners WHERE needs_attention = TRUE');
    return result.rows.map(row => row.user_id);
  }

  async listenerManagementFlags({ userId = "", uniqueId = "" } = {}) {
    if (!this.ready) return { known: false, userId: "", uniqueId: "", nickname: "", avatarUrl: "", avatarCached: false, isSuperLurker: false };
    const numericId = String(userId || "").trim();
    const handle = String(uniqueId || "").replace(/^@/, "").trim();
    if ((!numericId && !handle) || isAnonymousListenerIdentity({ userId: numericId, uniqueId: handle })) {
      return { known: false, userId: "", uniqueId: "", nickname: "", avatarUrl: "", avatarCached: false, isSuperLurker: false };
    }
    const result = await this.pool.query(`
      WITH identity_ids AS (
        SELECT $1::text AS user_id WHERE $1 <> ''
        UNION
        SELECT user_id FROM listeners
        WHERE $2 <> '' AND LOWER(latest_unique_id) = LOWER($2)
        UNION
        SELECT user_id FROM listener_aliases
        WHERE $2 <> '' AND LOWER(unique_id) = LOWER($2)
      )
      SELECT user_id AS "userId", latest_unique_id AS "uniqueId", latest_nickname AS nickname,
        avatar_url AS "avatarUrl", (avatar_data IS NOT NULL) AS "avatarCached",
        is_super_lurker AS "isSuperLurker"
      FROM listeners
      WHERE user_id IN (SELECT user_id FROM identity_ids)
      ORDER BY CASE WHEN user_id = $1 THEN 0 ELSE 1 END, last_seen_at DESC
      LIMIT 1
    `, [numericId, handle]);
    const row = result.rows[0];
    return {
      known: Boolean(row),
      userId: String(row?.userId || ""),
      uniqueId: String(row?.uniqueId || ""),
      nickname: String(row?.nickname || ""),
      avatarUrl: String(row?.avatarUrl || ""),
      avatarCached: Boolean(row?.avatarCached),
      isSuperLurker: Boolean(row?.isSuperLurker),
    };
  }

  async superFanRevision() {
    if (!this.ready) return "0:0";
    const result = await this.pool.query(`
      SELECT COUNT(*)::bigint AS count,
        COALESCE(FLOOR(EXTRACT(EPOCH FROM MAX(manually_updated_at)) * 1000), 0)::bigint AS changed
      FROM listeners
      WHERE is_super_fan = TRUE
    `);
    return `${Number(result.rows[0]?.count || 0)}:${Number(result.rows[0]?.changed || 0)}`;
  }

  async superFans() {
    if (!this.ready) return [];
    const result = await this.pool.query(`
      SELECT user_id AS "userId", latest_unique_id AS "uniqueId",
        latest_nickname AS nickname, avatar_url AS "avatarUrl",
        last_seen_at AS "lastSeenAt"
      FROM listeners
      WHERE is_super_fan = TRUE
      ORDER BY last_seen_at DESC NULLS LAST, latest_nickname, latest_unique_id, user_id
    `);
    return result.rows;
  }

  async sharedStampState({ revision = -1, superFanRevision = "" } = {}) {
    if (!this.ready) return { unavailable: true };
    const [stored, currentSuperFanRevision] = await Promise.all([
      this.pool.query(`
        SELECT state, revision::bigint AS revision, source_revision::bigint AS "sourceRevision",
          super_fan_revision AS "superFanRevision", updated_at AS "updatedAt"
        FROM shared_app_states WHERE state_key = 'stamp-card'
      `),
      this.superFanRevision()
    ]);
    const row = stored.rows[0];
    if (!row) {
      return {
        unchanged: false,
        state: null,
        revision: 0,
        sourceRevision: 0,
        superFanRevision: currentSuperFanRevision,
        updatedAt: null
      };
    }
    const storedRevision = Number(row.revision || 0);
    if (storedRevision === Number(revision) && currentSuperFanRevision === String(superFanRevision || "")) {
      return {
        unchanged: true,
        revision: storedRevision,
        sourceRevision: Number(row.sourceRevision || 0),
        superFanRevision: currentSuperFanRevision,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).getTime() : null
      };
    }
    let state = row.state;
    if (row.superFanRevision !== currentSuperFanRevision) {
      // A read must never re-import stamps or overwrite a newer saved snapshot.
      const enriched = await this.enrichStampState(state, { readOnly: true });
      state = enriched.state;
    }
    return {
      unchanged: false,
      state,
      revision: storedRevision,
      sourceRevision: Number(row.sourceRevision || 0),
      superFanRevision: currentSuperFanRevision,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).getTime() : null
    };
  }

  async updateSharedStampState(state, { sourceRevision = 0, source = "count-pocket" } = {}) {
    // Serialize retries as well as newer snapshots; a timed-out HTTP caller may
    // still have an import running. A failed job must not poison the queue.
    const run = (this.stampSyncTail || Promise.resolve()).then(() =>
      this.importSharedStampState(state, { sourceRevision, source }));
    this.stampSyncTail = run.catch(() => {});
    return run;
  }

  async importSharedStampState(state, { sourceRevision = 0, source = "count-pocket" } = {}) {
    if (!this.ready || !state || typeof state !== "object") throw new Error("スタンプカードの状態が不正です");
    const current = await this.pool.query(`
      SELECT state, revision::bigint AS revision, source_revision::bigint AS "sourceRevision",
        super_fan_revision AS "superFanRevision"
      FROM shared_app_states WHERE state_key = 'stamp-card'
    `);
    const previous = current.rows[0];
    const incomingSourceRevision = Math.max(0, Number(sourceRevision || state.revision || 0));
    if (previous && incomingSourceRevision && incomingSourceRevision < Number(previous.sourceRevision || 0)) {
      return { stale: true, revision: Number(previous.revision || 0), sourceRevision: Number(previous.sourceRevision || 0) };
    }
    if (previous && incomingSourceRevision && incomingSourceRevision === Number(previous.sourceRevision || 0)) {
      return { stale: false, unchanged: true, revision: Number(previous.revision || 0), sourceRevision: incomingSourceRevision, superFanRevision: previous.superFanRevision, importedStamps: 0 };
    }
    const enriched = await this.enrichStampState(state, { previousState: previous?.state });
    const superFanRevision = await this.superFanRevision();
    const nextRevision = Math.max(Number(previous?.revision || 0) + 1, incomingSourceRevision || 1);
    await this.pool.query(`
      INSERT INTO shared_app_states (
        state_key, state, revision, source_revision, super_fan_revision, source, updated_at
      ) VALUES ('stamp-card', $1::jsonb, $2, $3, $4, $5, NOW())
      ON CONFLICT (state_key) DO UPDATE SET
        state = EXCLUDED.state,
        revision = EXCLUDED.revision,
        source_revision = GREATEST(shared_app_states.source_revision, EXCLUDED.source_revision),
        super_fan_revision = EXCLUDED.super_fan_revision,
        source = EXCLUDED.source,
        updated_at = NOW()
    `, [JSON.stringify(enriched.state), nextRevision, incomingSourceRevision, superFanRevision, String(source).slice(0, 100)]);
    return {
      stale: false,
      revision: nextRevision,
      sourceRevision: incomingSourceRevision,
      superFanRevision,
      users: enriched.users,
      importedStamps: enriched.importedStamps
    };
  }

  async enrichStampState(inputState, { previousState = null, readOnly = false } = {}) {
    const state = structuredClone(inputState || {});
    const users = Array.isArray(state.users) ? state.users.slice(0, 10000) : [];
    if (!users.length) return { state: { ...state, users: [] }, users: 0, importedStamps: 0 };

    const numericIds = [...new Set(users.map((item) => cleanNumericUserId(item.tiktokUserId || item.userId)).filter(Boolean))];
    const handles = [...new Set(users.map((item) => cleanUniqueId(item.tiktokUniqueId || item.uniqueId)).filter(Boolean).map((item) => item.toLowerCase()))];
    const existing = await this.pool.query(`
      SELECT user_id AS "userId", latest_unique_id AS "uniqueId", is_super_fan AS "isSuperFan"
      FROM listeners
      WHERE user_id = ANY($1::text[])
         OR LOWER(latest_unique_id) = ANY($2::text[])
    `, [numericIds, handles]);
    const byId = new Map(existing.rows.map((item) => [String(item.userId), item]));
    const byHandle = new Map(existing.rows.filter((item) => item.uniqueId).map((item) => [String(item.uniqueId).toLowerCase(), item]));
    const prepared = users.map((item, index) => {
      const numericId = cleanNumericUserId(item.tiktokUserId || item.userId);
      const handle = cleanUniqueId(item.tiktokUniqueId || item.uniqueId);
      const matched = (numericId && byId.get(numericId)) || (handle && byHandle.get(handle.toLowerCase()));
      const fallbackKey = String(item.id || index);
      const userId = String(matched?.userId || numericId || (handle ? `username:${handle.toLowerCase()}` : `stamp:${fallbackKey}`));
      const at = validDate(item.lastEventAt || item.updatedAt || item.createdAt || Date.now());
      return {
        item,
        userId,
        uniqueId: handle,
        nickname: String(item.name || item.nickname || handle || userId).slice(0, 250),
        at,
        isSuperFan: Boolean(matched?.isSuperFan)
      };
    });

    const previousUsers = new Map((previousState?.users || []).map((item) => [String(item.id || item.tiktokUserId || item.userId || ''), item]));
    const previousFor = (item) => previousUsers.get(String(item.id || item.tiktokUserId || item.userId || ''));
    const profileKey = (item) => JSON.stringify([
      item.tiktokUserId || item.userId, item.tiktokUniqueId || item.uniqueId,
      item.name || item.nickname, item.lastEventAt || item.updatedAt || item.createdAt
    ]);
    const changed = prepared.filter(({ item, userId }) => {
      const old = previousFor(item);
      return !old || String(old.tiktokUserId) !== userId || profileKey(old) !== profileKey({ ...item, tiktokUserId: userId });
    });
    if (!readOnly && changed.length) await this.pool.query(`
      INSERT INTO listeners (
        user_id, latest_unique_id, latest_nickname, first_seen_at, last_seen_at, notes, tags, updated_at
      )
      SELECT x.user_id, x.unique_id, x.nickname, x.at, x.at, 'count-pocket', '["スタンプカード"]'::jsonb, NOW()
      FROM jsonb_to_recordset($1::jsonb) AS x(user_id text, unique_id text, nickname text, at timestamptz)
      ON CONFLICT (user_id) DO UPDATE SET
        latest_unique_id = CASE WHEN EXCLUDED.latest_unique_id <> '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
        latest_nickname = CASE WHEN EXCLUDED.latest_nickname <> '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
        last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
        updated_at = NOW()
    `, [JSON.stringify(changed.map((item) => ({
      user_id: item.userId,
      unique_id: item.uniqueId,
      nickname: item.nickname,
      at: item.at.toISOString()
    })))]);

    const canonical = await this.pool.query(`
      SELECT user_id AS "userId", is_super_fan AS "isSuperFan"
      FROM listeners WHERE user_id = ANY($1::text[])
    `, [[...new Set(prepared.map((item) => item.userId))]]);
    const superFanById = new Map(canonical.rows.map((item) => [String(item.userId), Boolean(item.isSuperFan)]));
    const stamps = [];
    state.users = prepared.map(({ item, userId }) => {
      const normalized = {
        ...item,
        tiktokUserId: userId,
        isSuperFan: Boolean(superFanById.get(userId))
      };
      const identity = (stamp) => String(stamp.id || `${stamp.type || "standard"}:${stamp.at || stamp.stampedAt || ""}:${stamp.label || ""}`);
      const old = previousFor(item);
      const known = new Set(String(old?.tiktokUserId) === userId ? (old?.stamps || []).map(identity) : []);
      for (const stamp of (readOnly ? [] : Array.isArray(item.stamps) ? item.stamps : []).slice(0, 5000)) {
        if (known.has(identity(stamp))) continue;
        const stampIdentity = String(stamp.id || `${stamp.type || "standard"}:${stamp.at || stamp.stampedAt || ""}:${stamp.label || ""}`);
        const externalKey = `count-pocket:${userId}:${createHash("sha256").update(stampIdentity).digest("hex")}`;
        stamps.push({
          id: isUuid(stamp.id) ? String(stamp.id) : randomUUID(),
          user_id: userId,
          stamp_type: String(stamp.type || stamp.stampType || "standard").slice(0, 100),
          quantity: Math.max(1, Math.min(9999, Number(stamp.quantity || 1))),
          source: String(stamp.source || "count-pocket").slice(0, 100),
          note: String(stamp.note || stamp.label || "").slice(0, 500),
          stamped_at: validDate(stamp.at || stamp.stampedAt || item.lastEventAt || Date.now()).toISOString(),
          external_key: externalKey
        });
      }
      return normalized;
    });
    let importedStamps = 0;
    if (stamps.length) {
      await this.pool.query(`
        UPDATE listener_stamps AS saved
        SET external_key = incoming.external_key
        FROM jsonb_to_recordset($1::jsonb) AS incoming(id text, external_key text)
        WHERE saved.id = incoming.id::uuid
          AND saved.external_key = ''
      `, [JSON.stringify(stamps.map((stamp) => ({ id: stamp.id, external_key: stamp.external_key })))]);
      const inserted = await this.pool.query(`
        INSERT INTO listener_stamps (
          id, user_id, stamp_type, quantity, source, note, stamped_at, external_key
        )
        SELECT x.id::uuid, x.user_id, x.stamp_type, x.quantity, x.source, x.note, x.stamped_at, x.external_key
        FROM jsonb_to_recordset($1::jsonb) AS x(
          id text, user_id text, stamp_type text, quantity integer, source text,
          note text, stamped_at timestamptz, external_key text
        )
        ON CONFLICT DO NOTHING
      `, [JSON.stringify(stamps)]);
      importedStamps = Number(inserted.rowCount || 0);
    }
    return { state, users: state.users.length, importedStamps };
  }

  async recordReceiptPrint(input = {}) {
    if (!this.ready) throw new Error("共有データベースへ接続できていません");
    const numericId = cleanNumericUserId(input.userId);
    const uniqueId = cleanUniqueId(input.uniqueId);
    if (!numericId && !uniqueId) throw new Error("印刷履歴にユーザーIDがありません");
    const existingId = await this.listenerIdForIdentity({ userId: numericId, uniqueId });
    const userId = existingId || numericId || `username:${uniqueId.toLowerCase()}`;
    const printedAt = validDate(input.printedAt || input.at || Date.now());
    await this.pool.query(`
      INSERT INTO listeners (
        user_id, latest_unique_id, latest_nickname, first_seen_at, last_seen_at, updated_at
      ) VALUES ($1, $2, $3, $4, $4, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        latest_unique_id = CASE WHEN EXCLUDED.latest_unique_id <> '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
        latest_nickname = CASE WHEN EXCLUDED.latest_nickname <> '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
        last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
        updated_at = NOW()
    `, [userId, uniqueId, String(input.nickname || uniqueId || userId).slice(0, 250), printedAt]);
    const externalEventId = String(input.eventId || input.externalEventId || "").slice(0, 250);
    const result = await this.pool.query(`
      INSERT INTO receipt_prints (
        id, user_id, gift_id, gift_name, item_count, coins, template_id,
        printed_at, source, external_event_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (external_event_id) WHERE external_event_id <> '' DO NOTHING
      RETURNING id
    `, [
      randomUUID(), userId, String(input.giftId || "").slice(0, 120),
      String(input.giftName || "").slice(0, 250), Math.max(0, Number(input.count || input.itemCount || 0)),
      Math.max(0, Number(input.coins || 0)), String(input.templateId || "").slice(0, 120), printedAt,
      String(input.source || "receipt-app").slice(0, 100), externalEventId
    ]);
    return { recorded: Boolean(result.rows[0]), duplicate: !result.rows[0], userId };
  }

  async listenersMissingAvatars({ limit = 10, offset = 0 } = {}) {
    if (!this.ready) return [];
    const boundedLimit = Math.min(20, Math.max(1, Number(limit || 10)));
    const boundedOffset = Math.max(0, Number(offset || 0));
    const result = await this.pool.query(`
      SELECT user_id AS "userId", latest_unique_id AS "uniqueId", latest_nickname AS nickname
      FROM listeners
      WHERE avatar_url = '' AND user_id ~ '^[0-9]+$'
      ORDER BY last_seen_at DESC
      LIMIT $1 OFFSET $2
    `, [boundedLimit, boundedOffset]);
    return result.rows;
  }

  async listenerIdForIdentity({ userId = "", uniqueId = "" } = {}) {
    if (!this.ready) return "";
    const numericId = String(userId || "").trim();
    const handle = String(uniqueId || "").replace(/^@/, "").trim();
    const result = await this.pool.query(`
      SELECT user_id AS "userId"
      FROM listeners
      WHERE ($1 <> '' AND user_id = $1)
         OR ($2 <> '' AND LOWER(latest_unique_id) = LOWER($2))
      ORDER BY CASE WHEN user_id = $1 THEN 0 ELSE 1 END, last_seen_at DESC
      LIMIT 1
    `, [numericId, handle]);
    return String(result.rows[0]?.userId || "");
  }

  async updateListenerAvatar(userId, { uniqueId = "", nickname = "", avatarUrl = "" } = {}) {
    if (!this.ready || !avatarUrl) return null;
    const result = await this.pool.query(`
      UPDATE listeners SET
        latest_unique_id = CASE WHEN $2 <> '' THEN $2 ELSE latest_unique_id END,
        latest_nickname = CASE WHEN $3 <> '' THEN $3 ELSE latest_nickname END,
        avatar_url = $4,
        updated_at = NOW()
      WHERE user_id = $1
      RETURNING *
    `, [
      String(userId),
      String(uniqueId).slice(0, 120),
      String(nickname).slice(0, 250),
      String(avatarUrl).slice(0, 1000)
    ]);
    return result.rows[0] ? normalizeListenerRow(result.rows[0]) : null;
  }

  async listenerHasCachedAvatar(userId) {
    if (!this.ready) return false;
    const result = await this.pool.query(`
      SELECT avatar_data IS NOT NULL AS cached FROM listeners WHERE user_id = $1
    `, [String(userId)]);
    return Boolean(result.rows[0]?.cached);
  }

  async storeListenerAvatarData(userId, { data, mime = "image/jpeg" } = {}) {
    if (!this.ready || !Buffer.isBuffer(data) || !data.length) return false;
    const result = await this.pool.query(`
      UPDATE listeners SET avatar_data = $2, avatar_mime = $3, updated_at = NOW()
      WHERE user_id = $1 AND avatar_data IS NULL
      RETURNING user_id
    `, [String(userId), data, String(mime).slice(0, 100)]);
    return Boolean(result.rows[0]);
  }

  async avatarCompactionCandidates({ limit = 25, after = "" } = {}) {
    if (!this.ready) return [];
    const boundedLimit = Math.min(50, Math.max(1, Number(limit || 25)));
    const result = await this.pool.query(`
      SELECT user_id AS "userId", avatar_data AS data, avatar_mime AS mime
      FROM listeners
      WHERE avatar_data IS NOT NULL
        AND OCTET_LENGTH(avatar_data) > 30000
        AND ($1 = '' OR user_id > $1)
      ORDER BY user_id
      LIMIT $2
    `, [String(after || ""), boundedLimit]);
    return result.rows;
  }

  async replaceListenerAvatarData(userId, { data, mime = "image/webp" } = {}) {
    if (!this.ready || !Buffer.isBuffer(data) || !data.length) return false;
    const result = await this.pool.query(`
      UPDATE listeners SET avatar_data = $2, avatar_mime = $3, updated_at = NOW()
      WHERE user_id = $1 AND (avatar_data IS NULL OR OCTET_LENGTH(avatar_data) > OCTET_LENGTH($2::bytea))
      RETURNING user_id
    `, [String(userId), data, String(mime).slice(0, 100)]);
    return Boolean(result.rows[0]);
  }

  async listenerAvatarData(userId) {
    if (!this.ready) return null;
    const result = await this.pool.query(`
      SELECT avatar_data AS data, avatar_mime AS mime
      FROM listeners WHERE user_id = $1 AND avatar_data IS NOT NULL
    `, [String(userId)]);
    return result.rows[0] || null;
  }

  async recentListenerEvents({ username = "", since = 0, limit = 100, eventType = "" } = {}) {
    if (!this.ready) return [];
    const boundedLimit = Math.min(250, Math.max(1, Number(limit || 100)));
    const result = await this.pool.query(`
      SELECT event_key AS id, event_type AS type, event_at AS "at", user_id AS "userId",
        unique_id AS "uniqueId", nickname, avatar_url AS "avatarUrl", comment_text AS text,
        gift_id AS "giftId", gift_name AS "giftName", item_count AS count, diamonds AS coins,
        payload->>'giftImageUrl' AS "giftImageUrl",
        (payload->>'slotExcluded' = 'true') AS "slotExcluded",
        payload->>'originalComment' AS "originalComment",
        payload->>'priorVisitCount' AS "priorVisitCount",
        payload->>'lastPriorVisitAt' AS "lastPriorVisitAt",
        stream_username AS "streamUsername"
      FROM live_events
      WHERE ($1 = '' OR LOWER(stream_username) = LOWER($1))
        AND event_type <> 'room_user_stay'
        AND LOWER(user_id) <> 'unknown'
        AND ($2::bigint = 0 OR event_at > TO_TIMESTAMP($2::double precision / 1000.0))
        AND ($4::text = '' OR event_type = $4)
      ORDER BY event_at DESC LIMIT $3
    `, [username, Math.max(0, Number(since || 0)), boundedLimit, eventType === "gift" ? "gift" : ""]);
    return result.rows.map(normalizeEventAggregate);
  }

  async importListeners(items, { username = "", source = "import" } = {}) {
    if (!this.ready || !Array.isArray(items)) return { imported: 0 };
    const normalizedSource = String(source || "import").trim().toLowerCase();
    const importSuperFanStatus = normalizedSource !== "count-pocket";
    let imported = 0;
    let importedStamps = 0;
    for (const item of items.slice(0, 2000)) {
      const userId = String(item.userId || "").trim();
      if (!userId) continue;
      const at = new Date(item.lastSeenAt || item.firstSeenAt || Date.now());
      await this.pool.query(`
        INSERT INTO listeners (
          user_id, latest_unique_id, latest_nickname, avatar_url,
          first_seen_at, last_seen_at, is_super_fan, notes, tags, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
        ON CONFLICT (user_id) DO UPDATE SET
          latest_unique_id = CASE WHEN EXCLUDED.latest_unique_id <> '' THEN EXCLUDED.latest_unique_id ELSE listeners.latest_unique_id END,
          latest_nickname = CASE WHEN EXCLUDED.latest_nickname <> '' THEN EXCLUDED.latest_nickname ELSE listeners.latest_nickname END,
          avatar_url = CASE WHEN EXCLUDED.avatar_url <> '' THEN EXCLUDED.avatar_url ELSE listeners.avatar_url END,
          first_seen_at = LEAST(listeners.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = GREATEST(listeners.last_seen_at, EXCLUDED.last_seen_at),
          is_super_fan = listeners.is_super_fan OR EXCLUDED.is_super_fan,
          notes = CASE WHEN listeners.notes = '' THEN EXCLUDED.notes ELSE listeners.notes END,
          updated_at = NOW()
      `, [
        userId,
        String(item.uniqueId || item.username || "").slice(0, 120),
        String(item.nickname || item.name || item.username || userId).slice(0, 250),
        String(item.avatarUrl || "").slice(0, 1000),
        new Date(item.firstSeenAt || at),
        at,
        importSuperFanStatus && Boolean(item.isSuperFan),
        source === "import" ? "" : String(source).slice(0, 200),
        JSON.stringify(Array.isArray(item.tags) ? item.tags.slice(0, 20) : [])
      ]);
      if (username) {
        await this.pool.query(`
          INSERT INTO listener_stream_stats (
            stream_username, user_id, visit_count, comment_count, gift_count, gift_coins,
            share_count, first_seen_at, last_seen_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (stream_username, user_id) DO UPDATE SET
            visit_count = GREATEST(listener_stream_stats.visit_count, EXCLUDED.visit_count),
            comment_count = GREATEST(listener_stream_stats.comment_count, EXCLUDED.comment_count),
            gift_count = GREATEST(listener_stream_stats.gift_count, EXCLUDED.gift_count),
            gift_coins = GREATEST(listener_stream_stats.gift_coins, EXCLUDED.gift_coins),
            share_count = GREATEST(listener_stream_stats.share_count, EXCLUDED.share_count),
            first_seen_at = LEAST(listener_stream_stats.first_seen_at, EXCLUDED.first_seen_at),
            last_seen_at = GREATEST(listener_stream_stats.last_seen_at, EXCLUDED.last_seen_at)
        `, [
          username,
          userId,
          Math.max(0, Number(item.visitCount || 0)),
          Math.max(0, Number(item.commentCount || 0)),
          Math.max(0, Number(item.giftCount || item.totalGifts || 0)),
          Math.max(0, Number(item.giftCoins || item.totalCoins || 0)),
          Math.max(0, Number(item.shareCount || 0)),
          new Date(item.firstSeenAt || at),
          at
        ]);
      }
      for (const stamp of (Array.isArray(item.stamps) ? item.stamps : []).slice(0, 1000)) {
        const stampId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(stamp.id || ""))
          ? String(stamp.id)
          : randomUUID();
        const stampedAt = new Date(stamp.at || stamp.stampedAt || at);
        await this.pool.query(`
          INSERT INTO listener_stamps (
            id, user_id, stamp_type, quantity, source, note, stamped_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (id) DO NOTHING
        `, [
          stampId,
          userId,
          String(stamp.type || stamp.stampType || "standard").slice(0, 100),
          Math.max(1, Math.min(9999, Number(stamp.quantity || 1))),
          String(stamp.source || source).slice(0, 100),
          String(stamp.note || stamp.label || "").slice(0, 500),
          Number.isNaN(stampedAt.getTime()) ? at : stampedAt
        ]);
        importedStamps += 1;
      }
      imported += 1;
    }
    return { imported, importedStamps };
  }

  async clearImportedSuperFans({ source = "count-pocket", tag = "スタンプカード" } = {}) {
    if (!this.ready) return { updated: 0 };
    const result = await this.pool.query(`
      UPDATE listeners SET
        is_super_fan = FALSE,
        updated_at = NOW()
      WHERE is_super_fan = TRUE
        AND manually_updated_at IS NULL
        AND notes = $1
        AND tags @> $2::jsonb
      RETURNING user_id
    `, [
      String(source).slice(0, 200),
      JSON.stringify([String(tag).slice(0, 100)])
    ]);
    return { updated: result.rowCount || result.rows.length };
  }

  async listenerBirthday(userId) {
    if (!this.ready) throw new Error("Database unavailable");
    return (await this.pool.query('SELECT birthday, pending_birthday AS "pendingBirthday" FROM listener_birthdays WHERE user_id=$1',[userId])).rows[0] || {birthday:"",pendingBirthday:null};
  }

  async claimBirthdayCelebration(username,userId,day) {
    if (!this.ready) return false;
    const result=await (this.writePool || this.pool).query(`
      INSERT INTO listener_birthday_celebrations (stream_username,user_id,day)
      SELECT LOWER($1),user_id,$3::date FROM listener_birthdays
      WHERE user_id=$2 AND birthday=to_char($3::date,'MM-DD')
      ON CONFLICT (stream_username,user_id,day) DO NOTHING RETURNING user_id`,[username,userId,day]);
    return result.rows.length>0;
  }

  async registerBirthday(userId, birthday, manual = false) {
    if (!this.ready) throw new Error("Database unavailable");
    const result=await this.pool.query(`INSERT INTO listener_birthdays (user_id,birthday)
      VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET
      birthday=CASE WHEN $3 THEN EXCLUDED.birthday ELSE listener_birthdays.birthday END,
      pending_birthday=CASE WHEN $3 THEN NULL WHEN listener_birthdays.birthday<>EXCLUDED.birthday THEN EXCLUDED.birthday ELSE listener_birthdays.pending_birthday END,
      updated_at=NOW() RETURNING birthday, pending_birthday AS "pendingBirthday"`,[userId,birthday,manual]);
    return result.rows[0];
  }

  async close() {
    this.reader?.close();
    this.ready = false;
    clearTimeout(this.listenerSearchIndexRetryTimer);
    this.listenerSearchIndexRetryTimer = null;
    this.invalidateListenerPageCounts();
    this.rankAbortController?.abort();
    await this.visitEnrichmentTail;
    const visitPool = this.visitPool;
    this.visitPool = null;
    await visitPool?.end().catch(() => {});
    const writePool = this.writePool;
    this.writePool = null;
    await writePool?.end().catch(() => {});
    // Let the active job settle before clearing its cache or ending its pool.
    await Promise.allSettled([...this.contributionRankPromises.values()]);
    const rankPool = this.rankPool;
    this.rankPool = null;
    await rankPool?.end().catch(() => {});
    this.contributionRankCache.clear();
    this.contributionRankPromises.clear();
    this.contributionRankRestorePromises.clear();
    this.contributionRankJobs.clear();
    this.listenerCountCache.clear();
    this.listenerCountPromises.clear();
    this.listenerIdentityCache.clear();
    const inboxPool = this.inboxPool;
    this.inboxPool = null;
    await inboxPool?.end().catch(() => {});
    if (!this.pool) return;
    const pool = this.pool;
    this.pool = null;
    await pool.end().catch(() => {});
  }
}

export function rangeStart(range, now = new Date()) {
  const current = new Date(now);
  if (range === "today") {
    const shifted = new Date(current.getTime() + 9 * 60 * 60 * 1000);
    return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 9 * 60 * 60 * 1000);
  }
  if (range === "7d") return new Date(current.getTime() - 7 * 24 * 60 * 60 * 1000);
  if (range === "30d") return new Date(current.getTime() - 30 * 24 * 60 * 60 * 1000);
  return null;
}

function normalizeNumericRow(row) {
  return {
    ...row,
    count: Number(row.count || 0),
    diamonds: Number(row.diamonds || 0),
    lastGiftAt: row.lastGiftAt ? new Date(row.lastGiftAt).getTime() : null
  };
}

function emptyListenerSummary() {
  return { listeners: 0, superFans: 0, blocked: 0, avatars: 0, visits: 0, comments: 0, gifts: 0, coins: 0, shares: 0, activeToday: 0, returning: 0, lurkers: 0 };
}

function normalizeSummaryRow(row = {}) {
  return Object.fromEntries(Object.entries({ ...emptyListenerSummary(), ...row }).map(([key, value]) => [key, Number(value || 0)]));
}

function normalizeDates(row = {}) {
  const normalized = { ...row };
  for (const [key, value] of Object.entries(normalized)) {
    if (value instanceof Date || /(?:At|_at)$/.test(key) && value) {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) normalized[key] = date.getTime();
    }
    if (typeof value === "bigint") normalized[key] = Number(value);
  }
  return normalized;
}

function normalizeTimestamp(value) {
  if (value == null || value === "") return null;
  const numeric = Number(value);
  const timestamp = Number.isFinite(numeric) ? numeric : new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function normalizeListenerRow(row = {}) {
  const { avatar_data: _avatarData, ...safeRow } = row;
  const normalized = normalizeDates(safeRow);
  const visits = Number(row.visits || row.visit_count || 0);
  const comments = Number(row.comments || row.comment_count || 0);
  const coins = Number(row.coins || row.gift_coins || 0);
  const lurker = classifyLurker({ visits, comments, coins });
  return {
    ...normalized,
    userId: row.user_id || row.userId || "",
    uniqueId: row.latest_unique_id || row.uniqueId || "",
    nickname: row.latest_nickname || row.nickname || "",
    avatarUrl: row.avatar_url || row.avatarUrl || "",
    avatarCached: Boolean(row.avatar_cached ?? row.avatarCached ?? row.avatar_data),
    isSuperFan: Boolean(row.is_super_fan ?? row.isSuperFan),
    needsAttention: Boolean(row.needs_attention ?? row.needsAttention),
    goodImpression: Boolean(row.good_impression ?? row.goodImpression),
    giftExcluded: Boolean(row.gift_excluded ?? row.giftExcluded),
    welcomeNotice: Boolean(row.welcome_notice ?? row.welcomeNotice),
    stampMessageEnabled: Boolean(row.stamp_message_enabled ?? row.stampMessageEnabled),
    stampMessage: String(row.stamp_message ?? row.stampMessage ?? ''),
    isSuperLurker: Boolean(row.is_super_lurker ?? row.isSuperLurker),
    isBlocked: Boolean(row.is_blocked ?? row.isBlocked),
    hostFollowStatus: normalizeHostFollowStatus(row.host_follow_status ?? row.hostFollowStatus),
    hostFollowStatusUpdatedAt: normalized.host_follow_status_updated_at || normalized.hostFollowStatusUpdatedAt || null,
    followerCount: nullableNumber(row.profile_follower_count ?? row.followerCount),
    followingCount: nullableNumber(row.profile_following_count ?? row.followingCount),
    profileCountsUpdatedAt: normalized.profile_counts_updated_at || normalized.profileCountsUpdatedAt || null,
    firstSeenAt: normalized.first_seen_at || normalized.firstSeenAt || null,
    lastSeenAt: normalized.last_seen_at || normalized.lastSeenAt || null,
    visits,
    comments,
    gifts: Number(row.gifts || row.gift_count || 0),
    coins,
    shares: Number(row.shares || row.share_count || 0),
    likes: Number(row.likes || row.like_count || 0),
    follows: Number(row.follows || row.follow_count || 0),
    tags: Array.isArray(row.tags) ? row.tags : [],
    ...lurker
  };
}

function listenerPageResult(rows, limit, offset) {
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(normalizeListenerRow);
  const exact = !hasMore && (items.length > 0 || offset === 0);
  return {items, hasMore, total:offset + items.length + (hasMore ? 1 : 0), totalPending:!exact};
}

function normalizeListenerSearch(value) {
  return String(value || '').normalize('NFKC').trim();
}

function listenerSearchTextSql(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const fields = ['user_id','latest_unique_id','latest_nickname','notes'].map(field => prefix + field);
  return `LOWER(normalize(${fields.join(" || ' ' || ")}, NFKC))`;
}

function profileCountLimit(search) {
  const match = /^(フォロワー|フォロー)(?:数)?\s*(?:が|は)?\s*(\d{1,12})\s*人?\s*以下(?:の人)?$/u.exec(normalizeListenerSearch(search));
  return match ? {column:match[1] === 'フォロー' ? 'profile_following_count' : 'profile_follower_count', max:Number(match[2])} : null;
}

const searchCharactersSql = expr => `string_to_array(${expr}, NULL::text)`;

function listenerSearchCondition(alias, parameter, search) {
  const limit = profileCountLimit(search);
  if (limit) {
    return `${alias}.${limit.column} <= substring(normalize(${parameter}::text, NFKC) from '[0-9]+')::bigint`;
  }
  // Escape after NFKC: full-width percent/underscore also become literals.
  // An explicit non-backslash escape keeps ordinary backslashes literal.
  // Below three characters the trigram index has no full token. Intersect
  // indexed characters, then recheck the original literal (order and repeats matter).
  const text = listenerSearchTextSql(alias);
  const shortGuard = search && Array.from(search).length < 3
    ? `${searchCharactersSql(text)} @> ${searchCharactersSql(`LOWER(normalize(${parameter}, NFKC))`)} AND ` : '';
  return `(${parameter} = '' OR ${shortGuard}${text}
    LIKE '%' || LOWER(REPLACE(REPLACE(REPLACE(normalize(${parameter}, NFKC), '!', '!!'), '%', '!%'), '_', '!_')) || '%' ESCAPE '!')`;
}

// Build narrow keys for sorting. A stream with one exact spelling has at most
// one stats row per listener. Mixed spellings and global totals still aggregate.
function directoryQuery(options, direction, profileOrder, local) {
  const {username,search,sort,classification,blocked,attention,welcome,screenshot,giftExperience,commentExperience}=options;
  const scope=String(username||'').trim();
  const ceiling=profileCountLimit(search);
  const clauses=["LOWER(l.user_id)<>'unknown'",blockedSqlCondition(blocked,'l')];
  if(ceiling) clauses.push(`l.${ceiling.column} <= substring($2::text from '[0-9]+')::bigint`);
  else clauses.push(search?"strpos(l.needle, LOWER($2::text)) > 0":"$2::text=''");
  if(screenshot==='yes') clauses.push(screenshotListenerCondition('l'));
  for(const [mode,column] of [[attention,'needs_attention'],[welcome,'welcome_notice']]){
    if(mode==='yes'||mode==='no') clauses.push(`l.${column} = ${mode==='yes'?'TRUE':'FALSE'}`);
  }
  const profileFilter=search || sort==='name' || screenshot==='yes' || blocked!=='all' || clauses.length>3;
  const keys=`SELECT l.user_id,l.first_seen_at,l.last_seen_at,l.display_name_sort
    FROM ledger_ready_v1 l WHERE ${clauses.join(' AND ')}`;
  const fields={visits:'visit_count',comments:'comment_count',gifts:'gift_count',coins:'gift_coins',shares:'share_count'};
  const needed=new Set();
  if(Object.hasOwn(fields,sort)) needed.add(sort);
  if(classification!=='all'||sort==='lurker') for(const key of ['visits','comments','coins']) needed.add(key);
  if(['yes','no'].includes(giftExperience)) needed.add('gifts');
  if(['yes','no'].includes(commentExperience)) needed.add('comments');
  const stats=aggregate=>[
    's.user_id',
    aggregate?'MAX(s.last_seen_at) AS seen':'s.last_seen_at AS seen',
    ...(sort==='first_seen'?[aggregate?'MIN(s.first_seen_at) AS first_at':'s.first_seen_at AS first_at']:[]),
    ...[...needed].map(k=>(aggregate?`SUM(s.${fields[k]})::bigint`:`s.${fields[k]}`)+` AS ${k}`)
  ].join(',');
  const statsCte=scope ? `${ledgerScopeHostsSql}one_host AS MATERIALIZED (
    SELECT MIN(name) AS name FROM hosts WHERE LOWER(name)=LOWER($1) HAVING COUNT(*)=1
  ), st AS NOT MATERIALIZED (
    SELECT ${stats(false)} FROM listener_stream_stats s
    WHERE s.stream_username=(SELECT name FROM one_host)
    UNION ALL
    SELECT ${stats(true)} FROM listener_stream_stats s
    WHERE NOT EXISTS(SELECT 1 FROM one_host) AND LOWER(s.stream_username)=LOWER($1)
    GROUP BY s.user_id
  ),` : profileOrder ? '' : `st AS (SELECT ${stats(true)} FROM listener_stream_stats s GROUP BY s.user_id),`;
  const from=scope ? `st t ${profileFilter?'JOIN profiles l USING(user_id)':''}`
    : `profiles l ${profileOrder?'':'LEFT JOIN st t USING(user_id)'}`;
  const last=scope?'t.seen':profileOrder?'l.last_seen_at':'COALESCE(t.seen,l.last_seen_at)';
  const first=scope?'t.first_at':profileOrder?'l.first_seen_at':'COALESCE(t.first_at,l.first_seen_at)';
  const key=Object.hasOwn(fields,sort)?`COALESCE(t.${sort},0)`
    :sort==='first_seen'?first:sort==='name'?'l.display_name_sort'
    :sort==='lurker'?'COALESCE(ROUND(t.visits::numeric/(1+t.comments+t.coins::numeric/10),2),0)':last;
  const lurker=classification==='all'?'TRUE':`COALESCE((${lurkerSqlCondition('t')}),FALSE)=${classification==='lurker'?'TRUE':'FALSE'}`;
  const order=`val ${direction} NULLS LAST, seen DESC, user_id`;
  const byName=scope && sort==='name' && direction==='ASC' && !needed.size;
  const selected=local ? `WITH chosen AS (
      SELECT user_id, ord AS val, 0 AS seen, $3::bigint AS matched_count
      FROM unnest($2::text[]) WITH ORDINALITY AS x(user_id,ord)
    )` : byName ? `WITH chosen AS MATERIALIZED (
      SELECT l.user_id,l.display_name_sort AS val,k.seen,NULL::bigint AS matched_count
      FROM ledger_ready_v1 l CROSS JOIN LATERAL (
        SELECT MAX(last_seen_at) AS seen FROM listener_stream_stats s
        WHERE s.user_id=l.user_id AND LOWER(s.stream_username)=LOWER($1)
      ) k WHERE k.seen IS NOT NULL AND ${clauses.join(' AND ')}
      ORDER BY l.display_name_sort ASC, k.seen DESC,l.user_id LIMIT $3 OFFSET $4
    )` : `WITH ${statsCte}profiles AS (${keys}),
    candidates AS (
      SELECT ${scope?'t':'l'}.user_id, ${key} AS val, ${last} AS seen FROM ${from}
      WHERE ${scope&&!profileFilter?"LOWER(t.user_id)<>'unknown'":"TRUE"}
        AND ${lurker} AND ${experienceCondition(giftExperience,'t.gifts')}
        AND ${experienceCondition(commentExperience,'t.comments')}
    ), chosen AS MATERIALIZED (
      SELECT *,COUNT(*) OVER() AS matched_count FROM candidates
      ORDER BY ${order} LIMIT $3 OFFSET $4
    )`;
  const ids=local && direction==='DESC'?[...local.ids].reverse():local?.ids;
  return {args:local?[scope,ids,local.total]:[scope,search],sql:`${selected}, filtered AS (
      SELECT c.*,a.* FROM chosen c CROSS JOIN LATERAL (
        SELECT SUM(visit_count)::bigint AS visits,SUM(comment_count)::bigint AS comments,
          SUM(gift_count)::bigint AS gifts,SUM(gift_coins)::bigint AS coins,
          SUM(share_count)::bigint AS shares,SUM(like_count)::bigint AS likes,SUM(follow_count)::bigint AS follows,
          MIN(s.first_seen_at) AS stats_first_seen_at,MAX(s.last_seen_at) AS stats_last_seen_at,
          MAX(s.last_comment_at) AS last_comment_at,MAX(s.last_gift_at) AS last_gift_at
        FROM listener_stream_stats s WHERE s.user_id=c.user_id AND ($1='' OR LOWER(s.stream_username)=LOWER($1))
      ) a
    )`};
}

function recentSearchPageSql(search, scoped) {
  const p = scoped ? '$2' : '$1', lim = scoped ? '$3' : '$2', off = scoped ? '$4' : '$3';
  const predicate = `LOWER(l.user_id) <> 'unknown' AND ${listenerSearchCondition('l',p,search)}`;
  const scopedKeys = `CROSS JOIN LATERAL (
    SELECT MAX(s.last_seen_at) AS at FROM listener_stream_stats s
    WHERE s.user_id = m.user_id AND LOWER(s.stream_username) = LOWER($1)
  ) k WHERE k.at IS NOT NULL`;
  // Both routes are exact. A complete small match set is cheap to rank. For broad
  // queries the newest window suffices only if it contains the entire requested page.
  return `${scoped ? ledgerScopeHostsSql : ''}sample AS MATERIALIZED (
    SELECT l.user_id, l.last_seen_at FROM listeners l WHERE ${predicate} LIMIT 257
  ), broad AS MATERIALIZED (SELECT COUNT(*) = 257 AS yes FROM sample),
  -- Keep the newest-first order through the lateral lookup so LIMIT
  -- can stop probing profiles once the requested page is complete.
  head AS NOT MATERIALIZED (
    SELECT * FROM (${scoped ? `SELECT r.user_id,MAX(r.last_seen_at) AS at FROM hosts h
        CROSS JOIN LATERAL (SELECT s.user_id,s.last_seen_at FROM listener_stream_stats s
          WHERE s.stream_username=h.name AND LOWER(s.user_id)<>'unknown'
          ORDER BY s.last_seen_at DESC,s.user_id LIMIT 2048) r
        WHERE LOWER(h.name)=LOWER($1) GROUP BY r.user_id` : `SELECT l.user_id,l.last_seen_at AS at FROM listeners l WHERE LOWER(l.user_id) <> 'unknown'`}
      ORDER BY at DESC,user_id LIMIT 2048) h WHERE (SELECT yes FROM broad)
  ), hits AS MATERIALIZED (
    SELECT h.* FROM head h CROSS JOIN LATERAL (
      SELECT 1 FROM listeners l WHERE l.user_id=h.user_id AND ${predicate} OFFSET 0
    ) hit ORDER BY h.at DESC,h.user_id LIMIT (${lim}::bigint + ${off}::bigint)
  ), enough AS MATERIALIZED (SELECT COUNT(*) >= ${lim}::bigint + ${off}::bigint AS yes FROM hits),
  remaining AS MATERIALIZED (
    SELECT l.user_id,l.last_seen_at FROM listeners l
    WHERE (SELECT yes FROM broad) AND NOT (SELECT yes FROM enough) AND ${predicate}
  ), visible AS MATERIALIZED (
    SELECT user_id FROM (
      SELECT m.user_id, ${scoped ? 'k.at' : 'm.last_seen_at AS at'} FROM
        (SELECT * FROM sample WHERE NOT (SELECT yes FROM broad)) m ${scoped ? scopedKeys : ''}
      UNION ALL ${scoped ? `SELECT m.user_id,MAX(s.last_seen_at) AS at FROM remaining m
        JOIN listener_stream_stats s ON s.user_id=m.user_id AND LOWER(s.stream_username)=LOWER($1)
        GROUP BY m.user_id` : 'SELECT user_id,last_seen_at AS at FROM remaining'}
      UNION ALL SELECT user_id,at FROM hits WHERE (SELECT yes FROM enough)
    ) candidates ORDER BY at DESC,user_id LIMIT ${lim} OFFSET ${off}
  ),`;
}

const ledgerScopeHostsSql = `RECURSIVE hosts(name) AS (
    SELECT MIN(stream_username) FROM listener_stream_stats
    UNION ALL
    SELECT (SELECT MIN(stream_username) FROM listener_stream_stats WHERE stream_username > hosts.name)
    FROM hosts WHERE name IS NOT NULL
  ), `;

function listenerFilterQuery(options, count = false, scopedOrder = null, recentSearch = false) {
  const username = String(options.username || '').trim();
  const search = normalizeListenerSearch(options.search);
  const classification = normalizeListenerClassification(options.classification);
  const blocked = normalizeListenerBlockedFilter(options.blocked);
  const modes = ['attention','welcome','giftExperience','commentExperience'].map(key =>
    ['yes','no'].includes(options[key]) ? options[key] : 'all');
  const [attention, welcome, giftExperience, commentExperience] = modes;
  const sort = options.sort || 'last_seen';
  const screenshot=options.screenshot === 'yes';
  const needsTotals = classification !== 'all' || giftExperience !== 'all' || commentExperience !== 'all';
  const profilesOnly = !username && !needsTotals;
  const profileFilter = Boolean(screenshot || search || blocked !== 'all' || attention !== 'all' || welcome !== 'all');
  const names = !count && sort === 'name';
  const matchProfiles = !recentSearch && (profileFilter || names);
  const profileWhere = `LOWER(l.user_id) <> 'unknown'
    AND ${screenshot ? screenshotListenerCondition('l') : 'TRUE'}
    AND ${listenerSearchCondition('l', '$2', search)}
    AND ${blockedSqlCondition(blocked, 'l')}
    AND ${attention === 'yes' ? 'l.needs_attention = TRUE' : attention === 'no' ? 'l.needs_attention = FALSE' : 'TRUE'}
    AND ${welcome === 'yes' ? 'l.welcome_notice = TRUE' : welcome === 'no' ? 'l.welcome_notice = FALSE' : 'TRUE'}`;
  const args = [username, search];
  const key = JSON.stringify([username.toLowerCase(),search.toLowerCase(),classification,blocked,...modes,profilesOnly,screenshot]);
  if (count && profilesOnly) return {key,args,sql:`SELECT COUNT(*)::bigint AS total FROM listeners l WHERE $1::text = '' AND ${profileWhere}`};
  if (count && !needsTotals) return {key,args,sql:`SELECT COUNT(DISTINCT s.user_id)::bigint AS total
    FROM listener_stream_stats s ${profileFilter ? 'JOIN listeners l ON l.user_id = s.user_id' : ''}
    WHERE LOWER(s.stream_username) = LOWER($1) AND LOWER(s.user_id) <> 'unknown'
      AND ${profileFilter ? profileWhere : "$2::text = ''"}`};
  // Scoped aggregates need profiles only for filtering or name order.
  // Enumerate distinct spellings by jumping through the existing (stream_username,user_id)
  // primary key. Only a single exact spelling proves there is at most one stats row per user.
  const scopedCtes = recentSearch ? recentSearchPageSql(search,true) + 'page_ids AS (SELECT user_id FROM visible),' : scopedOrder ? `${ledgerScopeHostsSql}single_scope AS MATERIALIZED (
    SELECT MIN(name) AS name FROM hosts WHERE LOWER(name) = LOWER($1) HAVING COUNT(*) = 1
  ), order_totals AS (
    SELECT s.user_id, ${sort === 'coins' ? 'SUM(s.gift_coins)::bigint AS coins,' : ''}
      MAX(s.last_seen_at) AS stats_last_seen_at
    FROM listener_stream_stats s
    WHERE NOT EXISTS (SELECT 1 FROM single_scope)
      AND LOWER(s.stream_username) = LOWER($1) AND LOWER(s.user_id) <> 'unknown'
    GROUP BY s.user_id
  ), page_ids AS MATERIALIZED (
    (SELECT s.user_id FROM listener_stream_stats s
      WHERE s.stream_username = (SELECT name FROM single_scope)
        AND LOWER(s.user_id) <> 'unknown'
      ORDER BY ${sort === 'coins' ? 's.gift_coins' : 's.last_seen_at'} ${scopedOrder}, s.last_seen_at DESC, s.user_id
      LIMIT $3 OFFSET $4)
    UNION ALL
    (SELECT user_id FROM order_totals
      ORDER BY ${sort === 'coins' ? 'coins' : 'stats_last_seen_at'} ${scopedOrder} NULLS LAST, stats_last_seen_at DESC, user_id
      LIMIT $3 OFFSET $4)
  ),` : '';
  const sql = `WITH ${scopedCtes}${matchProfiles ? `matched_listeners AS MATERIALIZED (
    SELECT l.user_id${!username ? ', l.first_seen_at, l.last_seen_at' : ''}${names ? ", LOWER(COALESCE(NULLIF(l.latest_nickname, ''), NULLIF(l.latest_unique_id, ''), l.user_id)) AS display_name_sort" : ''}
    FROM listeners l WHERE ${profileWhere}
  ),` : ''} totals AS (
    SELECT s.user_id,
      SUM(visit_count)::bigint AS visits, SUM(comment_count)::bigint AS comments,
      SUM(gift_count)::bigint AS gifts, SUM(gift_coins)::bigint AS coins,
      SUM(share_count)::bigint AS shares, SUM(like_count)::bigint AS likes,
      SUM(follow_count)::bigint AS follows,
      MIN(s.first_seen_at) AS stats_first_seen_at, MAX(s.last_seen_at) AS stats_last_seen_at,
      MAX(s.last_comment_at) AS last_comment_at, MAX(s.last_gift_at) AS last_gift_at
    FROM ${scopedOrder || recentSearch ? `page_ids selected CROSS JOIN LATERAL (
      SELECT ss.* FROM listener_stream_stats ss WHERE ss.user_id = selected.user_id
        AND LOWER(ss.stream_username) = LOWER($1) OFFSET 0
    ) s` : 'listener_stream_stats s'}
    ${matchProfiles ? 'JOIN matched_listeners m ON m.user_id = s.user_id' : ''}
    WHERE ${scopedOrder || recentSearch ? 'TRUE' : "($1 = '' OR LOWER(s.stream_username) = LOWER($1))"}
      AND LOWER(s.user_id) <> 'unknown' ${matchProfiles || recentSearch ? '' : "AND $2::text = ''"}
    GROUP BY s.user_id
    ${!username ? `UNION ALL
    -- Global membership includes profiles without statistics; scoped membership does not.
    SELECT l.user_id, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint,
      l.first_seen_at, l.last_seen_at, NULL::timestamptz, NULL::timestamptz
    FROM ${matchProfiles ? 'matched_listeners' : 'listeners'} l
    WHERE LOWER(l.user_id) <> 'unknown'
      AND NOT EXISTS (SELECT 1 FROM listener_stream_stats s WHERE s.user_id = l.user_id)` : ''}
  ), classified AS (
    SELECT t.*${names ? ', m.display_name_sort' : ''},
      (${lurkerSqlCondition('t')}) AS is_lurker,
      ROUND(t.comments::numeric / GREATEST(t.visits, 1), 2) AS comments_per_visit,
      ROUND(t.coins::numeric / GREATEST(t.visits, 1), 2) AS all_coins_per_visit,
      ROUND(t.visits::numeric / (1 + t.comments + t.coins::numeric / 10), 2) AS lurker_score
    FROM totals t ${names ? 'JOIN matched_listeners m ON m.user_id = t.user_id' : ''}
  ), filtered AS (
    SELECT c.* FROM classified c
    WHERE ${classificationSqlCondition(classification, 'c')}
      AND ${experienceCondition(giftExperience, 'c.gifts')}
      AND ${experienceCondition(commentExperience, 'c.comments')}
  )${count ? ' SELECT COUNT(*)::bigint AS total FROM filtered' : ''}`;
  return {key,args,sql};
}

function normalizeListenerClassification(value) {
  return value === "lurker" || value === "non_lurker" ? value : "all";
}

function normalizeListenerBlockedFilter(value) {
  return value === "blocked" || value === "unblocked" ? value : "all";
}

function emptyContributionRankings() {
  return { byUserId: new Map(), lifetimeOrder: [], recentOrder: [], generatedAt: 0 };
}

function lurkerSqlCondition(alias) {
  return `${alias}.visits >= ${LURKER_RULES.minVisits}
    AND ${alias}.comments::numeric / GREATEST(${alias}.visits, 1) < ${LURKER_RULES.maxCommentsPerVisit}
    AND ${alias}.coins::numeric / GREATEST(${alias}.visits, 1) < ${LURKER_RULES.maxCoinsPerVisit}`;
}

function classificationSqlCondition(mode, alias) {
  if (mode === "lurker") return `${alias}.is_lurker = TRUE`;
  if (mode === "non_lurker") return `${alias}.is_lurker = FALSE`;
  return "TRUE";
}

function blockedSqlCondition(mode, alias) {
  if (mode === "blocked") return `${alias}.is_blocked = TRUE`;
  if (mode === "unblocked") return `${alias}.is_blocked = FALSE`;
  return "TRUE";
}

function publicContributionRank(rank) {
  if (!rank) return null;
  return {
    contributionScore: Number(rank.contributionScore || 0),
    rankPolicy: rank.rankPolicy,
    contributionComments: rank.contributionComments,
    contributionVisits: rank.contributionVisits,
    contributionParts: rank.contributionParts,
    contributionPosition: rank.contributionPosition ?? null,
    contributionTotal: Number(rank.contributionTotal || 0),
    contributionRank: rank.contributionRank || "集計不足",
    contributionCoins: Number(rank.contributionCoins || 0),
    contributionCoinsPerVisit: Number(rank.contributionCoinsPerVisit || 0),
    recentContributionScore: Number(rank.recentContributionScore || 0),
    recentContributionPosition: rank.recentContributionPosition ?? null,
    recentContributionTotal: Number(rank.recentContributionTotal || 0),
    recentContributionRank: rank.recentContributionRank || "活動なし",
    recentContributionCoins: Number(rank.recentContributionCoins || 0),
    recentContributionCoinsPerVisit: Number(rank.recentContributionCoinsPerVisit || 0)
  };
}

function listenerProfileFromEvent(event = {}) {
  const profile = event.profile || event.signals?.profile || {};
  const followStatus = event.type === "follow"
    ? "following"
    : normalizeHostFollowStatus(profile.followStatus, null);
  const followerCount = nullableCount(profile.followerCount);
  const followingCount = nullableCount(profile.followingCount);
  return {
    followStatus,
    followerCount,
    followingCount,
    hasCounts: followerCount !== null || followingCount !== null
  };
}

function normalizeHostFollowStatus(value, fallback = "unknown") {
  return value === "following" || value === "not_following" ? value : fallback;
}

function nullableCount(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function nullableNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeStreamStatsRow(row = {}) {
  const normalized = normalizeDates(row);
  return {
    ...normalized,
    streamUsername: row.stream_username || "",
    visitCount: Number(row.visit_count || 0),
    commentCount: Number(row.comment_count || 0),
    giftCount: Number(row.gift_count || 0),
    giftCoins: Number(row.gift_coins || 0),
    shareCount: Number(row.share_count || 0),
    likeCount: Number(row.like_count || 0),
    followCount: Number(row.follow_count || 0),
    subscribeCount: Number(row.subscribe_count || 0),
    joinCount: Number(row.join_count || 0)
  };
}

function normalizeEventAggregate(row = {}) {
  const normalized = normalizeDates(row);
  return {
    ...normalized,
    count: Number(row.count || 0),
    coins: Number(row.coins || 0),
    priorVisitCount: Number(row.priorVisitCount || 0),
    lastPriorVisitAt: normalizeTimestamp(row.lastPriorVisitAt)
  };
}

function cleanNumericUserId(value) {
  const normalized = String(value || "").trim();
  return /^\d{5,}$/.test(normalized) ? normalized : "";
}

function cleanUniqueId(value) {
  return String(value || "").replace(/^@/, "").trim().slice(0, 120);
}

function isAnonymousListenerIdentity(value = {}) {
  const userId = String(value.userId || "").trim().toLowerCase();
  const uniqueId = String(value.uniqueId || "").trim().replace(/^@/, "").toLowerCase();
  const nickname = String(value.nickname || "").trim().toLowerCase();
  const missing = (part) => !part || part === "unknown";
  return missing(userId) && missing(uniqueId) && missing(nickname);
}

function validDate(value) {
  const date = new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function shortError(error) {
  return String(error?.message || error || "不明なエラー").slice(0, 180);
}
