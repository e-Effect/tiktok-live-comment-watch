import { createServer } from "node:http";
import { dailyRank } from "./lib/daily-rank.js";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { constants as zlibConstants, createGzip, gzipSync } from "node:zlib";
import { liveOutput, outputStats } from "./lib/live-output.js";
import { EventStore } from "./lib/event-store.js";
import { trialOptions } from "./lib/trial-metrics.js";
import { noContributionRank } from "./lib/contribution-rank-v2.js";
import { ViewerRanks } from "./lib/viewer-ranks.js";
import { ViewerLeagues } from "./lib/viewer-leagues.js";
import { ViewerCoins } from "./lib/viewer-coins.js";
import { entryDetection, earlyEntryComment, withinEntryWindow } from "./lib/early-entry-comment.js";
import { searchComments } from "./lib/comment-search.js";
import { createDailyCommentReport } from "./lib/comment-ai-report.js";
import {createPreviousNoteService} from "./lib/previous-comment-note.js";
import {listAnswers,importReviewed,scanAnswers} from "./lib/performance-answers.js";
import { associationHistory } from './lib/association-history.js';
import { LiveAiAssist, isAiMode } from './lib/live-ai-assist.js';
import { dailyGiftRewards, rewardStreams, updateGiftReward, RewardError } from "./lib/gift-rewards.js";
import { AttentionAlerts } from "./lib/attention-alerts.js";
import { WelcomeAlerts } from "./lib/welcome-alerts.js";
import {ScreenshotWatch,listScreenshotRecords,addScreenshotRecords,toggleScreenshotRecord,recordHandle} from './lib/screenshot-records.js';
import { parseBirthdayComment, validBirthday, birthdayLabel, japanCalendarDay } from "./lib/birthday.js";
import { createGiftExclusionAlert, isExcludedPerformanceGift, lookupGiftExclusion } from "./lib/gift-exclusion.js";
import { avatarUrlFromUser } from "./lib/avatar-url.js";
import { giftImageUrlFromEvent } from "./lib/gift-image-url.js";
import {
  heartMeLevelFromEvent,
  heartMeStateFromUser,
  isHeartMeGift,
  nextHeartMeStatusForGift
} from "./lib/heart-me.js";
import { LiveCueForwarder } from "./lib/livecue-forwarder.js";
import { liveProviderInfo, loadLiveProvider } from "./lib/live-provider.js";
import { normalizeCollectorEvent } from "./lib/external-collector.js";
import { isFirstVisitClaim } from "./lib/first-visit-claim.js";
import { shouldRotateCollectorSession } from "./lib/external-collector.js";
import { createAvatarWorkCache } from "./lib/avatar-work-cache.js";
import { optimizeAvatarImage } from "./lib/avatar-image.js";
import { tiktokProfileFromUser } from "./lib/tiktok-profile.js";
import { attachCollectorStream } from './lib/collector-stream.js';
import {roomUserVisitEventId} from './lib/room-user-visits.js';
import {createCollectorLiveRoomLookup} from './lib/collector-live-room.js';

if (!globalThis.process) {
  globalThis.process = { env: {} };
}

const PORT = Number(globalThis.__TIKTOK_LIVE_PORT__ || globalThis.process?.env?.PORT || 3030);
const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
import {createGreetings} from './lib/koguma.js';
import {recorder} from './lib/koron-friends.js';
const greetings=createGreetings(()=>eventStore.pool);
const friends=process.env.KORON_FRIENDS==='off'?null:recorder(()=>eventStore.ready&&eventStore.pool);
const sessions = new Map();
const listenerSummaryCache = new Map();
const listenerSummaryInFlight = new Map();
const LISTENER_SUMMARY_CACHE_MS = 30000;
const listenerPageCache = new Map();
const listenerPagePromises = new Map();
const LISTENER_PAGE_CACHE_MS = 30000;
const LISTENER_TOTAL_PENDING_CACHE_MS = 10000;
const LISTENER_PAGE_CACHE_MAX = 100;
const SESSION_TTL_MS = Number(globalThis.process?.env?.SESSION_TTL_MS || 1000 * 60 * 60 * 24);
const DATABASE_RETRY_MS = Number(globalThis.process?.env?.DATABASE_RETRY_MS || 15000);
const COLLECTOR_HEARTBEAT_STALE_MS = Number(globalThis.process?.env?.COLLECTOR_HEARTBEAT_STALE_MS || 150000);
const COLLECTOR_RECEIVING_STALE_MS = Number(globalThis.process?.env?.COLLECTOR_RECEIVING_STALE_MS || 15 * 60 * 1000);
const COLLECTOR_NEW_LIVE_GAP_MS = Number(globalThis.process?.env?.COLLECTOR_NEW_LIVE_GAP_MS || 3 * 60 * 60 * 1000);
const SUPER_LURKER_ALERT_TYPES = new Set(["join"]);
const REALTIME_INTEGRATION_TYPES = new Set(["gift", "first_visit_claim_alert", "super_lurker_alert", "birthday_alert", "birthday_celebration", "gift_excluded_alert"]);
const CRITICAL_PERSISTENCE_TYPES = new Set(["comment", "gift", "first_visit_claim_alert", "super_lurker_alert", "gift_excluded_alert"]);
const PRESENCE_BROADCAST_INTERVAL_MS = Number(globalThis.process?.env?.PRESENCE_BROADCAST_INTERVAL_MS || 750);
const SECONDARY_SUMMARY_INTERVAL_MS = Number(globalThis.process?.env?.SECONDARY_SUMMARY_INTERVAL_MS || 1000);
const REALTIME_INTEGRATION_TICKET_MS = Number(globalThis.process?.env?.REALTIME_INTEGRATION_TICKET_MS || 8 * 60 * 60 * 1000);
const REALTIME_INTEGRATION_REPLAY_LIMIT = 1000;
const realtimeIntegrationBus = new EventEmitter();
const realtimeIntegrationReplay = [];
const realtimeIntegrationTickets = new Map();
let connectionPauseUntil = 0;
let databaseRecoveryPending = false;
let commentAiInFlight = false;
let lastCommentAiRequestAt = 0;
const LISTENER_ADMIN_KEY = String(globalThis.process?.env?.LISTENER_ADMIN_KEY || "").trim();
const COLLECTOR_INGEST_KEY = String(globalThis.process?.env?.COLLECTOR_INGEST_KEY || "").trim();
const EXTERNAL_COLLECTOR_ENABLED = String(globalThis.process?.env?.LIVE_SOURCE || "").toLowerCase() === "collector"
  && Boolean(COLLECTOR_INGEST_KEY);
let collectorPreviewSessionId = null;
const providerInfo = EXTERNAL_COLLECTOR_ENABLED
  ? { id: "tikfinity", label: "TikFinity (note PC)", mode: "external", paidApiReady: false }
  : liveProviderInfo(globalThis.process?.env || {});
const eventStore = new EventStore({
  connectionString: globalThis.process?.env?.DATABASE_URL || "",
  ssl: String(globalThis.process?.env?.DATABASE_SSL || "").toLowerCase() === "false" ? false : undefined
});
const runAvatarCacheWork = createAvatarWorkCache();
const attentionAlerts = new AttentionAlerts();
let reservationRevision=0;
let attentionReservationsLoaded=false;
async function loadAttentionReservations() {
  const revision=reservationRevision;
  const {rows}=await eventStore.pool.query("SELECT scope,handle FROM attention_reserved_handles");
  if(revision===reservationRevision) {
    attentionAlerts.handles=new Set(rows.map(row=>row.scope+":"+row.handle));
    attentionReservationsLoaded=true;
  }
}
const welcomeAlerts = new WelcomeAlerts();
const screenshotWatch = new ScreenshotWatch();
const previousCommentNote = createPreviousNoteService();
const lookupCollectorLiveRoom = createCollectorLiveRoomLookup();
let associationProbeAfter = 0;
const liveAi = new LiveAiAssist({
  onReady: id => sessions.get(id)?.broadcast('ai_ready', {}),
  apiKey: globalThis.process?.env?.LIVE_AI_DISABLED === 'true' ? '' : globalThis.process?.env?.OPENAI_API_KEY || ''
});
const gameHistory = associationHistory(eventStore,liveAi);
liveAi.onGame = entry => {
  const persist = attempt => gameHistory.save(entry).catch(()=>{
    if(attempt<6) setTimeout(()=>persist(attempt+1), 2000 * 2**attempt).unref();
    else console.warn('Association history save failed');
  });
  void persist(0);
};
const viewerLeagues = new ViewerLeagues({
  apiKey: globalThis.process?.env?.VIEWER_LEAGUE_TIKTOOLS_API_KEY,
  onChange(matches) {
    for (const session of sessions.values()) {
      if (session.stoppedAt) continue;
      const users = [...session.userStats.values()].filter(user => matches(user.uniqueId));
      if (users.length) session.broadcastPresence(users);
    }
  }
});
let screenshotRefreshPending = null;
function refreshScreenshotWatch(force=false) {
  if(screenshotRefreshPending) return force ? screenshotRefreshPending.catch(()=>{}).then(()=>refreshScreenshotWatch()) : screenshotRefreshPending;
  screenshotRefreshPending=screenshotWatch.refresh(eventStore).finally(()=>{screenshotRefreshPending=null;});
  return screenshotRefreshPending;
}
let attentionRefreshAt = 0;
let attentionRevision = 0;
let attentionRefreshPending = false;
async function refreshAttentionIds() {
  if (attentionRefreshPending || !eventStore.ready || Date.now() - attentionRefreshAt < 60000) return;
  attentionRefreshPending = true;
  attentionRefreshAt = Date.now();
  const revision = attentionRevision;
  try {
    const [ids, welcomeIds] = await Promise.all([eventStore.attentionListenerIds(), eventStore.welcomeListenerIds()]);
    if (revision === attentionRevision) { attentionAlerts.replace(ids); welcomeAlerts.replace(welcomeIds); }
    else attentionRefreshAt = 0;
  }
  catch { attentionRefreshAt = 0; }
  finally { attentionRefreshPending = false; }
}
const liveCue = new LiveCueForwarder({
  endpoint: globalThis.process?.env?.LIVECUE_ENDPOINT || "",
  channelId: globalThis.process?.env?.LIVECUE_CHANNEL_ID || "",
  token: globalThis.process?.env?.LIVECUE_ADMIN_TOKEN || ""
});

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8"
};

class LiveSession extends EventEmitter {
  constructor(username, options = {}) {
    super();
    this.id = options.id || randomUUID();
    this.username = username;
    this.provider = providerInfo.id;
    this.mode = "connecting";
    this.status = "connecting";
    this.startedAt = options.startedAt ? new Date(options.startedAt).getTime() : Date.now();
    this.stoppedAt = null;
    this.commentCount = 0;
    this.initialCommentCount = 0;
    this.giftCount = 0;
    this.initialGiftCount = 0;
    this.giftDiamondTotal = 0;
    this.shareCount = 0;
    this.comments = [];
    this.gifts = [];
    this.shares = [];
    this.userStats = new Map();
    this.displayNameIndex = new Map();
    this.heartMeGiftIds = new Set();
    this.heartMeHistoryLookups = new Map();
    this.viewerStats = {
      knownJoins: 0,
      totalLikes: 0
    };
    this.pendingPresenceUsers = new Map();
    this.presenceBroadcastTimer = null;
    this.lastPresenceBroadcastAt = 0;
    this.notice = "";
    this.errorCode = "";
    this.displayName = username;
    this.roomId = String(options.roomId || "");
    this.connectedAt = null;
    this.lastEventAt = null;
    this.connection = null;
    this.lastAccessAt = Date.now();
    this.initialDataUntil = 0;
    this.isConnectingWithInitialData = false;
    this.collectorBridge = null;
    this.collectorRecentIds = new Map();
    this.lastCollectorAt = null;
    this.lastCollectorHeartbeatAt = null;
    this.lastCollectorEventAt = null;
    this.recordingEnabled = options.recordingEnabled !== false;
    this.pendingVisitChecks = new Map();
    this.visitCheckQueues = { critical: [], background: [] };
    this.visitCheckQueuedIds = new Set();
    this.visitCheckWorkerPromise = null;
    this.pendingDatabaseEvents = [];
    this.databaseFlushPromise = null;
    this.persistencePromises = new Set();
    this.persistenceQueues = { critical: [], background: [] };
    this.persistenceWorkerPromise = null;
    this.activeWrites = new Map();
    this.collectorDiagnostics = null;
    this.ingestionStats = {
      accepted: 0,
      duplicate: 0,
      stored: 0,
      queuedTotal: 0,
      acceptedByType: {},
      duplicateByType: {},
      storedByType: {},
      queuedByType: {},
      lastPipelineByType: {},
      lastAcceptedAt: null,
      lastStoredAt: null,
      lastQueuedAt: null
    };
    this.firstVisitClaimPendingIds = new Set();
    this.firstVisitClaimAlertedIds = new Set();
    this.superLurkerPendingIds = new Set();
    this.superLurkerAlertedIds = new Set();
    this.superLurkerCheckedAt = new Map();
    this.pipelineLatencySamplesByType = {};
    this.secondarySummaryUpdatedAt = 0;
    this.secondarySummaryCache = {
      followedTodayCount: 0,
      heartMeStats: summarizeHeartMe([]),
      followStats: summarizeFollowStatus([])
    };
    this.viewerRanks = new ViewerRanks(eventStore, this.username, () => {
      if (!this.stoppedAt) this.broadcastPresence([...this.userStats.values()].filter(user => this.viewerRanks.rank(user.userId)));
    });
    this.viewerRanks.rank('');
    this.viewerCoins = new ViewerCoins(eventStore,this.username,ids=>{
      if (!this.stoppedAt) this.broadcastPresence(ids.map(id=>this.userStats.get(id)).filter(Boolean));
    });
  }

  async start() {
    const connector = await loadLiveProvider().catch(() => null);
    if (!connector) {
      this.fail("LIVE接続モジュールを読み込めないため、接続を開始できません。");
      return;
    }

    try {
      this.provider = connector.id;
      this.mode = "live";
      this.status = "connecting";
      this.broadcastSummary(`${connector.label}でTikTok LIVEへ接続中です。`);
      const state = await this.connectLiveWithRetries(connector);
      this.roomId = String(state?.roomId || this.connection?.roomId || this.roomId || "");
      this.displayName = displayNameFromRoomInfo(state?.roomInfo || this.connection?.roomInfo, this.username);
      this.status = "live";
      this.connectedAt = Date.now();
      this.lastEventAt = this.connectedAt;
      this.persistSession();
      this.broadcastSummary(`LIVE接続を開始しました。RoomId: ${this.roomId || "取得済み"}`);
    } catch (error) {
      this.fail(`実接続失敗: ${diagnoseConnectError(error)}`, isRateLimitError(error) ? "rate_limited" : "");
    }
  }

  async connectLiveWithRetries(connector) {
    let lastError = null;
    const attempts = connector.id === "tiktools" ? [
      { processInitialData: false, fetchRoomInfoOnConnect: false }
    ] : [
      { processInitialData: true, fetchRoomInfoOnConnect: true },
      { processInitialData: false, fetchRoomInfoOnConnect: true },
      { processInitialData: false, fetchRoomInfoOnConnect: false }
    ];

    for (let index = 0; index < attempts.length; index += 1) {
      const options = {
        ...attempts[index],
        enableExtendedGiftInfo: true,
        enableRequestPolling: true,
        requestPollingIntervalMs: 1000,
        connectWithUniqueId: false,
        logFetchFallbackErrors: true,
        webClientOptions: { timeout: 15000 },
        websocketOptions: { timeout: 15000 },
        wsClientOptions: { timeout: 15000 }
      };

      const connection = new connector.Connection(this.username, options);
      this.attachLiveHandlers(connection, connector.events);
      this.connection = connection;
      this.isConnectingWithInitialData = Boolean(attempts[index].processInitialData);
      this.initialDataUntil = this.isConnectingWithInitialData ? Date.now() + 15000 : 0;
      this.broadcastSummary(`TikTok LIVEへ接続中です。試行 ${index + 1}/${attempts.length}`);

      try {
        const state = await connection.connect();
        if (this.isConnectingWithInitialData) {
          this.initialDataUntil = Date.now() + 3000;
          setTimeout(() => {
            this.isConnectingWithInitialData = false;
            this.initialDataUntil = 0;
          }, 3000).unref?.();
        }
        return state;
      } catch (error) {
        this.isConnectingWithInitialData = false;
        this.initialDataUntil = 0;
        lastError = error;
        await Promise.resolve(connection.disconnect?.()).catch(() => {});
        if (isRateLimitError(error)) {
          break;
        }
        if (index < attempts.length - 1) {
          await delay(1200 + index * 1000);
        }
      }
    }

    throw lastError;
  }

  attachLiveHandlers(connection, events = {}) {
    const handleShare = (data) => {
      const share = parseShareEvent(data);
      share.source = this.currentEventSource();
      this.markSeen({ userId: share.userId, uniqueId: share.uniqueId, nickname: share.nickname, avatarUrl: share.avatarUrl, signals: share.signals }, share.at, "share");
      this.addShare(share);
    };

    connection.on(events.CHAT || "chat", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "comment");
      this.addComment({
        id: data.msgId || randomUUID(),
        userId: person.userId,
        nickname: person.nickname,
        uniqueId: person.uniqueId,
        avatarUrl: person.avatarUrl,
        text: data.comment || "",
        at,
        source: this.currentEventSource(),
        signals: person.signals,
        ...pipelineTimestamps(data)
      });
    });

    connection.on(events.GIFT || "gift", (data) => {
      const giftType = Number(data.giftType ?? data.giftDetails?.giftType ?? data.extendedGiftInfo?.giftType ?? 0);
      if (giftType === 1 && data.repeatEnd === false) return;
      const gift = parseGiftEvent(data, this.heartMeGiftIds);
      Object.assign(gift, pipelineTimestamps(data));
      gift.source = this.currentEventSource();
      const previousUser = this.userStats.get(gift.userId);
      gift.previousHeartMeStatus = previousUser?.heartMeStatus || null;
      if (gift.isHeartMe) {
        if (gift.giftId) this.heartMeGiftIds.add(String(gift.giftId));
        // Do not hold the gift/slot/receipt path behind a history query. The
        // history badge is enriched shortly afterwards and broadcast as a
        // presence update.
        gift.heartMeHistoryKnown = false;
        gift.pastHeartMeGiftCount = 0;
        gift.lastPastHeartMeAt = null;
      }
      this.markSeen({ userId: gift.userId, uniqueId: gift.uniqueId, nickname: gift.nickname, avatarUrl: gift.avatarUrl, signals: gift.signals }, gift.at, "gift");
      this.addGift(gift);
      if (gift.isHeartMe) this.enrichHeartMeGiftHistory(gift).catch(() => {});
    });

    connection.on(events.MEMBER || "member", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "member", { entryEvent: true, detection: entryDetection(data) });
      this.emitNormalized({
        id: data.msgId || randomUUID(),
        type: "join",
        ...person,
        ...pipelineTimestamps(data),
        at,
        source: this.currentEventSource()
      });
    });

    connection.on('roomUserVisit', (data) => {
      const person = personFromEvent(data);
      if (this.userStats.get(person.userId)?.hasJoined) return;
      const at = Number(data.snapshotAt);
      this.markSeen(person, at, 'roomUser', {passive:true});
      if (!this.recordingEnabled) return;
      // This is durable presence evidence, not an instantaneous entry or a gift.
      const visit={
        id:roomUserVisitEventId(data.roomId,person.userId),type:'room_user_visit',
        ...person,...pipelineTimestamps(data),at,source:'roomUser',
        payload:{roomId:data.roomId,snapshotList:data.snapshotList,detection:'snapshot'},
      };
      this.queueDatabaseEvent(visit);
      if(this.mode==='collector')friends?.accept(this,visit,greetings.activeDisplay(this.username));
      queueMicrotask(() => this.flushPendingDatabaseEvents().catch(() => {}));
    });

    connection.on('roomUserStay',({roomId,userId,firstAt,lastAt})=>{
      if(!this.recordingEnabled)return;
      this.queueDatabaseEvent({
        id:'room-stay:'+roomId+':'+userId+':'+firstAt+':'+lastAt,
        type:'room_user_stay',userId,at:lastAt,source:'roomUser',
        payload:{roomId,firstAt,lastAt},
      });
      queueMicrotask(()=>this.flushPendingDatabaseEvents().catch(()=>{}));
    });

    connection.on(events.FOLLOW || "follow", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "follow");
      this.markFollowedToday(person, at);
      this.emitNormalized({
        id: data.msgId || randomUUID(),
        type: "follow",
        ...person,
        ...pipelineTimestamps(data),
        at,
        source: this.currentEventSource()
      });
    });

    connection.on(events.SHARE || "share", handleShare);

    connection.on(events.SOCIAL || "social", (data) => {
      if (isShareEvent(data)) {
        handleShare(data);
      }
      if (isFollowEvent(data)) {
        const person = personFromEvent(data);
        const at = eventTime(data);
        this.markSeen(person, at, "follow");
        this.markFollowedToday(person, at);
        this.emitNormalized({
          id: data.msgId || randomUUID(),
          type: "follow",
          ...person,
          ...pipelineTimestamps(data),
          at,
          source: this.currentEventSource()
        });
      }
    });

    connection.on(events.LIKE || "like", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      const likeCount = Number(
        data.likeCount ?? data.like_count ?? data.count ?? data.likeMessage?.likeCount ?? 0
      );
      const totalLikes = Number(
        data.totalLikes ?? data.totalLikeCount ?? data.total_like_count ?? data.likeMessage?.totalLikeCount ?? 0
      );
      if (Number.isFinite(totalLikes) && totalLikes > 0) {
        this.viewerStats.totalLikes = Math.max(Number(this.viewerStats.totalLikes || 0), totalLikes);
      }
      this.markSeen(person, at, "like");
      this.emitNormalized({
        id: data.msgId || randomUUID(),
        type: "like",
        ...person,
        ...pipelineTimestamps(data),
        likeCount: Number.isFinite(likeCount) ? Math.max(0, likeCount) : 0,
        totalLikes: Number.isFinite(totalLikes) ? Math.max(0, totalLikes) : 0,
        at,
        source: this.currentEventSource()
      });
    });

    connection.on(events.SUBSCRIBE || "subscribe", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "subscribe");
      this.emitNormalized({
        id: data.msgId || randomUUID(),
        type: "subscribe",
        ...person,
        subMonth: Number(data.subMonth || 0),
        at,
        source: this.currentEventSource()
      });
    });

    connection.on(events.SUPER_FAN || "superFan", (data) => {
      this.trackPersistence((async () => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "heart_me");
      const history = await this.heartMeHistoryFor(person.userId);
      this.markHeartMe(person, at, {
        status: "new_today",
        level: heartMeLevelFromEvent(data),
        source: "super_fan_event",
        history
      });
      })());
    });

    connection.on(events.SUPER_FAN_JOIN || "superFanJoin", (data) => {
      const person = personFromEvent(data);
      const at = eventTime(data);
      this.markSeen(person, at, "super_fan_join", { entryEvent: true, detection: entryDetection(data) });
      this.markHeartMe(person, at, {
        status: "active",
        level: heartMeLevelFromEvent(data),
        source: "super_fan_join"
      });
    });

    connection.on(events.STREAM_END || "streamEnd", () => {
      this.status = "ended";
      this.stop("LIVEが終了しました。");
    });

    connection.on(events.DISCONNECTED || "disconnected", () => {
      if (!this.stoppedAt) {
        this.status = "disconnected";
        this.persistSession();
        const message = this.provider === "tiktools"
          ? "接続が切れました。サーバー側で自動再接続しています。"
          : "接続が切れました。";
        this.broadcastSummary(message);
      }
    });

    connection.on(events.CONNECTED || "connected", () => {
      if (this.stoppedAt) return;
      this.status = "live";
      this.connectedAt ||= Date.now();
      this.persistSession();
      this.broadcastSummary("TikTok LIVEへ接続しています。");
    });

    connection.on(events.ERROR || "error", (error) => {
      this.broadcastSummary(`接続エラー: ${diagnoseConnectError(error)}`);
    });
  }

  markSeen(person, at, presenceSource = "event", { entryEvent = false, detection = entryDetection(), passive = false } = {}) {
    if (isAnonymousListenerIdentity(person)) return false;
    this.lastEventAt = Math.max(this.lastEventAt || 0, at);
    const user = this.getUserStat(person.userId, person.nickname, at, person.signals);
    const newlySeen = !user.hasJoined;
    if (entryEvent && (!user.explicitEntryDetection || at > user.explicitEntryDetection.eventAt)) {
      user.explicitEntryDetection = {...detection, eventAt:at, initial:this.currentEventSource() === "initial"};
    }
    if (person.uniqueId) user.uniqueId = person.uniqueId;
    if (person.avatarUrl) user.avatarUrl = person.avatarUrl;
    if (!user.hasJoined) {
      user.hasJoined = true;
      user.firstJoinAt = at;
      user.lastJoinAt = at;
      user.visitHistoryKnown = false;
      user.visitHistoryStatus = this.recordingEnabled ? "checking" : "unknown";
      user.visitCount = 0;
      user.visitSource = presenceSource;
      user.entryEventCount = entryEvent ? 1 : Number(user.entryEventCount || 0);
      this.viewerStats.knownJoins += 1;
      if (!passive) this.recordVisit(user, at, presenceSource);
    } else if (entryEvent) {
      user.lastJoinAt = Math.max(Number(user.lastJoinAt || 0), at);
      user.entryEventCount = Number(user.entryEventCount || 0) + 1;
    }
    if (["comment", "gift"].includes(presenceSource) && this.pendingVisitChecks.has(user.userId)) {
      this.enqueueVisitCheck(user.userId, true);
    }
    if (!passive && user.visitSource==='roomUser' && !user.visitHistoryKnown) this.recordVisit(user,at,presenceSource);
    user.lastSeenAt = Math.max(user.lastSeenAt, at);
    this.userStats.set(user.userId, user);
    // Show arrivals before the database judgment completes. Coalesce updates
    // using the existing presence timer, not one network request per arrival.
    if (newlySeen || entryEvent) this.broadcastPresence([user]);
    if (this.recordingEnabled && !passive) {
      if (this.currentEventSource() !== 'initial') {
        const screenshot = screenshotWatch.accept(this.username,this.id,person,at);
        if (screenshot) this.broadcast('screenshot_alert',{alert:screenshot});
      }
      const attentionScope=this.roomId?`room:${this.username.toLowerCase()}:${this.roomId}`:this.id;
      const alert = attentionAlerts.accept(this.id, person, at, undefined, attentionScope,
        this.currentEventSource() === "initial" ? "" : this.username);
      if (alert) this.broadcast("attention_alert", { alert });
      const welcome = this.currentEventSource() !== "initial" ? welcomeAlerts.accept(this.id, person, at) : null;
      if (welcome) this.broadcast("welcome_alert", { alert: welcome });
    }
    return true;
  }

  markHeartMe(person, at, { status, level = 0, source = "", history = null } = {}) {
    if (isAnonymousListenerIdentity(person)) return false;
    const user = this.getUserStat(person.userId, person.nickname, at, person.signals);
    const resolvedStatus = status === "new_today"
      ? nextHeartMeStatusForGift(user.heartMeStatus)
      : status;
    user.heartMeStatus = resolvedStatus || user.heartMeStatus;
    if (status === "new_today") {
      user.heartMeToday = true;
      user.lastHeartMeAt = at;
      user.heartMeHistoryKnown = Boolean(history?.known);
      user.pastHeartMeGiftCount = Math.max(0, Number(history?.pastCount || 0));
      user.lastPastHeartMeAt = history?.lastAt || user.lastPastHeartMeAt || null;
      user.heartMeHistoryStatus = history?.known
        ? user.pastHeartMeGiftCount > 0 ? "returning" : "first_ever"
        : user.heartMeHistoryStatus || "unknown";
    }
    user.heartMeStatusSource = source || user.heartMeStatusSource;
    user.heartMeStatusAt = at;
    user.heartMeLevel = Math.max(Number(user.heartMeLevel || 0), Number(level || 0));
    this.userStats.set(user.userId, user);
    this.emitNormalized({
      id: randomUUID(),
      type: resolvedStatus === "active" ? "heart_me_active" : "heart_me",
      userId: user.userId,
      uniqueId: person.uniqueId || user.uniqueId || "",
      nickname: user.nickname,
      avatarUrl: person.avatarUrl || user.avatarUrl || "",
      isHeartMe: status === "new_today",
      repeatCount: status === "new_today" ? 1 : 0,
      at,
      source: this.currentEventSource()
    });
    this.broadcastPresence([user]);
    return true;
  }

  recordVisit(user, at, source) {
    if (!this.recordingEnabled) return;
    if (this.pendingVisitChecks.has(user.userId)) {
      this.enqueueVisitCheck(user.userId, ["comment", "gift"].includes(source));
      return;
    }
    this.pendingVisitChecks.set(user.userId, {
      running: false,
      queuedAt: Date.now(),
      visit: {
        userId: user.userId,
        uniqueId: user.uniqueId || "",
        nickname: user.nickname,
        avatarUrl: user.avatarUrl || "",
        at,
        source
      }
    });
    this.enqueueVisitCheck(user.userId, ["comment", "gift"].includes(source));
  }

  enqueueVisitCheck(userId, critical = false) {
    if (!userId || !this.pendingVisitChecks.has(userId)) return;
    if (this.pendingVisitChecks.get(userId).running) return;
    if (critical) {
      const backgroundIndex = this.visitCheckQueues.background.indexOf(userId);
      if (backgroundIndex >= 0) this.visitCheckQueues.background.splice(backgroundIndex, 1);
      if (!this.visitCheckQueues.critical.includes(userId)) this.visitCheckQueues.critical.push(userId);
      this.visitCheckQueuedIds.add(userId);
    } else if (!this.visitCheckQueuedIds.has(userId)) {
      this.visitCheckQueues.background.push(userId);
      this.visitCheckQueuedIds.add(userId);
    }
    this.drainVisitCheckQueue();
  }

  drainVisitCheckQueue() {
    if (this.visitCheckWorkerPromise) return this.visitCheckWorkerPromise;
    const worker = (async () => {
      while (this.visitCheckQueues.critical.length || this.visitCheckQueues.background.length) {
        const batch = [];
        while (batch.length < 25 && (this.visitCheckQueues.critical.length || this.visitCheckQueues.background.length)) {
          // Alternate so a continuous comment stream cannot starve entry-only listeners.
          const queues = batch.length % 2 ? [this.visitCheckQueues.background,this.visitCheckQueues.critical] : [this.visitCheckQueues.critical,this.visitCheckQueues.background];
          const userId = queues[0].shift() || queues[1].shift();
          this.visitCheckQueuedIds.delete(userId);
          const pending = this.pendingVisitChecks.get(userId);
          if (!pending || pending.running) continue;
          pending.running = true;
          batch.push({userId,pending});
        }
        if (!batch.length) continue;
        try {
          const summaries = await eventStore.recordVisitBatch(this,batch.map(item=>item.pending.visit));
          for (const {userId,pending} of batch) {
            pending.running = false;
            if (summaries.has(userId)) await this.runVisitCheck(userId,summaries.get(userId)).catch(()=>false);
          }
        } finally {
          for (const {pending} of batch) pending.running = false;
        }
      }
    })();
    this.visitCheckWorkerPromise = worker;
    worker.finally(() => {
      if (this.visitCheckWorkerPromise === worker) this.visitCheckWorkerPromise = null;
      if (this.visitCheckQueues.critical.length || this.visitCheckQueues.background.length) this.drainVisitCheckQueue();
    }).catch(() => {});
    return worker;
  }

  async runVisitCheck(userId, precomputed) {
    const pending = this.pendingVisitChecks.get(userId);
    if (!pending || pending.running || !this.recordingEnabled) return false;
    pending.running = true;
    try {
      let judgmentApplied = false;
      const summary = await eventStore.recordVisit(this, pending.visit, {
        precomputed,
        deferEnrichment: true,
        onEnriched: (enriched) => {
          this.applyVisitSummary(userId, pending.visit, enriched, { includeHeartMe: true });
        },
        onJudgment: (judgment) => {
          this.lastVisitJudgmentWaitMs = Date.now() - pending.queuedAt;
          this.maxVisitJudgmentWaitMs = Math.max(this.maxVisitJudgmentWaitMs || 0, this.lastVisitJudgmentWaitMs);
          judgmentApplied = this.applyVisitSummary(userId, pending.visit, judgment, { includeHeartMe: false });
        },
      });
      if (!judgmentApplied) {
        if (!this.applyVisitSummary(userId, pending.visit, summary, { includeHeartMe: false })) return false;
      }
      const known = Boolean(summary?.visitHistoryKnown);
      if (known) this.pendingVisitChecks.delete(userId);
      return known;
    } finally {
      pending.running = false;
    }
  }

  applyVisitSummary(userId, visit, summary, { includeHeartMe = false } = {}) {
    const current = this.userStats.get(userId);
    if (!current) {
      this.pendingVisitChecks.delete(userId);
      return false;
    }
    if (!summary?.visitHistoryKnown) {
      current.visitHistoryKnown = false;
      current.visitHistoryStatus = "unknown";
      current.visitCount = 0;
      current.quietReturnHighlight = false;
    } else {
      current.visitHistoryKnown = true;
      current.visitHistoryStatus = Number(summary.visitCount || 0) === 1 ? "first" : "returning";
      current.visitCount = Math.max(1, Number(summary.visitCount || 1));
      current.quietReturnHighlight = current.visitCount === 2 && summary.quietReturnHighlight === true;
      current.firstVisitAt = summary.firstVisitAt || current.firstVisitAt || visit.at;
      current.lastVisitAt = summary.lastVisitAt || current.lastVisitAt || visit.at;
      current.previousVisitAt = summary.previousVisitAt || current.previousVisitAt || null;
    }
    if (includeHeartMe) {
      current.heartMeHistoryKnown = Boolean(summary?.heartMeHistoryKnown);
      current.pastHeartMeGiftCount = Math.max(0, Number(summary?.pastHeartMeGiftCount || 0));
      current.lastPastHeartMeAt = summary?.lastPastHeartMeAt || current.lastPastHeartMeAt || null;
      if (current.pastHeartMeGiftCount > 0) current.heartMeHistoryStatus = "returning";
    }
    this.userStats.set(current.userId, current);
    this.broadcastPresence([current]);
    return true;
  }

  async retryPendingVisits() {
    // Avoid a reconnect/maintenance tick launching hundreds of history
    // queries at once. Sequential retries are background work and do not
    // compete with new LIVE comments and gifts.
    for (const userId of [...this.pendingVisitChecks.keys()]) this.enqueueVisitCheck(userId, false);
    // Maintenance must not wait for the entire live arrival queue before inbox recovery.
    this.visitCheckWorkerPromise?.catch(() => {});
  }

  async heartMeHistoryFor(userId) {
    const key = String(userId || "");
    if (!key) return { known: false, pastCount: 0, lastAt: null };
    let lookup = this.heartMeHistoryLookups.get(key);
    if (!lookup) {
      lookup = eventStore.heartMeHistory({
        sessionId: this.id,
        roomId: this.roomId,
        username: this.username,
        userId: key
      });
      this.heartMeHistoryLookups.set(key, lookup);
    }
    const history = await lookup;
    if (!history.known) this.heartMeHistoryLookups.delete(key);
    return history;
  }

  async enrichHeartMeGiftHistory(gift) {
    const history = await this.heartMeHistoryFor(gift.userId);
    const user = this.userStats.get(gift.userId);
    if (!user || !history.known) return false;
    user.heartMeHistoryKnown = true;
    user.pastHeartMeGiftCount = Math.max(0, Number(history.pastCount || 0));
    user.lastPastHeartMeAt = history.lastAt || null;
    user.heartMeHistoryStatus = user.pastHeartMeGiftCount > 0 ? "returning" : "first_ever";
    this.userStats.set(user.userId, user);
    this.broadcastPresence([user]);
    return true;
  }

  markFollowedToday(person, at) {
    if (isAnonymousListenerIdentity(person)) return false;
    this.lastEventAt = Math.max(this.lastEventAt || 0, at);
    const user = this.getUserStat(person.userId, person.nickname, at, person.signals);
    user.followedToday = true;
    user.followedAt = at;
    user.isFollowingHost = true;
    user.followStatus = "following";
    user.followStatusSource = "follow_event";
    user.lastSeenAt = Math.max(user.lastSeenAt, at);
    this.userStats.set(user.userId, user);
    this.broadcastPresence([user]);
    return true;
  }

  addComment(comment) {
    if (isAnonymousListenerIdentity(comment)) return false;
    this.lastEventAt = Math.max(this.lastEventAt || 0, comment.at);
    this.commentCount += 1;
    if (comment.source === "initial") this.initialCommentCount += 1;
    this.comments.unshift(comment);
    this.comments = this.comments.slice(0, 200);

    const current = this.getUserStat(comment.userId, comment.nickname, comment.at, comment.signals);
    comment.earlyEntryHighlight = earlyEntryComment(current.explicitEntryDetection, comment);
    current.comments += 1;
    current.lastSeenAt = comment.at;
    this.userStats.set(current.userId, current);
    this.emitNormalized({ ...comment, type: "comment" });
    this.checkFirstVisitClaim(comment).catch(() => {});
    if(this.mode==='collector')greetings.event(this,comment).then(handled=>handled||this.checkBirthday(comment)).catch(()=>{});
    else this.checkBirthday(comment).catch(()=>{});
    this.broadcast("comment", {
      comment: this.decorateUserEvent(comment),
      summary: this.summary(),
      users: [this.realtimeUser(current)]
    });
    // AI runs after realtime delivery, without awaiting external services.
    liveAi.submit(this.id, comment);
    return true;
  }

  addGift(gift) {
    if (isAnonymousListenerIdentity(gift)) return false;
    this.lastEventAt = Math.max(this.lastEventAt || 0, gift.at);
    const repeatCount = Math.max(1, Number(gift.repeatCount || 1));
    const diamondCount = Math.max(0, Number(gift.diamondCount || 0));
    const totalDiamonds = repeatCount * diamondCount;
    const normalizedGift = {
      ...gift,
      repeatCount,
      diamondCount,
      totalDiamonds
    };

    this.giftCount += repeatCount;
    if (gift.source === "initial") this.initialGiftCount += repeatCount;
    this.giftDiamondTotal += totalDiamonds;
    this.gifts.unshift(normalizedGift);
    this.gifts = this.gifts.slice(0, 200);

    const user = this.getUserStat(gift.userId, gift.nickname, gift.at, gift.signals);
    // Freeze timing at receipt; first-visit judgment may arrive later.
    normalizedGift.earlyEntryGiftCandidate = withinEntryWindow(user.explicitEntryDetection, gift);
    user.gifts += repeatCount;
    user.diamonds += totalDiamonds;
    user.lastSeenAt = gift.at;
    if (normalizedGift.isHeartMe) {
      this.checkBirthdayCelebration(normalizedGift).catch(() => {});
      user.heartMeGiftCount = Number(user.heartMeGiftCount || 0) + repeatCount;
      user.heartMeToday = true;
      user.lastHeartMeAt = gift.at;
      user.heartMeHistoryKnown = Boolean(gift.heartMeHistoryKnown);
      user.pastHeartMeGiftCount = Math.max(0, Number(gift.pastHeartMeGiftCount || 0));
      user.lastPastHeartMeAt = gift.lastPastHeartMeAt || user.lastPastHeartMeAt || null;
      user.heartMeHistoryStatus = gift.heartMeHistoryKnown
        ? user.pastHeartMeGiftCount > 0 ? "returning" : "first_ever"
        : user.heartMeHistoryStatus || "unknown";
      user.heartMeStatus = nextHeartMeStatusForGift(gift.previousHeartMeStatus);
      user.heartMeStatusSource = gift.previousHeartMeStatus === "none"
        ? "heart_me_gift_new"
        : gift.previousHeartMeStatus === "active" || gift.previousHeartMeStatus === "inactive"
          ? "heart_me_gift_returning"
          : "heart_me_gift_today_unconfirmed";
      user.heartMeStatusAt = gift.at;
      user.heartMeLevel = Math.max(1, Number(user.heartMeLevel || 0));
    }
    this.userStats.set(user.userId, user);

    this.emitNormalized({ ...normalizedGift, type: "gift" });
    if(this.mode==='collector'&&!normalizedGift.slotExcluded)greetings.event(this,{...normalizedGift,type:'gift'});
    this.broadcast("gift", {
      gift: this.decorateUserEvent(normalizedGift),
      summary: this.summary(),
      users: [this.realtimeUser(user)]
    });
    return true;
  }

  addShare(share) {
    if (isAnonymousListenerIdentity(share)) return false;
    this.lastEventAt = Math.max(this.lastEventAt || 0, share.at);
    this.shareCount += 1;
    this.shares.unshift(share);
    this.shares = this.shares.slice(0, 200);

    const user = this.getUserStat(share.userId, share.nickname, share.at, share.signals);
    user.shares = Number(user.shares || 0) + 1;
    user.lastSeenAt = share.at;
    this.userStats.set(user.userId, user);
    this.emitNormalized({ ...share, type: "share" });
    this.broadcast("share", {
      share: this.decorateUserEvent(share),
      summary: this.summary(),
      users: [this.realtimeUser(user)]
    });
    return true;
  }

  async checkGiftExclusion(gift) {
    if (!this.recordingEnabled || isAnonymousListenerIdentity(gift)) return;
    let alert = null;
    let slotExcluded = true; // Never start a draw when the eligibility check failed.
    try {
      alert = await createGiftExclusionAlert(gift, userId => lookupGiftExclusion(eventStore, userId));
      slotExcluded = Boolean(alert);
    } catch (error) {
      console.warn("Gift exclusion check failed:", error.message);
    }
    // Decide before publishing the gift so the phone cannot start a slot first.
    if (alert) this.emitNormalized(alert);
    this.emitNormalized({ ...gift, _giftExclusionChecked: true,
      payload: { ...gift.payload, slotExcluded } });
  }

  async checkBirthdayCelebration(gift) {
    if (!this.recordingEnabled || !gift.isHeartMe || gift.source === "initial" || isAnonymousListenerIdentity(gift)) return false;
    const day=japanCalendarDay(gift.at || Date.now());
    if (day !== japanCalendarDay()) return false; // Do not celebrate a replay from yesterday.
    if (!await eventStore.claimBirthdayCelebration(this.username,String(gift.userId),day)) return false;
    this.emitNormalized({id:`birthday-celebration:${gift.userId}:${day}`,type:"birthday_celebration",
      userId:gift.userId,uniqueId:gift.uniqueId||"",nickname:gift.nickname||"TikTokユーザー",avatarUrl:gift.avatarUrl||"",
      text:"今日はあなたの誕生日！\nお誕生日おめでとう！🎉",at:Date.now(),source:gift.source||"live"});
    return true;
  }

  async checkBirthday(comment) {
    if (!this.recordingEnabled || comment.source === "initial") return;
    const birthday = comment.kogumaDate || parseBirthdayComment(comment.text);
    if (!birthday || isAnonymousListenerIdentity(comment)) return;
    this.birthdaySeen ||= new Set();
    const key = `${comment.userId}:${birthday}`;
    if (!comment.kogumaDate && this.birthdaySeen.has(key)) return;
    this.birthdaySeen.add(key);
    try {
      const result = await eventStore.registerBirthday(String(comment.userId),birthday);
      const text = result.birthday === birthday
        ? `誕生日を${birthdayLabel(birthday)}で登録しました！`
        : `登録済みは${birthdayLabel(result.birthday)}です。${birthdayLabel(birthday)}への変更は台帳で確認してください。`;
      this.emitNormalized({id:randomUUID(),type:"birthday_alert",userId:comment.userId,
        uniqueId:comment.uniqueId||"",nickname:comment.nickname||"TikTokユーザー",avatarUrl:comment.avatarUrl||"",
        text,at:Date.now(),source:comment.source||"live"});
      return result;
    } catch (error) { this.birthdaySeen.delete(key); throw error; }
  }

  async checkFirstVisitClaim(comment) {
    if (
      !this.recordingEnabled
      || comment.source === "initial"
      || !isFirstVisitClaim(comment.text)
    ) return false;

    const identityKey = String(comment.userId || comment.uniqueId || "").toLowerCase();
    if (
      !identityKey
      || this.firstVisitClaimPendingIds.has(identityKey)
      || this.firstVisitClaimAlertedIds.has(identityKey)
    ) return false;

    this.firstVisitClaimPendingIds.add(identityKey);
    try {
      // Entry-count caches alone cannot distinguish prior actions from entry-only visits.
      // Look up history only for a matching first-visit claim, excluding this LIVE.
      let history;
      const startedAt = Date.now();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        history = await eventStore.priorListenerHistory({
          sessionId: this.id,
          roomId: this.roomId,
          username: this.username,
          userId: comment.userId,
          uniqueId: comment.uniqueId,
        });
        if (history.known || !this.recordingEnabled || Date.now() - startedAt >= 30000) break;
        if (attempt < 2) await delay(500 * (attempt + 1));
      }
      if (!this.recordingEnabled) return false;
      if (!history.known || (!history.hasPriorInteraction && history.priorVisitCount < 3)) return false;

      this.firstVisitClaimAlertedIds.add(identityKey);
      const alert = {
        id: `first-claim:${comment.id || randomUUID()}`,
        type: "first_visit_claim_alert",
        userId: comment.userId,
        uniqueId: comment.uniqueId || "",
        nickname: comment.nickname || comment.uniqueId || "TikTokユーザー",
        avatarUrl: comment.avatarUrl || "",
        text: "初見ではありません",
        at: comment.at || Date.now(),
        source: comment.source || "live",
        payload: {
          originalComment: String(comment.text || "").slice(0, 300),
          priorVisitCount: history.priorVisitCount,
          lastPriorVisitAt: history.lastPriorVisitAt,
        },
      };
      this.emitNormalized(alert);
      this.broadcast("first_visit_claim_alert", { alert });
      return true;
    } finally {
      this.firstVisitClaimPendingIds.delete(identityKey);
    }
  }

  async checkSuperLurker(event) {
    if (
      !this.recordingEnabled
      || isAnonymousListenerIdentity(event)
      || event.source === "initial"
      || !SUPER_LURKER_ALERT_TYPES.has(event.type)
    ) return false;

    const identityKey = String(event.userId || event.uniqueId || "").toLowerCase();
    if (!identityKey || this.superLurkerPendingIds.has(identityKey) || this.superLurkerAlertedIds.has(identityKey)) {
      return false;
    }
    const lastCheckedAt = Number(this.superLurkerCheckedAt.get(identityKey) || 0);
    if (Date.now() - lastCheckedAt < 15000) return false;

    this.superLurkerPendingIds.add(identityKey);
    this.superLurkerCheckedAt.set(identityKey, Date.now());
    try {
      const flags = await eventStore.listenerManagementFlags({
        userId: event.userId,
        uniqueId: event.uniqueId,
      });
      if (!flags.known || !flags.isSuperLurker) return false;

      this.superLurkerAlertedIds.add(identityKey);
      const alert = {
        id: `super-lurker:${this.id}:${flags.userId || identityKey}`,
        type: "super_lurker_alert",
        userId: flags.userId || event.userId || "",
        uniqueId: event.uniqueId || flags.uniqueId || "",
        nickname: event.nickname || flags.nickname || event.uniqueId || flags.uniqueId || "TikTokユーザー",
        avatarUrl: event.avatarUrl || (flags.avatarCached ? `/api/listeners/avatar/${encodeURIComponent(flags.userId)}` : flags.avatarUrl) || "",
        text: "スーパー潜り人！",
        at: event.at || Date.now(),
        source: event.source || "live",
        payload: { triggerType: event.type },
      };
      this.emitNormalized(alert);
      this.broadcast("super_lurker_alert", { alert });
      return true;
    } finally {
      this.superLurkerPendingIds.delete(identityKey);
    }
  }

  emitNormalized(event) {
    if (!this.recordingEnabled) return;
    // TikFinity can occasionally emit member events with no TikTok identity.
    // They are useful for transport diagnostics but must never become a
    // listener, visit, rank, or alert under the shared placeholder "unknown".
    if (isAnonymousListenerIdentity(event)) return;
    event.serverReceivedAt ||= Date.now();
    if (event.type === "gift" && !event._giftExclusionChecked && isExcludedPerformanceGift(event)) {
      this.checkGiftExclusion(event).catch((error) => console.warn("Gift exclusion delivery failed:", error.message));
      return;
    }
    if(event.type==='join'&&this.mode==='collector')greetings.event(this,event);
    publishRealtimeIntegrationEvent(this, event);
    if(this.mode==='collector')friends?.accept(this,event,greetings.activeDisplay(this.username));
    if (event?.type !== "super_lurker_alert") this.checkSuperLurker(event).catch(() => {});
    this.queueDatabaseEvent(event);
    // Coalesce this HTTP batch into one durable append, without holding SSE.
    queueMicrotask(() => this.flushPendingDatabaseEvents().catch(() => {}));
    liveCue.publish(event);
  }

  enqueuePersistence(event) {
    const queue = CRITICAL_PERSISTENCE_TYPES.has(event?.type)
      ? this.persistenceQueues.critical
      : this.persistenceQueues.background;
    queue.push(event);
    this.drainPersistenceQueue();
  }

  async persistQueuedEvent(event) {
    event.persistenceStartedAt = Date.now();
    const stored = await eventStore.recordEvent(this, event).catch(() => false);
    event.persistedAt = Date.now();
    if (!stored) return this.queueDatabaseEvent(event);
    this.noteIngestion("stored", event.type);
    this.notePipelineLatency(event);
    if (event.type === 'room_user_visit') {
      const user = this.userStats.get(event.userId);
      if (user) this.recordVisit(user,event.at,'roomUser');
    }
    cacheListenerAvatar(event.userId, event.avatarUrl).catch(() => {});
  }

  drainPersistenceQueue() {
    // One write per lane, never two updates to the same listener. A newly
    // arrived critical event can start even while the other lane is waiting.
    const launch = () => {
      if (!eventStore.status().ready) return;
      for (const lane of ['critical','background']) {
        const queue = this.persistenceQueues[lane];
        const event = queue[0];
        if (!event || this.activeWrites.has(lane)) continue;
        const other = this.activeWrites.get(lane === 'critical' ? 'background' : 'critical')?.event;
        if (other && (!other.userId || !event.userId || other.userId === event.userId ||
          (other.uniqueId && event.uniqueId && other.uniqueId.toLowerCase() === event.uniqueId.toLowerCase()))) continue;
        queue.shift();
        const promise = this.persistQueuedEvent(event).finally(() => {
          this.activeWrites.delete(lane);
          launch();
        });
        this.activeWrites.set(lane, {event, promise});
        this.trackPersistence(promise);
      }
    };
    launch();
    if (this.persistenceWorkerPromise) return this.persistenceWorkerPromise;
    const worker = (async () => {
      while (this.activeWrites.size) {
        await Promise.allSettled([...this.activeWrites.values()].map(item => item.promise));
      }
      if (!eventStore.status().ready) {
        for (const queue of Object.values(this.persistenceQueues)) {
          for (const queued of queue.splice(0)) this.queueDatabaseEvent(queued);
        }
      }
    })();
    this.persistenceWorkerPromise = worker;
    this.trackPersistence(worker);
    worker.finally(() => {
      if (this.persistenceWorkerPromise === worker) this.persistenceWorkerPromise = null;
      if (this.persistenceQueues.critical.length || this.persistenceQueues.background.length) {
        this.drainPersistenceQueue();
      }
    }).catch(() => {});
    return worker;
  }

  trackPersistence(promise) {
    const tracked = Promise.resolve(promise);
    this.persistencePromises.add(tracked);
    tracked.finally(() => this.persistencePromises.delete(tracked)).catch(() => {});
    return tracked;
  }

  async awaitCollectorDurability() {
    if (!this.recordingEnabled) return true;
    // Only acknowledge a COMMITTED inbox write, never just a healthy DB.
    // Listener aggregation continues independently after this returns.
    await this.flushPendingDatabaseEvents();
    return eventStore.status().ready && this.pendingDatabaseEvents.length === 0;
  }

  queueDatabaseEvent(event) {
    const key = `${event?.type || ""}:${event?.id || ""}`;
    if (key !== ":" && this.pendingDatabaseEvents.some((item) => item.key === key)) return false;
    this.pendingDatabaseEvents.push({ key, event: { ...event } });
    this.noteIngestion("queued", event?.type);
    return true;
  }

  async flushPendingDatabaseEvents() {
    if (this.databaseFlushPromise) return this.databaseFlushPromise;
    this.databaseFlushPromise = (async () => {
      while (this.pendingDatabaseEvents.length && eventStore.status().ready) {
        const batch = this.pendingDatabaseEvents.slice(0, 250);
        if (!await eventStore.stageEvents(this, batch.map(item => item.event))) break;
        this.pendingDatabaseEvents.splice(0, batch.length);
        for (const pending of batch) {
          pending.event.durableAt = Date.now();
          this.enqueuePersistence(pending.event);
        }
      }
      return this.pendingDatabaseEvents.length === 0;
    })();
    try {
      return await this.databaseFlushPromise;
    } finally {
      this.databaseFlushPromise = null;
    }
  }

  persistSession(options) {
    if (!this.recordingEnabled) return;
    eventStore.saveSession(this, options).catch(() => {});
  }

  noteIngestion(kind, rawType = "unknown") {
    const type = String(rawType || "unknown").slice(0, 40) || "unknown";
    const now = Date.now();
    if (kind === "accepted") {
      this.ingestionStats.accepted += 1;
      this.ingestionStats.acceptedByType[type] = Number(this.ingestionStats.acceptedByType[type] || 0) + 1;
      this.ingestionStats.lastAcceptedAt = now;
    } else if (kind === "duplicate") {
      this.ingestionStats.duplicate += 1;
      this.ingestionStats.duplicateByType[type] = Number(this.ingestionStats.duplicateByType[type] || 0) + 1;
    } else if (kind === "stored") {
      this.ingestionStats.stored += 1;
      this.ingestionStats.storedByType[type] = Number(this.ingestionStats.storedByType[type] || 0) + 1;
      this.ingestionStats.lastStoredAt = now;
    } else if (kind === "queued") {
      this.ingestionStats.queuedTotal += 1;
      this.ingestionStats.queuedByType[type] = Number(this.ingestionStats.queuedByType[type] || 0) + 1;
      this.ingestionStats.lastQueuedAt = now;
    }
  }

  notePipelineLatency(event = {}) {
    const type = String(event.type || "unknown").slice(0, 40) || "unknown";
    const collectorReceivedAt = pipelineTimestamp(event.collectorReceivedAt);
    const collectorQueuedAt = pipelineTimestamp(event.collectorQueuedAt);
    const serverReceivedAt = pipelineTimestamp(event.serverReceivedAt);
    const persistenceStartedAt = pipelineTimestamp(event.persistenceStartedAt);
    const persistedAt = pipelineTimestamp(event.persistedAt) || Date.now();
    const sample = {
      collectorReceivedAt,
      collectorQueuedAt,
      serverReceivedAt,
      persistenceStartedAt,
      persistedAt,
      durableCommitMs: serverReceivedAt && pipelineTimestamp(event.durableAt)
        ? Math.max(0, event.durableAt - serverReceivedAt) : null,
      collectorToServerMs: collectorReceivedAt && serverReceivedAt ? Math.max(0, serverReceivedAt - collectorReceivedAt) : null,
      collectorQueueMs: collectorReceivedAt && collectorQueuedAt ? Math.max(0, collectorQueuedAt - collectorReceivedAt) : null,
      persistenceQueueMs: serverReceivedAt && persistenceStartedAt ? Math.max(0, persistenceStartedAt - serverReceivedAt) : null,
      persistenceWriteMs: persistenceStartedAt ? Math.max(0, persistedAt - persistenceStartedAt) : null,
      totalToPersistMs: collectorReceivedAt ? Math.max(0, persistedAt - collectorReceivedAt) : null
    };
    this.ingestionStats.lastPipelineByType[type] = sample;
    const samples = this.pipelineLatencySamplesByType[type] || [];
    samples.push(sample);
    if (samples.length > 300) samples.splice(0, samples.length - 300);
    this.pipelineLatencySamplesByType[type] = samples;
  }

  pipelineLatencySnapshot() {
    return Object.fromEntries(Object.entries(this.pipelineLatencySamplesByType).map(([type, samples]) => [
      type,
      {
        sampleWindow: "latest-300-per-type",
        durableCommitMs: summarizeLatencyMetric(samples, "durableCommitMs"),
        collectorToServerMs: summarizeLatencyMetric(samples, "collectorToServerMs"),
        persistenceQueueMs: summarizeLatencyMetric(samples, "persistenceQueueMs"),
        persistenceWriteMs: summarizeLatencyMetric(samples, "persistenceWriteMs"),
        totalToPersistMs: summarizeLatencyMetric(samples, "totalToPersistMs")
      }
    ]));
  }

  updateCollectorDiagnostics(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const cleanCounts = (value) => Object.fromEntries(
      Object.entries(value && typeof value === "object" ? value : {})
        .slice(0, 80)
        .map(([key, count]) => [String(key).slice(0, 60), Math.max(0, Number(count) || 0)])
    );
    const receipt = raw.receipt && typeof raw.receipt === "object" && !Array.isArray(raw.receipt)
      ? raw.receipt
      : {};
    const cleanText = (value, limit = 300) => String(value || "").slice(0, limit);
    this.collectorDiagnostics = {
      startedAt: raw.startedAt || null,
      updatedAt: raw.updatedAt || Date.now(),
      receivedByType: cleanCounts(raw.receivedByType),
      forwardedByType: cleanCounts(raw.forwardedByType),
      unknownByType: cleanCounts(raw.unknownByType),
      roomUserVisits: {
        enabled:raw.roomUserVisits?.enabled===true,
        stayEnabled:raw.roomUserVisits?.stayEnabled===true,
        // Only publish fixed codes, never local paths or config/error contents.
        configStatus:['unchecked','missing','read-error','invalid-json','invalid-values','disabled','enabled','module-missing'].includes(raw.roomUserVisits?.configStatus)
          ? raw.roomUserVisits.configStatus : 'unknown',
        configInvalidField:['root','enabled','trackStay'].includes(raw.roomUserVisits?.configInvalidField)
          ? raw.roomUserVisits.configInvalidField : '',
        stopReason:['','config-unchecked','config-missing','config-read-error','config-invalid-json','config-invalid-values','disabled','track-stay-disabled','module-missing'].includes(raw.roomUserVisits?.stopReason)
          ? raw.roomUserVisits.stopReason : 'unknown',
        configCheckedAt:pipelineTimestamp(raw.roomUserVisits?.configCheckedAt),
        configChangedAt:pipelineTimestamp(raw.roomUserVisits?.configChangedAt),
        lastReceivedAt:pipelineTimestamp(raw.roomUserVisits?.lastReceivedAt),
        stayQueued:Math.max(0,Number(raw.roomUserVisits?.stayQueued)||0),
        stayWriteFailures:Math.max(0,Number(raw.roomUserVisits?.stayWriteFailures)||0),
        rankingFrames:Math.max(0,Number(raw.roomUserVisits?.rankingFrames)||0),
        verifiedRoomFrames:Math.max(0,Number(raw.roomUserVisits?.verifiedRoomFrames)||0),
        roomLookupStatus:cleanText(raw.roomUserVisits?.roomLookupStatus,32),
        snapshots:Math.max(0,Number(raw.roomUserVisits?.snapshots)||0),
        candidates:Math.max(0,Number(raw.roomUserVisits?.candidates)||0),
        queued:Math.max(0,Number(raw.roomUserVisits?.queued)||0),
        duplicate:Math.max(0,Number(raw.roomUserVisits?.duplicate)||0),
        missingRoomId:Math.max(0,Number(raw.roomUserVisits?.missingRoomId)||0),
        invalidIdentity:Math.max(0,Number(raw.roomUserVisits?.invalidIdentity)||0),
        lastRoomId:cleanText(raw.roomUserVisits?.lastRoomId,100),
        lastSnapshotAt:pipelineTimestamp(raw.roomUserVisits?.lastSnapshotAt),
      },
      serverAccepted: Math.max(0, Number(raw.serverAccepted) || 0),
      serverDropped: Math.max(0, Number(raw.serverDropped) || 0),
      pendingEvents: Math.max(0, Number(raw.pendingEvents) || 0),
      oldestQueuedAt: pipelineTimestamp(raw.oldestQueuedAt),
      lastDeliveryFailure: raw.lastDeliveryFailure && typeof raw.lastDeliveryFailure === 'object' ? {
        at: pipelineTimestamp(raw.lastDeliveryFailure.at),
        kind: cleanText(raw.lastDeliveryFailure.kind, 30),
        httpStatus: Number(raw.lastDeliveryFailure.httpStatus) || null,
        errorType: cleanText(raw.lastDeliveryFailure.errorType, 80),
        pending: Math.max(0, Number(raw.lastDeliveryFailure.pending) || 0),
        recoveredAt: pipelineTimestamp(raw.lastDeliveryFailure.recoveredAt)
      } : null,
      pendingReceiptEvents: Math.max(0, Number(raw.pendingReceiptEvents) || 0),
      transport: cleanText(raw.transport,30),
      renderState: cleanText(raw.renderState,30),
      lastRenderSuccessAt: cleanText(raw.lastRenderSuccessAt,80),
      renderRetryAt: cleanText(raw.renderRetryAt,80),
      receipt: {
        reachable: receipt.reachable === true,
        printerReady: receipt.printerReady === true,
        printerVerified: receipt.printerVerified === true,
        printer: cleanText(receipt.printer, 100),
        tikfinity: cleanText(receipt.tikfinity, 40),
        queueCount: Math.max(0, Number(receipt.queueCount) || 0),
        unconfirmed: Math.max(-1, Number(receipt.unconfirmed) || 0),
        sharedReceiptPendingCount: Math.max(0, Number(receipt.sharedReceiptPendingCount) || 0),
        lastPrintAt: cleanText(receipt.lastPrintAt, 80),
        lastPrintError: cleanText(receipt.lastPrintError, 300),
        checkedAt: cleanText(receipt.checkedAt, 80)
      }
    };
  }

  ingestionDiagnosticsSnapshot() {
    return {
      ...this.ingestionStats,
      acceptedByType: { ...this.ingestionStats.acceptedByType },
      duplicateByType: { ...this.ingestionStats.duplicateByType },
      storedByType: { ...this.ingestionStats.storedByType },
      queuedByType: { ...this.ingestionStats.queuedByType },
      lastPipelineByType: { ...this.ingestionStats.lastPipelineByType },
      pipelineLatencyByType: this.pipelineLatencySnapshot(),
      pendingDatabaseEvents: this.pendingDatabaseEvents.length,
      criticalPersistenceQueued: this.persistenceQueues.critical.length,
      backgroundPersistenceQueued: this.persistenceQueues.background.length,
      criticalVisitChecksQueued: this.visitCheckQueues.critical.length,
      backgroundVisitChecksQueued: this.visitCheckQueues.background.length,
      lastVisitJudgmentWaitMs: this.lastVisitJudgmentWaitMs || 0,
      maxVisitJudgmentWaitMs: this.maxVisitJudgmentWaitMs || 0,
      oldestVisitCheckWaitMs: Math.max(0, ...[...this.pendingVisitChecks.values()].map((pending) => Date.now() - (pending.queuedAt || Date.now()))),
      collector: this.collectorDiagnostics ? {
        ...this.collectorDiagnostics,
        receivedByType: { ...this.collectorDiagnostics.receivedByType },
        forwardedByType: { ...this.collectorDiagnostics.forwardedByType },
        unknownByType: { ...this.collectorDiagnostics.unknownByType }
      } : null
    };
  }

  getUserStat(rawUserId, rawNickname, at, signals = null) {
    const nickname = cleanDisplayName(rawNickname || rawUserId || "unknown");
    const displayKey = displayNameKey(nickname);
    const suppliedId = cleanUserId(rawUserId || "");
    const hasStableId = suppliedId && suppliedId !== "unknown" && suppliedId !== cleanUserId(nickname);
    const existingId = hasStableId ? "" : this.displayNameIndex.get(displayKey);
    const userId = suppliedId || existingId || cleanUserId(nickname);
    this.displayNameIndex.set(displayKey, userId);

    const current = this.userStats.get(userId) || {
      userId,
      nickname,
      comments: 0,
      gifts: 0,
      shares: 0,
      diamonds: 0,
      firstSeenAt: at,
      lastSeenAt: at,
      hasJoined: false,
      firstJoinAt: null,
      lastJoinAt: null,
      entryEventCount: 0,
      visitHistoryKnown: false,
      visitHistoryStatus: "unknown",
      visitCount: 0,
      quietReturnHighlight: false,
      visitSource: "",
      firstVisitAt: null,
      lastVisitAt: null,
      previousVisitAt: null,
      followedToday: false,
      followedAt: null,
      isFollowingHost: null,
      followStatus: "unknown",
      followStatusRaw: null,
      followStatusSource: "",
      heartMeStatus: "unknown",
      heartMeStatusRaw: null,
      heartMeStatusSource: "",
      heartMeStatusAt: null,
      heartMeLevel: 0,
      heartMeToday: false,
      heartMeGiftCount: 0,
      lastHeartMeAt: null,
      heartMeHistoryKnown: false,
      heartMeHistoryStatus: "unknown",
      pastHeartMeGiftCount: 0,
      lastPastHeartMeAt: null
    };
    current.nickname = nickname || current.nickname;
    current.firstSeenAt = Math.min(current.firstSeenAt, at);
    current.lastSeenAt = Math.max(current.lastSeenAt, at);
    applyUserSignals(current, signals, at);
    return current;
  }

  secondarySummary({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - this.secondarySummaryUpdatedAt < SECONDARY_SUMMARY_INTERVAL_MS) {
      return this.secondarySummaryCache;
    }
    const users = [...this.userStats.values()];
    this.secondarySummaryCache = {
      followedTodayCount: users.filter((user) => user.followedToday).length,
      heartMeStats: summarizeHeartMe(users),
      followStats: summarizeFollowStatus(users)
    };
    this.secondarySummaryUpdatedAt = now;
    return this.secondarySummaryCache;
  }

  summary(message = "") {
    this.touch();
    if (message) this.notice = message;
    const secondary = this.secondarySummary();
    return {
      id: this.id,
      username: this.username,
      displayName: this.displayName,
      roomId: this.roomId,
      provider: this.provider,
      mode: this.mode,
      status: this.status,
      errorCode: this.errorCode,
      message: message || this.notice,
      startedAt: this.startedAt,
      connectedAt: this.connectedAt,
      lastEventAt: this.lastEventAt,
      stoppedAt: this.stoppedAt,
      elapsedSeconds: Math.floor(((this.stoppedAt || Date.now()) - this.startedAt) / 1000),
      commentCount: this.commentCount,
      initialCommentCount: this.initialCommentCount,
      giftCount: this.giftCount,
      initialGiftCount: this.initialGiftCount,
      initialEventCount: this.initialCommentCount + this.initialGiftCount,
      giftDiamondTotal: this.giftDiamondTotal,
      shareCount: this.shareCount,
      followedTodayCount: secondary.followedTodayCount,
      heartMeStats: secondary.heartMeStats,
      followStats: secondary.followStats,
      viewerStats: { ...this.viewerStats }
    };
  }

  realtimeUser(user) {
    return { ...user, screenshotRecorded:Boolean(screenshotWatch.match(this.username,user)), contributionRank: this.viewerRanks.rank(user.userId), creatorLeague: viewerLeagues.get(user.uniqueId), coins60d:this.viewerCoins.get(user.userId) };
  }

  snapshot(message = "") {
    this.touch();
    if (message) this.notice = message;
    const secondary = this.secondarySummary({ force: true });
    const users = [...this.userStats.values()];
    const topUsers = [...users]
      .sort((a, b) => b.comments - a.comments || b.gifts - a.gifts || b.lastSeenAt - a.lastSeenAt)
      .slice(0, 30);
    const visitors = [...users]
      .filter((user) => user.hasJoined)
      .sort((a, b) => Number(b.lastJoinAt || b.firstJoinAt || 0) - Number(a.lastJoinAt || a.firstJoinAt || 0) || b.lastSeenAt - a.lastSeenAt)
      .slice(0, 200);
    return {
      id: this.id,
      username: this.username,
      displayName: this.displayName,
      roomId: this.roomId,
      provider: this.provider,
      mode: this.mode,
      status: this.status,
      errorCode: this.errorCode,
      message: message || this.notice,
      startedAt: this.startedAt,
      connectedAt: this.connectedAt,
      lastEventAt: this.lastEventAt,
      stoppedAt: this.stoppedAt,
      elapsedSeconds: Math.floor(((this.stoppedAt || Date.now()) - this.startedAt) / 1000),
      commentCount: this.commentCount,
      initialCommentCount: this.initialCommentCount,
      giftCount: this.giftCount,
      initialGiftCount: this.initialGiftCount,
      initialEventCount: this.initialCommentCount + this.initialGiftCount,
      giftDiamondTotal: this.giftDiamondTotal,
      shareCount: this.shareCount,
      comments: this.comments.map((comment) => this.decorateUserEvent(comment)),
      attentionAlerts: attentionAlerts.active(this.id),
      welcomeAlerts: welcomeAlerts.active(this.id),
      screenshotAlerts: screenshotWatch.active(this.id),
      gifts: this.gifts.map((gift) => this.decorateUserEvent(gift)),
      shares: this.shares.map((share) => this.decorateUserEvent(share)),
      topUsers: topUsers.map(user => this.realtimeUser(user)),
      visitors: visitors.map(user => this.realtimeUser(user)),
      followedTodayCount: secondary.followedTodayCount,
      heartMeStats: secondary.heartMeStats,
      followStats: secondary.followStats,
      viewerStats: this.viewerStats,
      ingestionDiagnostics: this.ingestionDiagnosticsSnapshot(),
      recordingEnabled: this.recordingEnabled,
      preview: !this.recordingEnabled
    };
  }

  decorateUserEvent(event) {
    const user = this.userStats.get(event.userId);
    return { ...event, ...(user ? userDisplayState(user) : {}), screenshotRecorded:Boolean(screenshotWatch.match(this.username,user||event)), contributionRank: this.viewerRanks.rank(event.userId), creatorLeague: viewerLeagues.get(user?.uniqueId || event.uniqueId), coins60d:this.viewerCoins.get(event.userId) };
  }

  broadcast(type, payload) {
    this.emit("event", { type, payload });
  }

  broadcastSummary(message = "") {
    this.broadcast("status", { summary: this.summary(message) });
  }

  broadcastPresence(users = []) {
    for (const user of users.filter(Boolean)) this.pendingPresenceUsers.set(user.userId, user);
    if (this.presenceBroadcastTimer) return;
    const waitMs = Math.max(0, PRESENCE_BROADCAST_INTERVAL_MS - (Date.now() - this.lastPresenceBroadcastAt));
    this.presenceBroadcastTimer = setTimeout(() => this.flushPresenceBroadcast(), waitMs);
    this.presenceBroadcastTimer.unref?.();
  }

  flushPresenceBroadcast() {
    if (this.presenceBroadcastTimer) clearTimeout(this.presenceBroadcastTimer);
    this.presenceBroadcastTimer = null;
    if (this.stoppedAt) return;
    const users = [...this.pendingPresenceUsers.values()];
    this.pendingPresenceUsers.clear();
    this.lastPresenceBroadcastAt = Date.now();
    this.broadcast("presence", {
      summary: this.summary(),
      users: users.map((user) => this.realtimeUser(user))
    });
  }

  currentEventSource() {
    return this.isConnectingWithInitialData || Date.now() < this.initialDataUntil ? "initial" : "live";
  }

  touch() {
    this.lastAccessAt = Date.now();
  }

  fail(message, errorCode = "") {
    this.mode = "error";
    this.status = "stopped";
    this.errorCode = errorCode;
    if (errorCode === "rate_limited") {
      connectionPauseUntil = Math.max(connectionPauseUntil, nextConnectionWindow(Date.now()));
    }
    this.stoppedAt = Date.now();
    this.persistSession({ autoResume: false });
    this.broadcastSummary(message);
  }

  stop(message = "停止しました。") {
    if (liveAi.states.has(this.id)) liveAi.configure(this.id, false);
    this.viewerCoins.close();
    if (this.stoppedAt) return;
    this.stoppedAt = Date.now();
    if (this.presenceBroadcastTimer) clearTimeout(this.presenceBroadcastTimer);
    this.presenceBroadcastTimer = null;
    this.status = this.status === "ended" ? "ended" : "stopped";
    if (this.connection?.disconnect) {
      Promise.resolve(this.connection.disconnect()).catch(() => {});
    }
    this.persistSession({ autoResume: false });
    this.broadcastSummary(message);
  }

  toCsv() {
    const rows = [["type", "source", "time", "user_id", "nickname", "text_or_gift", "count", "diamonds", "followed_today", "follows_host", "heart_me_status", "heart_me_level"]];
    for (const comment of [...this.comments].reverse()) {
      const user = this.userStats.get(comment.userId);
      rows.push([
        "comment",
        comment.source || "live",
        new Date(comment.at).toISOString(),
        comment.userId,
        comment.nickname,
        comment.text,
        "",
        "",
        user?.followedToday ? "yes" : "",
        user?.isFollowingHost === null ? "" : user?.isFollowingHost ? "yes" : "no",
        user?.heartMeStatus || "",
        user?.heartMeLevel || ""
      ]);
    }
    for (const gift of [...this.gifts].reverse()) {
      const user = this.userStats.get(gift.userId);
      rows.push([
        "gift",
        gift.source || "live",
        new Date(gift.at).toISOString(),
        gift.userId,
        gift.nickname,
        gift.giftName || gift.giftId,
        gift.repeatCount,
        gift.totalDiamonds,
        user?.followedToday ? "yes" : "",
        user?.isFollowingHost === null ? "" : user?.isFollowingHost ? "yes" : "no",
        user?.heartMeStatus || "",
        user?.heartMeLevel || ""
      ]);
    }
    for (const share of [...this.shares].reverse()) {
      const user = this.userStats.get(share.userId);
      rows.push([
        "share",
        share.source || "live",
        new Date(share.at).toISOString(),
        share.userId,
        share.nickname,
        share.label || "share",
        1,
        "",
        user?.followedToday ? "yes" : "",
        user?.isFollowingHost === null ? "" : user?.isFollowingHost ? "yes" : "no",
        user?.heartMeStatus || "",
        user?.heartMeLevel || ""
      ]);
    }
    return "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  }
}

async function loadTikTokConnector() {
  try {
    const mod = await import("tiktok-live-connector");
    const Connection = mod.TikTokLiveConnection || mod.WebcastPushConnection || mod.default?.TikTokLiveConnection || mod.default?.WebcastPushConnection;
    return Connection ? { Connection, events: mod.WebcastEvent || {} } : null;
  } catch {
    return null;
  }
}

async function fetchStreamerProfile(username) {
  const connector = await loadTikTokConnector();
  if (!connector) {
    throw new Error("tiktok-live-connector が未導入のため、名前を取得できません。");
  }

  const connection = new connector.Connection(username, {
    processInitialData: false,
    fetchRoomInfoOnConnect: false,
    enableExtendedGiftInfo: false,
    enableRequestPolling: false,
    connectWithUniqueId: false,
    logFetchFallbackErrors: true,
    webClientOptions: { timeout: 10000 },
    websocketOptions: { timeout: 10000 },
    wsClientOptions: { timeout: 10000 }
  });

  let roomInfo = null;
  const errors = [];
  try {
    if (typeof connection.webClient?.fetchRoomInfoFromHtml === "function") {
      try {
        roomInfo = await connection.webClient.fetchRoomInfoFromHtml({ uniqueId: username });
      } catch (error) {
        errors.push(error);
      }
    }
    if (!roomInfo && typeof connection.webClient?.fetchRoomInfoFromApiLive === "function") {
      try {
        roomInfo = await connection.webClient.fetchRoomInfoFromApiLive({ uniqueId: username });
      } catch (error) {
        errors.push(error);
      }
    }
    if (!roomInfo && typeof connection.fetchRoomInfo === "function") {
      try {
        roomInfo = await connection.fetchRoomInfo();
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    await Promise.resolve(connection.disconnect?.()).catch(() => {});
  }
  if (!roomInfo) {
    throw errors[0] || new Error("表示名を取得できませんでした。");
  }

  const displayName = displayNameFromRoomInfo(roomInfo, username);
  return {
    username,
    displayName,
    ok: displayNameKey(displayName) !== displayNameKey(username),
    fetchedAt: Date.now()
  };
}

function displayNameFromRoomInfo(roomInfo, fallback) {
  const candidates = [
    roomInfo?.user?.nickname,
    roomInfo?.owner?.nickname,
    roomInfo?.ownerUser?.nickname,
    roomInfo?.streamer?.nickname,
    roomInfo?.data?.user?.nickname,
    roomInfo?.data?.owner?.nickname,
    roomInfo?.data?.ownerUser?.nickname,
    roomInfo?.data?.streamer?.nickname,
    roomInfo?.data?.userInfo?.user?.nickname,
    roomInfo?.data?.userInfo?.nickname,
    roomInfo?.data?.liveRoomUserInfo?.user?.nickname,
    roomInfo?.data?.liveRoomUserInfo?.owner?.nickname,
    roomInfo?.liveRoomUserInfo?.user?.nickname,
    roomInfo?.liveRoomUserInfo?.owner?.nickname
  ];
  const direct = candidates.find((value) => isUsableDisplayName(value));
  if (direct) return cleanDisplayName(direct);

  const nested = findNestedDisplayName(roomInfo);
  return nested ? cleanDisplayName(nested) : cleanDisplayName(fallback);
}

function findNestedDisplayName(value, depth = 0, seen = new Set()) {
  if (!value || typeof value !== "object" || depth > 4 || seen.has(value)) return "";
  seen.add(value);
  if (isUsableDisplayName(value.nickname)) return value.nickname;
  for (const child of Object.values(value)) {
    const nested = findNestedDisplayName(child, depth + 1, seen);
    if (nested) return nested;
  }
  return "";
}

function firstText(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim());
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

function applyUserSignals(user, signals, at) {
  if (!signals) return;
  const heartMe = signals.heartMe;
  if (heartMe?.status) {
    const currentStatus = user.heartMeStatus || "unknown";
    const keepNewToday = user.heartMeToday || currentStatus === "new_today";
    const keepKnownState = heartMe.status === "none" && !["unknown", "none"].includes(currentStatus);
    if (!keepNewToday && !keepKnownState) {
      user.heartMeStatus = heartMe.status;
    }
    user.heartMeStatusRaw = heartMe.rawStatus ?? user.heartMeStatusRaw;
    user.heartMeStatusSource = heartMe.source || user.heartMeStatusSource;
    user.heartMeStatusAt = at;
    if (Number.isFinite(heartMe.level)) {
      user.heartMeLevel = heartMe.level;
    }
  }

  const follow = signals.follow;
  if (follow?.status) {
    user.followStatus = follow.status;
    user.followStatusRaw = follow.rawStatus ?? user.followStatusRaw;
    user.followStatusSource = follow.source || user.followStatusSource;
    user.isFollowingHost = follow.isFollowingHost;
  }
}

function userSignalsFromRawUser(rawUser) {
  const profile = tiktokProfileFromUser(rawUser);
  return {
    heartMe: heartMeStateFromUser(rawUser),
    follow: followStateFromUser(rawUser, profile),
    profile
  };
}

function followStateFromUser(rawUser, profile = tiktokProfileFromUser(rawUser)) {
  if (!rawUser || typeof rawUser !== "object") return null;
  if (!profile.followStatus) return null;
  return {
    status: profile.followStatus,
    rawStatus: profile.followStatusRaw,
    isFollowingHost: profile.followStatus === "following",
    source: "follow_info"
  };
}

function userDisplayState(user) {
  return {
    followedToday: Boolean(user.followedToday),
    isFollowingHost: user.isFollowingHost,
    followStatus: user.followStatus,
    followStatusRaw: user.followStatusRaw,
    heartMeStatus: user.heartMeStatus,
    heartMeStatusSource: user.heartMeStatusSource,
    heartMeLevel: user.heartMeLevel,
    heartMeToday: Boolean(user.heartMeToday),
    heartMeGiftCount: Number(user.heartMeGiftCount || 0),
    lastHeartMeAt: user.lastHeartMeAt,
    heartMeHistoryKnown: Boolean(user.heartMeHistoryKnown),
    heartMeHistoryStatus: user.heartMeHistoryStatus || "unknown",
    pastHeartMeGiftCount: Number(user.pastHeartMeGiftCount || 0),
    lastPastHeartMeAt: user.lastPastHeartMeAt,
    visitHistoryKnown: Boolean(user.visitHistoryKnown),
    visitHistoryStatus: user.visitHistoryStatus || "unknown",
    visitCount: Number(user.visitCount || 0),
    quietReturnHighlight: user.quietReturnHighlight === true,
    firstVisitAt: user.firstVisitAt,
    lastVisitAt: user.lastVisitAt,
    previousVisitAt: user.previousVisitAt
  };
}

function summarizeHeartMe(users) {
  return users.reduce((summary, user) => {
    const key = user.heartMeStatus || "unknown";
    summary[key] = Number(summary[key] || 0) + 1;
    return summary;
  }, { active: 0, new_today: 0, inactive: 0, none: 0, unknown: 0 });
}

function summarizeFollowStatus(users) {
  return users.reduce((summary, user) => {
    if (user.isFollowingHost === true) summary.following += 1;
    else if (user.isFollowingHost === false) summary.notFollowing += 1;
    else summary.unknown += 1;
    if (user.followedToday) summary.followedToday += 1;
    return summary;
  }, { following: 0, notFollowing: 0, unknown: 0, followedToday: 0 });
}

function personFromEvent(data) {
  const nestedMessage = data.memberMessage || data.likeMessage || data.chatMessage || data.giftMessage || {};
  const rawUser = data.user || data.userInfo || data.viewer || data.author || data.data?.user || nestedMessage.user || data;
  const nickname = data.nickname || rawUser?.nickname || rawUser?.uniqueId || data.uniqueId || "unknown";
  const userId = rawUser?.id || rawUser?.userId || rawUser?.uniqueId || data.uniqueId || nickname;
  return {
    userId: cleanUserId(userId),
    uniqueId: cleanDisplayName(rawUser?.uniqueId || data.uniqueId || "").replace(/^unknown$/, ""),
    nickname: cleanDisplayName(nickname),
    avatarUrl: avatarUrlFromUser(rawUser),
    signals: userSignalsFromRawUser(rawUser)
  };
}

function isAnonymousListenerIdentity(value = {}) {
  const userId = String(value.userId || "").trim().toLowerCase();
  const uniqueId = String(value.uniqueId || "").trim().replace(/^@/, "").toLowerCase();
  const nickname = String(value.nickname || "").trim().toLowerCase();
  const missing = (part) => !part || part === "unknown";
  return missing(userId) && missing(uniqueId) && missing(nickname);
}

function parseGiftEvent(data, knownHeartMeGiftIds = []) {
  const person = personFromEvent(data);
  const extended = data.extendedGiftInfo || data.giftDetails || data.gift || {};
  const diamondCount = Number(
    data.diamondCount ||
    data.diamond_count ||
    data.repeatDiamondCount ||
    extended.diamond_count ||
    extended.diamondCount ||
    extended.cost ||
    0
  );
  return {
    id: data.msgId || randomUUID(),
    userId: person.userId,
    uniqueId: person.uniqueId,
    nickname: person.nickname,
    avatarUrl: person.avatarUrl,
    giftId: String(data.giftId || extended.id || ""),
    giftName: data.giftName || extended.name || data.giftId || "ギフト",
    giftImageUrl: giftImageUrlFromEvent(data, extended),
    repeatCount: Number(data.repeatCount || data.repeat_count || 1),
    diamondCount,
    isHeartMe: isHeartMeGift(data, extended, knownHeartMeGiftIds),
    signals: person.signals,
    at: eventTime(data)
  };
}

function parseShareEvent(data) {
  const person = personFromEvent(data);
  return {
    id: data.msgId || randomUUID(),
    userId: person.userId,
    uniqueId: person.uniqueId,
    nickname: person.nickname,
    avatarUrl: person.avatarUrl,
    label: shareEventLabel(data),
    signals: person.signals,
    at: Date.now()
  };
}

function shareEventLabel(data) {
  return firstText(
    data.label,
    data.displayType,
    data.common?.displayText?.displayType,
    data.common?.displayText?.defaultPattern,
    data.common?.displayText?.key,
    "シェア"
  );
}

function isFollowEvent(data) {
  const text = [
    data.displayType,
    data.label,
    data.type,
    data.action,
    data.event,
    data.socialType,
    data.socialAction,
    data.common?.displayText?.displayType,
    data.common?.displayText?.defaultPattern,
    data.common?.displayText?.key,
    data.common?.method
  ].filter(Boolean).join(" ").toLowerCase();
  return /follow|フォロー/.test(text);
}

function isShareEvent(data) {
  const text = [
    data.displayType,
    data.label,
    data.type,
    data.action,
    data.event,
    data.socialType,
    data.socialAction,
    data.common?.displayText?.displayType,
    data.common?.displayText?.defaultPattern,
    data.common?.displayText?.key,
    data.common?.method
  ].filter(Boolean).join(" ").toLowerCase();
  return /share|シェア|共有/.test(text);
}

function eventTime(data) {
  const nestedMessage = data?.memberMessage || data?.likeMessage || data?.chatMessage || data?.giftMessage || {};
  const value = Number(
    data?.timestamp || data?.createTime || data?.create_time || data?.common?.createTime || nestedMessage?.createTime || 0
  );
  if (!value) return Date.now();
  return value < 100000000000 ? value * 1000 : value;
}

function cleanDisplayName(value) {
  return String(value || "unknown").trim().replace(/^@/, "") || "unknown";
}

function isUsableDisplayName(value) {
  const text = String(value || "").trim();
  return Boolean(text && text !== "unknown" && !/^\d+$/.test(text));
}

function cleanUserId(value) {
  return cleanDisplayName(value).toLowerCase();
}

function displayNameKey(value) {
  return cleanDisplayName(value).toLowerCase();
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function shortError(error) {
  return String(error?.message || error || "不明なエラー").slice(0, 180);
}

function isRateLimitError(error) {
  const text = [
    error?.message,
    error?.info,
    error?.exception?.message,
    error?.cause?.message,
    typeof error === "string" ? error : ""
  ].filter(Boolean).join(" ");
  return /rate.?limit|too many connections|rate_limit_account_day/i.test(text);
}

function nextConnectionWindow(nowMs) {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 30).getTime();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function diagnoseConnectError(error) {
  const raw = [
    error?.message,
    error?.info,
    error?.exception?.message,
    error?.cause?.message,
    typeof error === "string" ? error : ""
  ].filter(Boolean).join(" / ");
  const text = raw || "不明なエラー";

  if (isRateLimitError(error) || /rate.?limit|too many connections|rate_limit_account_day/i.test(text)) {
    return `${shortError(text)} TikTok側の接続回数制限です。今日は新しい接続を増やさず、時間を空けてください。`;
  }
  if (/not live|offline|room.*not|user.*not|invalid/i.test(text)) {
    return `${shortError(text)} アカウント名またはLIVE状態の判定で失敗しています。`;
  }
  if (/captcha|verify|blocked|403|401|signature|sign/i.test(text)) {
    return `${shortError(text)} TikTok側の検証または制限で止まっています。`;
  }
  if (/timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|fetch failed|network/i.test(text)) {
    return `${shortError(text)} ネットワークまたは外部接続で止まっています。`;
  }
  return shortError(text);
}

function isValidUsername(username) {
  return /^[A-Za-z0-9_.]{2,32}$/.test(username);
}

function normalizeTikTokUsername(value) {
  const raw = String(value || "").trim();
  const urlMatch = raw.match(/tiktok\.com\/@([A-Za-z0-9_.]+)/i);
  return (urlMatch?.[1] || raw).replace(/^@/, "").replace(/\/live\/?$/i, "").trim();
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(response, status, body) {
  const json = Buffer.from(JSON.stringify(body));
  const acceptsGzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(String(response.req?.headers?.["accept-encoding"] || ""));
  const payload = acceptsGzip && json.length >= 512 ? gzipSync(json, { level: 6 }) : json;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": payload.length,
    Vary: "Accept-Encoding",
    ...(payload !== json ? { "Content-Encoding": "gzip" } : {})
  });
  response.end(payload);
}

function pipelineTimestamp(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function summarizeLatencyMetric(samples = [], field = "") {
  const values = samples
    .filter((sample) => sample?.[field] !== null && sample?.[field] !== undefined && sample?.[field] !== "")
    .map((sample) => Number(sample?.[field]))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  if (!values.length) return { count: 0, latest: null, average: null, p95: null, max: null };
  const rawLatest = samples.at(-1)?.[field];
  const latest = rawLatest === null || rawLatest === undefined || rawLatest === "" ? NaN : Number(rawLatest);
  const percentileIndex = Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1);
  return {
    count: values.length,
    latest: Number.isFinite(latest) ? Math.round(latest) : null,
    average: Math.round(values.reduce((total, value) => total + value, 0) / values.length),
    p95: Math.round(values[percentileIndex]),
    max: Math.round(values.at(-1))
  };
}

function pipelineTimestamps(data = {}) {
  const collectorReceivedAt = pipelineTimestamp(data.collectorReceivedAt ?? data._pipeline?.collectorReceivedAt);
  const collectorQueuedAt = pipelineTimestamp(data.collectorQueuedAt ?? data._pipeline?.collectorQueuedAt);
  const serverReceivedAt = pipelineTimestamp(data.serverReceivedAt ?? data._pipeline?.serverReceivedAt);
  return {
    ...(collectorReceivedAt ? { collectorReceivedAt } : {}),
    ...(collectorQueuedAt ? { collectorQueuedAt } : {}),
    ...(serverReceivedAt ? { serverReceivedAt } : {})
  };
}

function realtimeIntegrationPayload(session, event) {
  if (!REALTIME_INTEGRATION_TYPES.has(event?.type)) return null;
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  const at = pipelineTimestamp(event.at) || Date.now();
  return {
    id: `${session.id}:${event.id}`.slice(0, 300),
    type: event.type,
    slotExcluded: payload.slotExcluded === true,
    at,
    userId: String(event.userId || "").slice(0, 120),
    uniqueId: String(event.uniqueId || "").slice(0, 120),
    nickname: String(event.nickname || event.uniqueId || "TikTokユーザー").slice(0, 250),
    avatarUrl: String(event.avatarUrl || "").slice(0, 2000),
    giftId: String(event.giftId || "").slice(0, 120),
    giftName: String(event.giftName || "").slice(0, 250),
    giftImageUrl: String(event.giftImageUrl || "").slice(0, 2000),
    count: Math.max(1, Number(event.repeatCount || event.count || 1)),
    coins: Math.max(0, Number(event.totalDiamonds ?? event.diamonds ?? 0)),
    text: String(event.text || "").slice(0, 500),
    originalComment: String(payload.originalComment || "").slice(0, 500),
    priorVisitCount: Math.max(0, Number(payload.priorVisitCount || 0)),
    lastPriorVisitAt: pipelineTimestamp(payload.lastPriorVisitAt),
    streamUsername: String(session.username || "").slice(0, 120),
    collectorReceivedAt: pipelineTimestamp(event.collectorReceivedAt),
    collectorQueuedAt: pipelineTimestamp(event.collectorQueuedAt),
    serverReceivedAt: pipelineTimestamp(event.serverReceivedAt) || Date.now(),
    realtimePublishedAt: Date.now()
  };
}

function publishRealtimeIntegrationEvent(session, event) {
  const item = realtimeIntegrationPayload(session, event);
  if (!item) return false;
  realtimeIntegrationReplay.push(item);
  if (realtimeIntegrationReplay.length > REALTIME_INTEGRATION_REPLAY_LIMIT) realtimeIntegrationReplay.shift();
  realtimeIntegrationBus.emit("event", item);
  return true;
}

function pruneRealtimeIntegrationTickets() {
  const now = Date.now();
  for (const [ticket, expiresAt] of realtimeIntegrationTickets) {
    if (expiresAt <= now) realtimeIntegrationTickets.delete(ticket);
  }
  while (realtimeIntegrationTickets.size > 1000) {
    realtimeIntegrationTickets.delete(realtimeIntegrationTickets.keys().next().value);
  }
}

function issueRealtimeIntegrationTicket() {
  pruneRealtimeIntegrationTickets();
  const ticket = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
  const expiresAt = Date.now() + Math.max(5 * 60 * 1000, REALTIME_INTEGRATION_TICKET_MS);
  realtimeIntegrationTickets.set(ticket, expiresAt);
  return { ticket, expiresAt };
}

function validRealtimeIntegrationTicket(value) {
  pruneRealtimeIntegrationTickets();
  const ticket = String(value || "");
  const expiresAt = Number(realtimeIntegrationTickets.get(ticket) || 0);
  return ticket.length >= 32 && expiresAt > Date.now();
}

function realtimeIntegrationOrigin(request) {
  const origin = String(request.headers.origin || "");
  const configured = String(globalThis.process?.env?.REALTIME_INTEGRATION_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const allowed = new Set([
    "https://count-pocket.a-line.workers.dev",
    "http://localhost:4265",
    "http://127.0.0.1:4265",
    ...configured
  ]);
  return allowed.has(origin) ? origin : "";
}

function setBoundedCache(cache, key, value, maxEntries) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value);
  }
}

function clearListenerCaches() {
  listenerPageCache.clear();
  listenerSummaryCache.clear();
  eventStore.invalidateListenerPageCounts();
}

function listenerSearchOptions(url) {
  return {
    username: normalizeTikTokUsername(url.searchParams.get("username") || ""),
    search: normalizeListenerSearch(url.searchParams.get("search") || ""),
    sort: url.searchParams.get("sort") || "last_seen",
    direction: url.searchParams.get("direction") || "desc",
    classification: url.searchParams.get("classification") || "all",
    blocked: url.searchParams.get("blocked") || "all",
    attention: url.searchParams.get("attention") || "all",
    welcome: url.searchParams.get("welcome") || "all",
    screenshot: url.searchParams.get("screenshot") === 'yes' ? 'yes' : 'all',
    giftExperience: url.searchParams.get("giftExperience") || "all",
    commentExperience: url.searchParams.get("commentExperience") || "all",
    limit: Number(url.searchParams.get("limit") || 100),
    offset: Number(url.searchParams.get("offset") || 0),
    fresh: url.searchParams.get("fresh") === "1"
  };
}

function normalizeListenerSearch(value) {
  return String(value || "").normalize("NFKC").trim().replace(/^@/, "");
}

function publicContributionRank(rank) {
  if (!rank) return {};
  const { searchText: _searchText, userId: _userId, ...publicRank } = rank;
  return publicRank;
}

function listenerRowsToCsv(rows = []) {
  const output = [["ユーザーID", "TikTok ID", "表示名", "あなたをフォロー", "本人のフォロー数", "本人のフォロワー数", "プロフィール確認日時", "来訪回数", "コメント数", "ギフト個数", "ギフトコイン", "シェア回数", "スーパーファン", "ブロック済み", "初回来訪", "最終来訪", "タグ", "メモ"]];
  for (const item of rows) {
    output.push([
      item.userId, item.uniqueId, item.nickname, ({following:"フォロー中",not_following:"未フォロー"})[item.hostFollowStatus] || "未確認",
      item.followingCount ?? "", item.followerCount ?? "", item.profileCountsUpdatedAt ? new Date(item.profileCountsUpdatedAt).toISOString() : "",
      item.visits, item.comments, item.gifts,
      item.coins, item.shares, item.isSuperFan ? "はい" : "", item.isBlocked ? "はい" : "",
      item.firstSeenAt ? new Date(item.firstSeenAt).toISOString() : "",
      item.lastSeenAt ? new Date(item.lastSeenAt).toISOString() : "",
      (item.tags || []).join(" / "), item.notes || ""
    ]);
  }
  return `\uFEFF${output.map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
}

function sessionRowsToCsv(rows = []) {
  const output = [["type", "source", "time", "user_id", "tiktok_id", "nickname", "text_or_gift", "count", "coins"]];
  for (const item of rows) {
    output.push([
      item.type, item.source || "live", item.at ? new Date(item.at).toISOString() : "",
      item.userId, item.uniqueId, item.nickname,
      item.type === "comment" ? item.text : item.giftName || item.giftId || item.text,
      item.count || "", item.coins || ""
    ]);
  }
  return `\uFEFF${output.map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
}

function isAuthorizedWithKey(request, expectedKey) {
  if (!expectedKey) return false;
  const authorization = String(request.headers.authorization || "");
  const supplied = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!supplied) return false;
  const expectedBuffer = Buffer.from(expectedKey);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length && timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function isAuthorizedListenerRequest(request) {
  return isAuthorizedWithKey(request, LISTENER_ADMIN_KEY);
}

const listenerAuthAttempts = new Map();

function listenerAuthClientKey(request) {
  return String(request.headers["cf-connecting-ip"] || request.headers["x-forwarded-for"] || request.socket?.remoteAddress || "unknown")
    .split(",")[0]
    .trim();
}

function listenerAuthBlocked(request) {
  const key = listenerAuthClientKey(request);
  const current = listenerAuthAttempts.get(key);
  if (!current) return false;
  if (current.blockedUntil > Date.now()) return true;
  if (current.startedAt < Date.now() - 10 * 60 * 1000) listenerAuthAttempts.delete(key);
  return false;
}

function noteListenerAuthFailure(request) {
  const key = listenerAuthClientKey(request);
  const now = Date.now();
  const previous = listenerAuthAttempts.get(key);
  const current = !previous || previous.startedAt < now - 10 * 60 * 1000
    ? { count: 0, startedAt: now, blockedUntil: 0 }
    : previous;
  current.count += 1;
  if (current.count >= 20) current.blockedUntil = now + 15 * 60 * 1000;
  listenerAuthAttempts.set(key, current);
}

function requireListenerAdmin(request, response) {
  if (!LISTENER_ADMIN_KEY) {
    sendJson(response, 503, { error: "リスナー管理キーがまだ設定されていません" });
    return false;
  }
  if (listenerAuthBlocked(request)) {
    sendJson(response, 429, { error: "管理キーの入力回数が多すぎます。15分後に再試行してください" });
    return false;
  }
  if (!isAuthorizedListenerRequest(request)) {
    noteListenerAuthFailure(request);
    sendJson(response, 401, { error: "管理キーを確認してください" });
    return false;
  }
  listenerAuthAttempts.delete(listenerAuthClientKey(request));
  return true;
}

function findCollectorSession(username, { activeOnly = false, recordingEnabled = true } = {}) {
  return [...sessions.values()]
    .filter((session) => session.username.toLowerCase() === username.toLowerCase())
    .filter((session) => session.recordingEnabled === recordingEnabled)
    .filter((session) => !activeOnly || (!session.stoppedAt && session.status !== "ended" && session.status !== "stopped"))
    .sort((left, right) => {
      const leftCollector = left.mode === "collector" ? 1 : 0;
      const rightCollector = right.mode === "collector" ? 1 : 0;
      return rightCollector - leftCollector || Number(right.startedAt || 0) - Number(left.startedAt || 0);
    })[0] || null;
}

function prepareCollectorSession(session) {
  if (!session.collectorBridge) {
    session.collectorBridge = new EventEmitter();
    session.attachLiveHandlers(session.collectorBridge, {});
  }
  if (session.connection) {
    Promise.resolve(session.connection.disconnect?.()).catch(() => {});
    session.connection = null;
  }
  if (session.stoppedAt) session.startedAt = Date.now();
  session.provider = "tikfinity";
  session.mode = "collector";
  session.status = "waiting";
  session.stoppedAt = null;
  session.errorCode = "";
  session.notice = session.recordingEnabled
    ? "note PCのTikFinityコレクターを待っています。"
    : "保存しない確認モードです。受信内容はデータベースへ記録されません。";
  session.persistSession();
  return session;
}

function ensureCollectorSession(username) {
  const existing = findCollectorSession(username, { activeOnly: true });
  if (existing) {
    if (existing.mode !== "collector" || !existing.collectorBridge) prepareCollectorSession(existing);
    return existing;
  }

  const session = prepareCollectorSession(new LiveSession(username));
  sessions.set(session.id, session);
  return session;
}

function collectorSessionForEvents(username, normalizedEvents = []) {
  const preview = activeCollectorPreviewSession();
  if (preview) return preview;
  const firstRoomId = normalizedEvents.find((event) => event.roomId)?.roomId || "";
  const eventAt = Math.max(0, ...normalizedEvents.map((event) => Number(event.at || 0))) || Date.now();
  const existing = findCollectorSession(username, { activeOnly: true, recordingEnabled: true });
  if (existing && shouldRotateCollectorSession({
    currentRoomId: existing.roomId,
    incomingRoomId: firstRoomId,
    lastEventAt: existing.lastCollectorEventAt || 0,
    eventAt,
    gapMs: COLLECTOR_NEW_LIVE_GAP_MS
  })) {
    existing.stop("新しい配信を検出したため、前の配信記録を終了しました。");
  }
  const session = existing?.stoppedAt ? ensureCollectorSession(username) : existing || ensureCollectorSession(username);
  if (firstRoomId && !session.roomId) session.roomId = String(firstRoomId);
  return session;
}

function activateCollectorSession(session) {
  if (session.mode !== "collector" || !session.collectorBridge) prepareCollectorSession(session);
  const wasLive = session.status === "live";
  session.status = "live";
  session.stoppedAt = null;
  session.connectedAt ||= Date.now();
  session.lastCollectorAt = Date.now();
  session.lastCollectorHeartbeatAt = session.lastCollectorAt;
  session.lastCollectorEventAt = session.lastCollectorAt;
  session.notice = session.recordingEnabled
    ? "note PCのTikFinityからLIVEイベントを受信中です。"
    : "保存しない確認モードでTikFinityのイベントを受信中です。";
  if (!wasLive) session.broadcastSummary(session.notice);
}

function activeCollectorPreviewSession() {
  if (!collectorPreviewSessionId) return null;
  const session = sessions.get(collectorPreviewSessionId);
  if (!session || session.recordingEnabled || session.stoppedAt) {
    collectorPreviewSessionId = null;
    return null;
  }
  return session;
}

function startCollectorPreviewSession(username) {
  const previous = activeCollectorPreviewSession();
  if (previous) previous.stop("別の保存しない確認モードへ切り替えました。");
  const session = prepareCollectorSession(new LiveSession(username, { recordingEnabled: false }));
  sessions.set(session.id, session);
  collectorPreviewSessionId = session.id;
  return session;
}

function addPreviewDemoEvents(session) {
  if (!session || session.recordingEnabled) return false;
  activateCollectorSession(session);
  const at = Date.now();
  const person = {
    userId: `preview-${randomUUID()}`,
    uniqueId: "demo_listener",
    nickname: "テスト視聴者",
    avatarUrl: "",
    signals: null
  };
  session.markSeen(person, at, "member", { entryEvent: true });
  session.addComment({
    id: randomUUID(),
    ...person,
    text: "配信前テストのコメントです",
    at: at + 1,
    source: "preview"
  });
  session.addGift({
    id: randomUUID(),
    ...person,
    giftId: "preview-rose",
    giftName: "テストのバラ",
    giftImageUrl: "/gift-preview-rose.svg",
    repeatCount: 3,
    diamondCount: 1,
    isHeartMe: false,
    at: at + 2,
    source: "preview"
  });
  session.addShare({
    id: randomUUID(),
    ...person,
    label: "テストシェア",
    at: at + 3,
    source: "preview"
  });
  session.broadcastPresence([session.userStats.get(person.userId)]);
  session.broadcastSummary("配信前テストを表示しました。データベース・印刷・外部連携には保存されません。");
  return true;
}

function isDuplicateCollectorEvent(session, key) {
  if (!key) return false;
  const now = Date.now();
  const previous = session.collectorRecentIds.get(key);
  session.collectorRecentIds.set(key, now);
  if (session.collectorRecentIds.size > 5000) {
    for (const [storedKey, storedAt] of session.collectorRecentIds) {
      if (storedAt < now - 1000 * 60 * 30 || session.collectorRecentIds.size > 4000) {
        session.collectorRecentIds.delete(storedKey);
      }
      if (session.collectorRecentIds.size <= 4000) break;
    }
  }
  return Boolean(previous && previous > now - 1000 * 60 * 30);
}

async function serveStatic(response, urlPath) {
  const filePath = urlPath === "/" ? "/index.html" : urlPath;
  const normalized = normalize(join(PUBLIC_DIR, filePath));
  if (!normalized.startsWith(PUBLIC_DIR)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    const data = await readFile(normalized);
    response.writeHead(200, {
      "Content-Type": MIME_TYPES[extname(normalized)] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    response.end(data);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}

async function ingestCollectorBatch(body) {
  const username=normalizeTikTokUsername(body.streamUsername||body.username);
  if(!isValidUsername(username))throw Error('Invalid stream username');
  const incoming=Array.isArray(body.events)?body.events.slice(0,250):[];
  const normalizedIncoming=incoming.map(normalizeCollectorEvent).filter(Boolean);
  let session=normalizedIncoming.length?collectorSessionForEvents(username,[normalizedIncoming[0]]):ensureCollectorSession(username);
  const touchedSessions=new Set([session]);
  let accepted=0,dropped=Math.max(0,incoming.length-normalizedIncoming.length);
  session.updateCollectorDiagnostics(body.diagnostics);
  for(const normalized of normalizedIncoming){
    if(session.stoppedAt || (normalized.roomId && session.roomId && normalized.roomId!==session.roomId)){
      session=collectorSessionForEvents(username,[normalized]);
      touchedSessions.add(session);
      session.updateCollectorDiagnostics(body.diagnostics);
    }
    if(isDuplicateCollectorEvent(session,normalized.key)){
      session.noteIngestion('duplicate',normalized.type);dropped++;continue;
    }
    activateCollectorSession(session);session.noteIngestion('accepted',normalized.type);
    session.collectorBridge.emit(normalized.type,{...normalized.data,serverReceivedAt:Date.now()});
    if(normalized.roomId)session.roomId=String(normalized.roomId);
    session.lastCollectorEventAt=Math.max(Number(session.lastCollectorEventAt||0),Number(normalized.at||Date.now()));accepted++;
  }
  session.lastCollectorAt=Date.now();session.lastCollectorHeartbeatAt=session.lastCollectorAt;
  if(!accepted&&body.heartbeat)session.broadcastSummary('note PCのTikFinityコレクターから待機信号を受信しました。');
  for (const touched of touchedSessions) {
    const stateKey = JSON.stringify([touched.roomId, touched.status, touched.stoppedAt]);
    const now = Date.now();
    if (touched.lastCollectorStateKey !== stateKey || now - touched.lastCollectorStateSaveAt >= 15000) {
      touched.lastCollectorStateKey = stateKey;
      touched.lastCollectorStateSaveAt = now;
      touched.persistSession();
    }
  }
  const durable = incoming.length === 0 || await session.awaitCollectorDurability();
  const othersDurable=await Promise.all([...touchedSessions].filter(touched=>touched!==session).map(touched=>touched.awaitCollectorDurability()));
  return {ok:true,durable:durable&&othersDurable.every(Boolean),sessionId:session.id,preview:!session.recordingEnabled,status:session.status,accepted,dropped,
    lastCollectorAt:session.lastCollectorAt,collectorState:accepted?'receiving':'waiting'};
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  if(request.method==='POST'&&url.pathname==='/api/koguma'){
    try{
      const result=await greetings.poll(request.headers.authorization?.slice(7),url.searchParams.get('since'),url.searchParams.get('mode'));
      return sendJson(response,result?200:403,result||{});
    }catch{return sendJson(response,503,{})}
  }
  if(request.method==='POST'&&url.pathname==='/api/listeners/koguma'){
    if(!requireListenerAdmin(request,response))return;
    try{return sendJson(response,200,await greetings.admin(await readBody(request)))}
    catch{return sendJson(response,400,{error:'配信者IDと連携先を確認してください'})}
  }
  if (request.method === "POST" && url.pathname === "/api/integrations/live-ticket") {
    if (!requireListenerAdmin(request, response)) return;
    const issued = issueRealtimeIntegrationTicket();
    const forwardedProtocol = String(request.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
    const protocol = forwardedProtocol === "http" ? "http" : "https";
    const host = String(request.headers["x-forwarded-host"] || request.headers.host || "tiktok-live-comment-watch.onrender.com").split(",")[0].trim();
    sendJson(response, 200, {
      streamUrl: `${protocol}://${host}/api/integrations/live-events?ticket=${encodeURIComponent(issued.ticket)}`,
      expiresAt: issued.expiresAt,
      transport: "sse"
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/integrations/live-events") {
    const allowedOrigin = realtimeIntegrationOrigin(request);
    if (request.headers.origin && !allowedOrigin) {
      sendJson(response, 403, { error: "この画面からはリアルタイム受信を開始できません" });
      return;
    }
    if (!validRealtimeIntegrationTicket(url.searchParams.get("ticket"))) {
      sendJson(response, 401, { error: "リアルタイム接続チケットを更新してください" });
      return;
    }

    const requestedSince = Math.max(
      0,
      Number(url.searchParams.get("since") || 0),
      Number(request.headers["last-event-id"] || 0)
    );
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...(allowedOrigin ? { "Access-Control-Allow-Origin": allowedOrigin, Vary: "Origin" } : {})
    });
    const send = (item) => {
      output.write(`id: ${Math.max(1, Number(item.at) || Date.now())}\nevent: live_event\ndata: ${JSON.stringify(item)}\n\n`);
    };
    const buffered = [];
    let replaying = true;
    const onEvent = (item) => {
      if (replaying) buffered.push(item);
      else send(item);
    };
    const output = liveOutput(response, response, () => {
      clearInterval(keepAliveTimer);
      realtimeIntegrationBus.off("event", onEvent);
    });
    const keepAliveTimer = setInterval(() => {
      output.write(`event: heartbeat\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
    }, 15000);
    keepAliveTimer.unref?.();
    request.once("close", output.close);
    realtimeIntegrationBus.on("event", onEvent);
    for (const item of realtimeIntegrationReplay) {
      if (Number(item.at || 0) > requestedSince) send(item);
    }
    replaying = false;
    for (const item of buffered) {
      if (Number(item.at || 0) > requestedSince) send(item);
    }
    output.write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/collector/live-room") {
    if (!EXTERNAL_COLLECTOR_ENABLED || !isAuthorizedWithKey(request, COLLECTOR_INGEST_KEY)) {
      sendJson(response, 401, { error: "Collector authentication required" });
      return;
    }
    const username = normalizeTikTokUsername(url.searchParams.get("username") || "");
    if (!isValidUsername(username)) {
      sendJson(response, 400, { error: "Invalid stream username" });
      return;
    }
    sendJson(response, 200, await lookupCollectorLiveRoom(username.toLowerCase()));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/collector/events") {
    if (!EXTERNAL_COLLECTOR_ENABLED) {
      sendJson(response, 503, { error: "外部コレクターが設定されていません。" });
      return;
    }
    if (!isAuthorizedWithKey(request, COLLECTOR_INGEST_KEY)) {
      sendJson(response, 401, { error: "コレクター認証に失敗しました。" });
      return;
    }

    try {
      const body = await readBody(request);
      sendJson(response, 202, await ingestCollectorBatch(body));
    } catch (error) {
      sendJson(response, 400, { error: shortError(error) });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/session") {
    try {
      const body = await readBody(request);
      const username = normalizeTikTokUsername(body.username);
      if (!isValidUsername(username)) {
        sendJson(response, 400, { error: "TikTok IDは2から32文字の英数字、_、.で入力してください。" });
        return;
      }
      const preview = body.preview === true;
      if (preview && !requireListenerAdmin(request, response)) return;
      if (!EXTERNAL_COLLECTOR_ENABLED && connectionPauseUntil > Date.now()) {
        sendJson(response, 429, {
          error: `TikTok側の接続回数制限中です。${new Date(connectionPauseUntil).toLocaleTimeString("ja-JP")}頃まで新しい接続を止めています。`,
          errorCode: "rate_limited",
          retryAt: connectionPauseUntil
        });
        return;
      }
      const existing = EXTERNAL_COLLECTOR_ENABLED && !preview
        ? findCollectorSession(username, { activeOnly: true, recordingEnabled: true })
        : null;
      const session = preview
        ? startCollectorPreviewSession(username)
        : existing || new LiveSession(username);
      sessions.set(session.id, session);
      if (EXTERNAL_COLLECTOR_ENABLED && !preview && (!existing || session.mode !== "collector" || !session.collectorBridge)) {
        prepareCollectorSession(session);
      }
      if (session.recordingEnabled && !existing) await eventStore.saveSession(session);
      sendJson(response, existing ? 200 : 201, { id: session.id, preview: !session.recordingEnabled });
      if (!EXTERNAL_COLLECTOR_ENABLED && !preview) session.start();
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    const collectorSessions = [...sessions.values()].filter((session) => session.recordingEnabled && session.mode === "collector");
    const collectorHeartbeatAt = Math.max(0, ...collectorSessions.map((session) => Number(session.lastCollectorHeartbeatAt || session.lastCollectorAt || 0))) || null;
    const collectorEventAt = Math.max(0, ...collectorSessions.map((session) => Number(session.lastCollectorEventAt || 0))) || null;
    const latestCollectorSession = collectorSessions
      .slice()
      .sort((a, b) => Number(b.lastCollectorHeartbeatAt || b.lastCollectorAt || 0) - Number(a.lastCollectorHeartbeatAt || a.lastCollectorAt || 0))[0];
    const collectorConnected = Boolean(collectorHeartbeatAt && collectorHeartbeatAt >= Date.now() - COLLECTOR_HEARTBEAT_STALE_MS);
    const collectorState = !collectorConnected
      ? "offline"
      : collectorEventAt && collectorEventAt >= Date.now() - COLLECTOR_RECEIVING_STALE_MS
        ? "receiving"
        : "waiting";
    sendJson(response, 200, {
      ok: true,
      sessions: sessions.size,
      liveAiAvailable: Boolean(liveAi.apiKey),
      internalRankSchedule: "12:00 Asia/Tokyo",
      uptimeSeconds: Math.floor(getUptimeSeconds()),
      provider: providerInfo,
      collector: {
        transport: collectorStream.status(),
        enabled: EXTERNAL_COLLECTOR_ENABLED,
        connected: collectorConnected,
        state: collectorState,
        lastHeartbeatAt: collectorHeartbeatAt,
        lastEventAt: collectorEventAt,
        diagnostics: latestCollectorSession?.ingestionDiagnosticsSnapshot() || null,
        previewActive: Boolean(activeCollectorPreviewSession()),
        previewUsername: activeCollectorPreviewSession()?.username || ""
      },
      database: {
        ...eventStore.status(),
        visitJudgmentMode: "isolated-batch-v4",
        roomUserVisitPolicy: "verified-live-ranked-stay-v2",
        visitBatchStats: eventStore.visitBatchStats,
        firstVisitClaimPolicy: "bounded-prior-action-retry-v3",
        avatarWorkPolicy: "bounded-2-ttl-v1",
        birthdayCelebrationPolicy: "jst-heart-me-once-daily-v1",
        visitEnrichmentPending: eventStore.visitEnrichmentPending,
        queuedEvents: [...sessions.values()].reduce((total, session) => total
          + session.pendingDatabaseEvents.length
          + session.persistenceQueues.critical.length
          + session.persistenceQueues.background.length, 0),
        pendingVisitChecks: [...sessions.values()].reduce((total, session) => total + session.pendingVisitChecks.size, 0)
      },
      listenerManagement: {
        configured: Boolean(LISTENER_ADMIN_KEY),
        ready: Boolean(LISTENER_ADMIN_KEY && eventStore.status().ready)
      },
      liveCue: liveCue.status()
    });
    return;
  }

  if (url.pathname === "/api/gift-rewards" || url.pathname === "/api/gift-rewards/streams") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      if (request.method === "GET" && url.pathname.endsWith("/streams")) {
        sendJson(response, 200, { items: await rewardStreams(eventStore) });
      } else if (request.method === "GET") {
        sendJson(response, 200, await dailyGiftRewards(eventStore, {
          day: url.searchParams.get("day"), username: url.searchParams.get("username")
        }));
      } else if (request.method === "PATCH" && url.pathname === "/api/gift-rewards") {
        sendJson(response, 200, await updateGiftReward(eventStore, await readBody(request)));
      } else sendJson(response, 405, { error: "この操作は利用できません" });
    } catch (error) {
      sendJson(response, error instanceof RewardError ? error.status : 503, {
        error: error instanceof RewardError ? error.message : "ギフト履歴を読み書きできませんでした。再試行してください。"
      });
    }
    return;
  }

  if (url.pathname === '/api/attention-reservations') {
    if (!requireListenerAdmin(request,response)) return;
    try {
      if(!eventStore.ready) throw new Error("not ready");
      const scope=normalizeTikTokUsername(url.searchParams.get("username")||"").toLowerCase();
      if(!isValidUsername(scope)){sendJson(response,400,{error:"配信者IDを指定してください"});return;}
      if(request.method==="POST" || request.method==="DELETE"){
        const handle=recordHandle((await readBody(request)).id);
        const add=request.method==="POST";
        await eventStore.pool.query(add?"INSERT INTO attention_reserved_handles(scope,handle) VALUES ($1,$2) ON CONFLICT DO NOTHING":"DELETE FROM attention_reserved_handles WHERE scope=$1 AND handle=$2",[scope,handle]);
        reservationRevision++;
        if(add) attentionAlerts.handles.add(scope+":"+handle);
        else attentionAlerts.handles.delete(scope+":"+handle);
      } else if(request.method!=="GET"){sendJson(response,405,{error:"Method not allowed"});return;}
      const {rows}=await eventStore.pool.query("SELECT handle FROM attention_reserved_handles WHERE scope=$1 ORDER BY handle",[scope]);
      sendJson(response,200,{items:rows.map(row=>row.handle)});
    } catch(error){sendJson(response,error.status||503,{error:error.status?error.message:"要注意IDを読み書きできませんでした。一覧を再確認してください。"});}
    return;
  }
  if (url.pathname === '/api/screenshot-records') {
    if (!requireListenerAdmin(request,response)) return;
    try {
      const scope=normalizeTikTokUsername(url.searchParams.get('username')||'').toLowerCase();
      if (!isValidUsername(scope)) {sendJson(response,400,{error:'配信者IDを指定してください'});return;}
      if (request.method==='POST') await addScreenshotRecords(eventStore,scope,await readBody(request));
      else if (request.method==='PATCH') await toggleScreenshotRecord(eventStore,scope,await readBody(request));
      else if (request.method!=='GET') {sendJson(response,405,{error:'Method not allowed'});return;}
      if (request.method!=='GET') {
        clearListenerCaches();
        await refreshScreenshotWatch(true);
        for (const session of sessions.values()) if(session.username.toLowerCase()===scope) {
          const snapshot=session.snapshot();
          session.broadcast('status',{snapshot});
        }
      }
      sendJson(response,200,{items:await listScreenshotRecords(eventStore,scope)});
    } catch(error) {sendJson(response,error.status||503,{error:error.status?error.message:'記録IDの処理を完了できませんでした。再取得してください。'});}
    return;
  }

  if (url.pathname === "/api/listeners/ranking") {
    if (!requireListenerAdmin(request, response)) return;
    if (!["GET", "POST"].includes(request.method)) { sendJson(response,405,{error:"Method not allowed"}); return; }
    const username = normalizeTikTokUsername(url.searchParams.get("username") || "");
    try {
      if (!eventStore.ready) { sendJson(response,503,{error:"データベースに接続できません。しばらくして再試行してください。"}); return; }
      if (request.method === "POST") {
        const key = username.toLowerCase() || "*";
        if (eventStore.contributionRankPromises.size && !eventStore.contributionRankPromises.has(key)) {
          sendJson(response,409,{error:"別の配信者のランクを計算中です。完了後に再試行してください。"}); return;
        }
        void eventStore.refreshListenerContributionRankings(username).catch(() => {});
      }
      sendJson(response,request.method === "POST" ? 202 : 200,await eventStore.listenerRankingStatus(username));
    } catch {
      sendJson(response,503,{error:"ランクの処理状況を取得できません。しばらくして再試行してください。"});
    }
    return;
  }

  if (url.pathname === "/api/listeners/viewer-marks" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      if (!eventStore.ready) throw new Error("not ready");
      const { rows } = await eventStore.pool.query(
        'SELECT user_id AS id, good_impression AS good, gift_excluded AS excluded FROM listeners WHERE good_impression OR gift_excluded'
      );
      sendJson(response, 200, { items: rows });
    } catch {
      sendJson(response, 503, { error: "台帳の印を取得できません。" });
    }
    return;
  }
  if (url.pathname === "/api/listeners/auth") {
    if (!requireListenerAdmin(request, response)) return;
    sendJson(response, 200, { ok: true, database: eventStore.status() });
    return;
  }

  if (url.pathname === "/api/integrations/stamp-state") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      if (request.method === "GET") {
        sendJson(response, 200, await eventStore.sharedStampState({
          revision: Number(url.searchParams.get("revision") ?? -1),
          superFanRevision: String(url.searchParams.get("superFanRevision") || "")
        }));
        return;
      }
      if (request.method === "PUT") {
        const body = await readBody(request);
        sendJson(response, 200, await eventStore.updateSharedStampState(body.state, {
          sourceRevision: Number(body.revision || 0),
          source: String(body.source || "count-pocket")
        }));
        return;
      }
      sendJson(response, 405, { error: "GETまたはPUTを使用してください" });
    } catch (error) {
      sendJson(response, 400, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/integrations/superfans" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const [items, revision] = await Promise.all([eventStore.superFans(), eventStore.superFanRevision()]);
      sendJson(response, 200, { items, revision });
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/integrations/stamp-messages" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try { sendJson(response, 200, await eventStore.stampMessageConfig()); }
    catch (error) { sendJson(response, 503, {error:shortError(error)}); }
    return;
  }

  if (url.pathname === "/api/integrations/receipt-print" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      sendJson(response, 200, await eventStore.recordReceiptPrint(await readBody(request)));
    } catch (error) {
      sendJson(response, 400, { error: shortError(error) });
    }
    return;
  }

  // Explicit administrator audit only; never polled by live clients.
  if (url.pathname === "/api/integrations/stamp-audit" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    const from = Number(url.searchParams.get("from"));
    const to = Number(url.searchParams.get("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to <= from || to - from > 14 * 86400000 || to > Date.now() + 60000) {
      sendJson(response, 400, {error:"Specify a past range of at most 14 days"});
      return;
    }
    try {
      const result = await eventStore.pool.query(`
        SELECT event_key AS "eventKey", user_id AS "userId", unique_id AS "uniqueId",
          nickname, gift_id AS "giftId", gift_name AS "giftName", item_count AS count,
          event_at AS "eventAt"
        FROM live_events WHERE stream_username = $1 AND event_type = 'gift'
          AND gift_id IN ('7934','14007','14753','12290')
          AND event_at >= $2 AND event_at < $3
        ORDER BY event_at, event_key LIMIT 5001
      `, [normalizeTikTokUsername(url.searchParams.get("username") || ""), new Date(from), new Date(to)]);
      sendJson(response, 200, {items:result.rows.slice(0,5000),truncated:result.rows.length > 5000});
    } catch (error) {
      sendJson(response, 500, {error:shortError(error)});
    }
    return;
  }

  if (url.pathname === "/api/listeners/summary") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const username = normalizeTikTokUsername(url.searchParams.get("username") || "");
      const cacheKey = username.toLowerCase() || "*";
      const cached = listenerSummaryCache.get(cacheKey);
      const forceFresh = url.searchParams.get("fresh") === "1";
      if (!forceFresh && cached && cached.at >= Date.now() - LISTENER_SUMMARY_CACHE_MS) {
        sendJson(response, 200, cached.value);
        return;
      }
      let pending = listenerSummaryInFlight.get(cacheKey);
      if (!pending) {
        pending = eventStore.listenerSummary({ username }).then(summary => {
          listenerSummaryCache.set(cacheKey, { at: Date.now(), value: summary });
          return summary;
        }).finally(() => { listenerSummaryInFlight.delete(cacheKey); });
        listenerSummaryInFlight.set(cacheKey, pending);
      }
      const summary = await pending;
      sendJson(response, 200, summary);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/export.csv" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const rows = await eventStore.listenerExportRows({
        username: normalizeTikTokUsername(url.searchParams.get("username") || ""),
        search: normalizeListenerSearch(url.searchParams.get("search") || "")
      });
      response.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="listeners-${new Date().toISOString().slice(0, 10)}.csv"`
      });
      response.end(listenerRowsToCsv(rows));
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/events") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      sendJson(response, 200, {
        items: await eventStore.recentListenerEvents({
          username: normalizeTikTokUsername(url.searchParams.get("username") || ""),
          since: Number(url.searchParams.get("since") || 0),
          limit: Number(url.searchParams.get("limit") || 100),
          eventType: url.searchParams.get("eventType") === "gift" ? "gift" : ""
        })
      });
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/avatars/backfill" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const body = await readBody(request);
      const result = await backfillListenerAvatars({
        limit: Number(body.limit || 10),
        offset: Number(body.offset || 0)
      });
      clearListenerCaches();
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/avatars/import" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const body = await readBody(request);
      const result = await importResolvedListenerAvatars(body.items);
      clearListenerCaches();
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 400, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/avatars/compact" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const body = await readBody(request);
      const result = await compactListenerAvatars({
        limit: Number(body.limit || 25),
        after: String(body.after || "")
      });
      clearListenerCaches();
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/import" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const body = await readBody(request);
      const result = await eventStore.importListeners(body.items, {
        username: normalizeTikTokUsername(body.username || ""),
        source: String(body.source || "import")
      });
      clearListenerCaches();
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === "/api/listeners/maintenance/clear-imported-super-fans" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const result = await eventStore.clearImportedSuperFans();
      clearListenerCaches();
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  if (url.pathname === '/api/listeners/association-history') {
    if (!requireListenerAdmin(request,response)) return;
    response.setHeader('Cache-Control','private, no-store');
    try {
      if(request.method==='GET') return sendJson(response,200,{items:await gameHistory.list(url.searchParams.get('before'))});
      if(request.method!=='POST') return sendJson(response,405,{error:'method'});
      const body=await readBody(request);
      const result=body.action==='replay' ? await gameHistory.replay(body.eventKey)
        : body.action==='retry' ? await gameHistory.retry(body.id)
        : body.action==='practice' ? await gameHistory.practice(body.topic,body.model)
        : await gameHistory.rate(body.id,body.rating);
      return result ? sendJson(response,200,result) : sendJson(response,400,{error:'評価またはお題を確認してください'});
    } catch { return sendJson(response,503,{error:'連想履歴を処理できませんでした'}); }
  }

  if (url.pathname === '/api/listeners/association-check' && request.method === 'POST') {
    if (!requireListenerAdmin(request,response)) return;
    if (!liveAi.apiKey) return sendJson(response,503,{error:'AI未設定'});
    liveAi.trimCalls();
    const now=Date.now();
    if (now<associationProbeAfter || liveAi.backoffUntil>now ||
        liveAi.calls.length+3>liveAi.maxDailyCalls ||
        liveAi.calls.filter(at=>now-at<3600000).length+3>liveAi.maxHourlyCalls)
      return sendJson(response,429,{error:'テストはしばらくお待ちください'});
    associationProbeAfter=now+3600000;
    liveAi.calls.push(now,now,now);
    try { sendJson(response,200,{results:await liveAi.checkAssociation()}); }
    catch { sendJson(response,503,{error:'連想テストに失敗しました'}); }
    return;
  }

  if (url.pathname === "/api/listeners/search-index" && ["GET", "POST"].includes(request.method)) {
    if (!requireListenerAdmin(request, response)) return;
    try {
      if (request.method === "POST") {
        if (!eventStore.ready) {
          sendJson(response, 503, {error:"データベースに接続できません。索引の再開は未実行です"});
          return;
        }
        const target=url.searchParams.get('target');
        if (['scoped-recent','short-text','directory','remove-directory','reader','remove-reader'].includes(target)) {
          const now=Date.now();
          const collectors=[...sessions.values()].filter(s=>s.recordingEnabled && s.mode==='collector');
          if (activeCollectorPreviewSession() || !collectors.some(s=>s.lastCollectorHeartbeatAt>=now-COLLECTOR_HEARTBEAT_STALE_MS)
            || collectors.some(s=>s.lastCollectorEventAt>=now-180000 || s.pendingDatabaseEvents.length)) {
            sendJson(response,409,{error:'配信外の受信待機中に実行してください'});return;
          }
          if (eventStore.directoryWork || eventStore.viewerAlertIndexPromise || eventStore.viewerMarksIndexPromise || eventStore.shortSearchIndexPromise || eventStore.scopedRecentIndexPromise || eventStore.listenerSearchIndexPromise || eventStore.scopedCoinsIndexPromise) {
            sendJson(response,409,{error:'索引作業中です'});return;
          }
          if (target==='reader'||target==='remove-reader') {
            await eventStore.configureReader(target==='reader');
            listenerPageCache.clear();
          } else if (target==='directory'||target==='remove-directory') {
            const quiet=()=>!activeCollectorPreviewSession() && [...sessions.values()].every(s=>
              s.mode!=='collector'||(!s.pendingDatabaseEvents.length && !(s.lastCollectorEventAt>=Date.now()-180000)));
            eventStore.startDirectory(quiet,target==='remove-directory');
            listenerPageCache.clear();
          } else void eventStore.initializeListenerSearchIndex(eventStore.pool,target==='short-text'?'short':'recent').catch(()=>{});
          sendJson(response,202,{started:true,target});return;
        }
        const started = !eventStore.listenerSearchIndexPromise && !eventStore.scopedCoinsIndexPromise
          && (!eventStore.listenerSearchIndexReady || !eventStore.scopedCoinsIndexReady);
        if (started) void (async () => {
          const searchReady = eventStore.listenerSearchIndexReady || await eventStore.initializeListenerSearchIndex();
          if (searchReady) await eventStore.initializeScopedCoinsIndex();
        })().catch(() => {});
        sendJson(response, started ? 202 : 200, {started, ...(await eventStore.listenerSearchIndexProgress())});
      } else {
        sendJson(response, 200, {...await eventStore.listenerSearchIndexProgress(),directory:eventStore.directory,reader:eventStore.reader?.status});
      }
    } catch {
      sendJson(response, 503, {error:"索引の進行状況を取得できません。記録は変更していません"});
    }
    return;
  }

  if (url.pathname === "/api/listeners/count" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    sendJson(response, 200, eventStore.listenerPageCount(listenerSearchOptions(url)));
    return;
  }

  if (url.pathname === "/api/listeners" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const options = listenerSearchOptions(url);
      const cacheKey = JSON.stringify({
        username: options.username,
        search: options.search,
        sort: options.sort,
        direction: options.direction,
        classification: options.classification,
        blocked: options.blocked,
        attention: options.attention,
        welcome: options.welcome,
        screenshot: options.screenshot,
        giftExperience: options.giftExperience,
        commentExperience: options.commentExperience,
        limit: options.limit,
        offset: options.offset
      });
      const cached = listenerPageCache.get(cacheKey);
      const cacheMs = cached?.value?.rankingPending
        ? LISTENER_TOTAL_PENDING_CACHE_MS
        : LISTENER_PAGE_CACHE_MS;
      if (!options.fresh && cached && cached.at >= Date.now() - cacheMs) {
        response.setHeader("Server-Timing", 'ledger-cache;desc="hit"');
        sendJson(response, 200, cached.value);
        return;
      }
      if (eventStore.connectionString && !eventStore.ready) {
        sendJson(response,503,{error:'データベース接続待ちです。検索結果は未確定です。'});
        return;
      }
      let pending = !options.fresh ? listenerPagePromises.get(cacheKey) : null;
      if (!pending) {
        pending = (async () => {
          if (options.sort === "contribution" || options.sort === "recent_contribution") {
            return eventStore.listenerContributionPage(options);
          }
          const startedAt = performance.now();
          const result = await eventStore.listeners(options);
          const pageFinishedAt = performance.now();
          const ranks = await eventStore.listenerContributionRankings({
            username: options.username,
            fresh: options.fresh,
            waitForRefresh: false
          });
          return {
            ...result,
            items: result.items.map((item) => ({ ...item, ...publicContributionRank(ranks.byUserId.get(item.userId) || noContributionRank(Boolean(ranks.generatedAt))) })),
            rankingGeneratedAt: ranks.generatedAt,
            rankingPending: Boolean(ranks.pending),
            searchTimings: {
              pageMs: Math.round(pageFinishedAt - startedAt),
              savedRankMs: Math.round(performance.now() - pageFinishedAt)
            }
          };
        })();
        listenerPagePromises.set(cacheKey, pending);
      }
      try {
        const value = await pending;
        if (value.searchTimings) response.setHeader("Server-Timing", `ledger-page;dur=${value.searchTimings.pageMs}, ledger-saved-ranks;dur=${value.searchTimings.savedRankMs}`);
        setBoundedCache(listenerPageCache, cacheKey, { at: Date.now(), value }, LISTENER_PAGE_CACHE_MAX);
        sendJson(response, 200, value);
      } finally {
        if (listenerPagePromises.get(cacheKey) === pending) listenerPagePromises.delete(cacheKey);
      }
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  const listenerAvatarMatch = url.pathname.match(/^\/api\/listeners\/([^/]+)\/avatar$/);
  if (listenerAvatarMatch && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const avatar = await eventStore.listenerAvatarData(decodeURIComponent(listenerAvatarMatch[1]));
      if (!avatar?.data) {
        sendJson(response, 404, { error: "保存済みアイコンがありません" });
        return;
      }
      response.writeHead(200, {
        "Content-Type": avatar.mime || "image/jpeg",
        "Content-Length": avatar.data.length,
        "Cache-Control": "private, max-age=86400"
      });
      response.end(avatar.data);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  const birthdayMatch = url.pathname.match(/^\/api\/listeners\/([^/]+)\/birthday$/);
  if (birthdayMatch) {
    if (!requireListenerAdmin(request,response)) return;
    try {
      const userId=decodeURIComponent(birthdayMatch[1]);
      if (request.method === "DELETE") {
        await eventStore.pool.query('DELETE FROM listener_birthdays WHERE user_id=$1',[userId]);
        sendJson(response,200,{ok:true});
      }else if (request.method === "GET") sendJson(response,200,await eventStore.listenerBirthday(userId));
      else if (request.method === "PUT") {
        const {birthday}=await readBody(request);
        if (!validBirthday(birthday)) { sendJson(response,400,{error:"正しい月日を入力してください"}); return; }
        sendJson(response,200,await eventStore.registerBirthday(userId,birthday,true));
      } else sendJson(response,405,{error:"Method not allowed"});
    } catch (error) { sendJson(response,500,{error:shortError(error)}); }
    return;
  }

  if (url.pathname === '/api/listeners/trial-metrics' && request.method === 'GET') {
    if (!requireListenerAdmin(request, response)) return;
    let options;
    try {
      options = trialOptions({ids:url.searchParams.get('ids'),username:url.searchParams.get('username'),at:url.searchParams.get('at')});
    } catch (error) {
      sendJson(response,400,{error:shortError(error)}); return;
    }
    try { sendJson(response,200,await eventStore.listenerTrialMetrics(options)); }
    catch (error) { sendJson(response,503,{error:shortError(error)}); }
    return;
  }

  if (url.pathname === "/api/listeners/reviewed-performance-answer" && request.method === "POST") {
    if (!requireListenerAdmin(request,response)) return;
    try {
      const {eventKey,userId,summary}=await readBody(request);
      if (![eventKey,userId,summary].every(v=>typeof v==="string" && v.trim() && v.length<=600)) {
        sendJson(response,400,{error:"invalid answer"});return;
      }
      const saved=await importReviewed(eventStore.pool,eventKey,userId,summary);
      sendJson(response,saved?200:404,{saved});
    }catch{sendJson(response,503,{error:"回答を保存できませんでした。"});}
    return;
  }
  if (url.pathname === "/api/listeners/previous-comment-note" && request.method === "POST") {
    if (!requireListenerAdmin(request,response)) return;
    try {
      const {sessionId,userId}=await readBody(request);
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)
          || typeof userId!=="string" || !userId.length || userId.length>200) {
        sendJson(response,400,{error:"invalid listener or session"});return;
      }
      if (!eventStore.ready || process.env.LIVE_AI_DISABLED==="true") throw Error();
      const result=await previousCommentNote({pool:eventStore.pool,sessionId,userId,apiKey:process.env.OPENAI_API_KEY});
      response.setHeader("Cache-Control","no-store");
      sendJson(response,200,result);
    } catch {sendJson(response,503,{error:"前回の話題を取得できませんでした。"});}
    return;
  }

  if (url.pathname === "/api/listeners/ai-report" && request.method === "POST") {
    if (!requireListenerAdmin(request, response)) return;
    if (!eventStore.ready) { sendJson(response, 503, { error: "データベースの準備中です" }); return; }
    if (!globalThis.process?.env?.OPENAI_API_KEY) { sendJson(response, 503, { error: "RenderにOPENAI_API_KEYを設定してください" }); return; }
    if (commentAiInFlight || Date.now() - lastCommentAiRequestAt < 25000) {
      sendJson(response, 429, { error: "AI分析は25秒以上の間隔を空けて実行してください" }); return;
    }
    commentAiInFlight = true;
    lastCommentAiRequestAt = Date.now();
    try {
      const body = await readBody(request);
      const report = await createDailyCommentReport({
        pool: eventStore.pool,
        username: normalizeTikTokUsername(body.username || "mentalist_k"),
        day: String(body.day || ""),
        apiKey: globalThis.process.env.OPENAI_API_KEY,
        model: globalThis.process.env.OPENAI_COMMENT_MODEL || "gpt-6-luna"
      });
      sendJson(response, 200, report);
    } catch (error) {
      const message = String(error?.message || "AI分析に失敗しました");
      const status = /日付|配信者ID|未来|利用できない/.test(message) ? 400
        : /OPENAI_API_KEY/.test(message) ? 503 : 502;
      sendJson(response, status, { error: message });
    } finally {
      commentAiInFlight = false;
    }
    return;
  }

  if (url.pathname === "/api/listeners/comment-search" && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    if (!eventStore.ready) { sendJson(response,503,{error:"データベースの準備中です"}); return; }
    try {
      sendJson(response,200,await searchComments(eventStore.pool,{
        search:url.searchParams.get("search")||"", username:normalizeTikTokUsername(url.searchParams.get("username")||""), cursor:url.searchParams.get("cursor")||""
      }));
    } catch(error) { sendJson(response,503,{error:shortError(error)}); }
    return;
  }

  const firstVisitCheckMatch = url.pathname.match(/^\/api\/listeners\/([^/]+)\/first-visit-check$/);
  if (firstVisitCheckMatch && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    const session = sessions.get(url.searchParams.get('sessionId'));
    if (!session || !session.recordingEnabled) {
      sendJson(response,404,{error:'記録中の配信セッションを指定してください'}); return;
    }
    const startedAt = Date.now();
    const history = await eventStore.priorListenerHistory({
      sessionId:session.id,roomId:session.roomId,username:session.username,
      userId:decodeURIComponent(firstVisitCheckMatch[1]),uniqueId:url.searchParams.get('uniqueId')||''
    });
    // Read only: never emit a popup or change the per-LIVE notification deduplication sets.
    sendJson(response,history.known?200:503,{...history,
      eligible:history.known?history.hasPriorInteraction||history.priorVisitCount>=3:null,
      elapsedMs:Date.now()-startedAt});
    return;
  }

  const listenerHistoryMatch = url.pathname.match(/^\/api\/listeners\/([^/]+)\/history$/);
  if (listenerHistoryMatch && request.method === "GET") {
    if (!requireListenerAdmin(request, response)) return;
    try {
      const userId=decodeURIComponent(listenerHistoryMatch[1]);
      const username=normalizeTikTokUsername(url.searchParams.get("username") || "");
      const kind=url.searchParams.get("kind")==="visits"?"visits":"comments";
      const withVisits=kind==="comments"&&url.searchParams.get("includeVisits")==="1";
      if(kind==="visits" && url.searchParams.get("recentOnly")==="1"){
        const recentVisits=await eventStore.recentListenerVisits(userId,username);
        sendJson(response,200,{recentVisits});
        return;
      }
      const visitsDeferred=withVisits && url.searchParams.get("deferVisits")==="1";
      const withAnswers=withVisits && username && url.searchParams.get("includeAnswers")==="1";
      const [history,recentVisits,performanceAnswers,flags]=await Promise.all([
        eventStore.listenerHistory(userId,{username,kind,
          ...(withVisits?{viewer:true}:{}),
          limit:withVisits?40:Number(url.searchParams.get("limit")||200),
          offset:withVisits?0:Number(url.searchParams.get("offset")||0)}),
        withVisits&&!visitsDeferred?eventStore.recentListenerVisits(userId,username).catch(()=>null):undefined,
        withAnswers?listAnswers(eventStore.pool,username,userId).catch(()=>null):undefined,
        withVisits && url.searchParams.get("flags")==="1" && eventStore.ready
          ?eventStore.pool.query('SELECT good_impression AS "goodImpression", needs_attention AS "needsAttention", gift_excluded AS "giftExcluded" FROM listeners WHERE user_id=$1',[userId]).then(r=>r.rows[0]||null).catch(()=>null):undefined,
      ]);
      sendJson(response,200,withVisits?{...history,recentVisits,visitsDeferred,performanceAnswers,flags}:history);
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
    }
    return;
  }

  const listenerMatch = url.pathname.match(/^\/api\/listeners\/([^/]+)$/);
  if (listenerMatch) {
    if (!requireListenerAdmin(request, response)) return;
    const userId = decodeURIComponent(listenerMatch[1]);
    try {
      if (request.method === "GET") {
        const detail = await eventStore.listenerDetail(userId, {
          username: normalizeTikTokUsername(url.searchParams.get("username") || "")
        });
        if (detail) {
          const ranks = await eventStore.listenerContributionForIds({
            username: normalizeTikTokUsername(url.searchParams.get("username") || ""),
            userIds: [userId]
          });
          detail.listener = { ...detail.listener, ...ranks.get(userId) };
        }
        sendJson(response, detail ? 200 : 404, detail || { error: "リスナーが見つかりません" });
        return;
      }
      if (request.method === "PATCH") {
        const updated = await eventStore.updateListener(userId, await readBody(request));
        if (updated) clearListenerCaches();
        if (updated) {
          attentionRevision += 1;
          attentionAlerts.update(updated.userId, updated.needsAttention);
          welcomeAlerts.update(updated.userId, updated.welcomeNotice);
        }
        sendJson(response, updated ? 200 : 404, updated || { error: "リスナーが見つかりません" });
        return;
      }
    } catch (error) {
      sendJson(response, 500, { error: shortError(error) });
      return;
    }
  }

  const profileMatch = url.pathname.match(/^\/api\/profile\/([^/]+)$/);
  if (request.method === "GET" && profileMatch) {
    try {
      const username = normalizeTikTokUsername(decodeURIComponent(profileMatch[1]));
      if (!isValidUsername(username)) {
        sendJson(response, 400, { error: "TikTok IDは2から32文字の英数字、_、.で入力してください。" });
        return;
      }
      sendJson(response, 200, await fetchStreamerProfile(username));
    } catch (error) {
      sendJson(response, 502, {
        username: normalizeTikTokUsername(decodeURIComponent(profileMatch[1] || "")),
        displayName: normalizeTikTokUsername(decodeURIComponent(profileMatch[1] || "")),
        ok: false,
        error: diagnoseConnectError(error)
      });
    }
    return;
  }

  const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)(?:\/([^/]+))?$/);
  if (sessionMatch) {
    const session = sessions.get(sessionMatch[1]);
    const action = sessionMatch[2] || "";
    if (!session) {
      sendJson(response, 404, { error: "セッションが見つかりません。" });
      return;
    }

    if (action === 'ai-assist' && ['GET', 'POST'].includes(request.method)) {
      if (!requireListenerAdmin(request, response)) return;
      if (request.method === 'GET') {
        const result = liveAi.snapshot(session.id, { renew: true });
        if (url.searchParams.get('version') === String(result.version)) {
          const { items, ...status } = result;
          sendJson(response, 200, { ...status, unchanged: true });
        } else sendJson(response, 200, result);
      } else {
        try {
          const body = await readBody(request);
          if ((body.association !== undefined && typeof body.association !== 'boolean') || (body.association && body.quiz)) {
            sendJson(response,400,{error:'連想ゲームの設定が不正です。'});
          } else if (body.quiz !== undefined && typeof body.quiz !== 'boolean') {
            sendJson(response, 400, { error: 'クイズモードの値が不正です。' });
          } else if (typeof body.enabled !== 'boolean') {
            sendJson(response, 400, { error: 'enabledは真偽値で指定してください。' });
          } else if (body.mode !== undefined && !isAiMode(body.mode)) {
            sendJson(response, 400, { error: 'AIの賢さは速さ優先・標準・賢さ優先から選択してください。' });
          } else if (body.enabled && session.stoppedAt) {
            sendJson(response, 409, { error: '次の配信でAI補足を開始します。' });
          } else {
            sendJson(response, 200, liveAi.configure(session.id, body.enabled, body.mode, body.quiz, body.association));
          }
        } catch {
          sendJson(response, 400, { error: 'AI補足の設定を読み取れませんでした。' });
        }
      }
      return;
    }

    if (request.method === "GET" && action === "events") {
      session.touch();
      const acceptsGzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(String(request.headers["accept-encoding"] || ""));
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        Vary: "Accept-Encoding",
        "X-Accel-Buffering": "no",
        ...(acceptsGzip ? { "Content-Encoding": "gzip" } : {})
      });
      const stream = acceptsGzip
        ? createGzip({ flush: zlibConstants.Z_SYNC_FLUSH })
        : response;
      if (acceptsGzip) stream.pipe(response);
      const output = liveOutput(response, stream, () => {
        clearInterval(keepAliveTimer);
        session.off("event", send);
      });
      const send = (event) => {
        output.write(`event: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`);
      };
      const keepAliveTimer = setInterval(() => {
        send({ type: "heartbeat", payload: { at: Date.now() } });
      }, 15000);
      keepAliveTimer.unref?.();
      request.once("close", output.close);
      // Subscribe before taking the initial snapshot. This closes the tiny gap
      // where a live event could previously arrive after the snapshot was made
      // but before the stream listener was attached.
      session.on("event", send);
      send({ type: "snapshot", payload: session.snapshot() });
      return;
    }

    if (request.method === "GET" && action === "snapshot") {
      session.touch();
      sendJson(response, 200, session.snapshot());
      return;
    }

    if (request.method === "GET" && action === "export.csv") {
      session.touch();
      response.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${session.username}-live.csv"`
      });
      const csv = session.recordingEnabled && eventStore.status().ready
        ? sessionRowsToCsv(await eventStore.sessionExportRows(session.id))
        : session.toCsv();
      response.end(csv);
      return;
    }

    if (request.method === "POST" && action === "demo") {
      if (!requireListenerAdmin(request, response)) return;
      if (session.recordingEnabled) {
        sendJson(response, 409, { error: "通常記録中の配信にはテストデータを追加できません。" });
        return;
      }
      addPreviewDemoEvents(session);
      sendJson(response, 200, session.snapshot());
      return;
    }

    if (request.method === "POST" && action === "stop") {
      session.stop();
      if (collectorPreviewSessionId === session.id) collectorPreviewSessionId = null;
      const stoppedSnapshot = session.snapshot();
      sendJson(response, 200, stoppedSnapshot);
      if (!session.recordingEnabled) {
        setTimeout(() => sessions.delete(session.id), 1000).unref?.();
      }
      return;
    }
  }

  if (request.method === "GET") {
    await serveStatic(response, url.pathname);
    return;
  }

  response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("Method not allowed");
});

await eventStore.init();
if(friends&&EXTERNAL_COLLECTOR_ENABLED){
  const flush=()=>friends.flush().catch(()=>console.warn('Koron scores unavailable'));
  void flush();
  setInterval(flush,1500).unref();
}
if(eventStore.ready) await loadAttentionReservations().catch(()=>{});

const refreshNoonRank = dailyRank(eventStore, "mentalist_k");
function tickNoonRank() {
  void refreshNoonRank();
  setTimeout(tickNoonRank, 60000 - Date.now() % 60000).unref();
}
tickNoonRank();

const collectorStream=attachCollectorStream(server,{enabled:EXTERNAL_COLLECTOR_ENABLED,
  authorize:request=>isAuthorizedWithKey(request,COLLECTOR_INGEST_KEY),ingest:ingestCollectorBatch});

server.listen(PORT, () => {
  console.log(`TikTok LIVE app: http://localhost:${PORT}`);
});

if ((EXTERNAL_COLLECTOR_ENABLED || providerInfo.paidApiReady) && eventStore.status().ready) {
  void refreshScreenshotWatch().catch(()=>{});
  restorePersistentSessions().catch((error) => {
    console.error(`Session restore failed: ${shortError(error)}`);
  });
}

setInterval(() => {
  maintainDatabaseConnection().catch(() => {});
}, DATABASE_RETRY_MS).unref?.();

// Independent of recovery: a stuck DB query must not stop diagnostic sampling.
let performanceScanBusy=false;
setInterval(async()=>{
  const key=globalThis.process?.env?.OPENAI_API_KEY;
  if(performanceScanBusy||!eventStore.ready||!key||globalThis.process.env.LIVE_AI_DISABLED==="true")return;
  performanceScanBusy=true;
  try {await scanAnswers(eventStore.pool,key);}
  catch {console.warn("Performance answer scan deferred");}
  finally {performanceScanBusy=false;}
},60000).unref?.();

setInterval(() => {
  const status = eventStore.status();
  const current = [...sessions.values()];
  eventStore.runtimeDiagnostics.sample({
    ready: status.ready, pools: status.pools,
    pending: current.reduce((n,s) => n + s.pendingDatabaseEvents.length + s.persistenceQueues.critical.length + s.persistenceQueues.background.length,0),
    visitPending: eventStore.visitEnrichmentPending,
    activeStream: current.some(s => s.recordingEnabled && Date.now() - Number(s.lastEventAt || 0) < 900000),
    memory: process.memoryUsage(), liveOutput: outputStats()
  });
}, 15000).unref?.();

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.stoppedAt && session.stoppedAt + SESSION_TTL_MS < now) {
      sessions.delete(id);
    }
  }
}, 1000 * 60 * 10).unref?.();

function getUptimeSeconds() {
  if (typeof globalThis.process?.uptime === "function") {
    return globalThis.process.uptime();
  }
  return 0;
}

async function restorePersistentSessions() {
  const saved = await eventStore.restorableSessions(
    Number(globalThis.process?.env?.SESSION_RESTORE_MAX_AGE_HOURS || 12)
  );
  const restoredUsernames = new Set();
  for (const item of saved) {
    const username = normalizeTikTokUsername(item.username);
    if (!isValidUsername(username) || restoredUsernames.has(username.toLowerCase())) continue;
    if ([...sessions.values()].some((session) => session.recordingEnabled && session.username.toLowerCase() === username.toLowerCase())) continue;
    restoredUsernames.add(username.toLowerCase());
    const session = new LiveSession(username, {
      id: item.id,
      startedAt: item.startedAt,
      roomId: item.roomId
    });
    sessions.set(session.id, session);
    if (EXTERNAL_COLLECTOR_ENABLED) {
      session.lastCollectorAt = item.lastCollectorAt ? new Date(item.lastCollectorAt).getTime() : null;
      session.lastCollectorHeartbeatAt = session.lastCollectorAt;
      session.lastCollectorEventAt = item.lastCollectorEventAt ? new Date(item.lastCollectorEventAt).getTime() : null;
      prepareCollectorSession(session);
    } else {
      session.start();
    }
  }
}

async function maintainDatabaseConnection() {
  if (databaseRecoveryPending) return false;
  databaseRecoveryPending = true;
  const wasReady = eventStore.status().ready;
  try {
    const ready = await eventStore.ensureReady();
    if (!ready) return false;
    // Auxiliary flags must not hold up durable inbox recovery.
    void gameHistory.ready().catch(()=>{});
    void refreshAttentionIds().catch(() => {});
    if(!wasReady || !attentionReservationsLoaded) void loadAttentionReservations().catch(()=>{});
    void refreshScreenshotWatch().catch(()=>{});
    if (!wasReady && (EXTERNAL_COLLECTOR_ENABLED || providerInfo.paidApiReady)) {
      await restorePersistentSessions();
    }
    for (const session of sessions.values()) {
      if (!session.recordingEnabled) continue;
      if (!wasReady || session.pendingDatabaseEvents.length || session.pendingVisitChecks.size) {
        await eventStore.saveSession(session);
      }
      await session.retryPendingVisits();
      await session.flushPendingDatabaseEvents();
    }
    await eventStore.recoverInbox([...sessions.values()]
      .filter(session => session.pendingDatabaseEvents.length || session.persistenceWorkerPromise
        || session.persistenceQueues.critical.length || session.persistenceQueues.background.length)
      .map(session => session.id));
    const retentionBlocked = [...sessions.values()].some(session => session.pendingDatabaseEvents.length
      || session.persistenceWorkerPromise || session.persistenceQueues.critical.length
      || session.persistenceQueues.background.length
      || session.recordingEnabled && session.status === "live"
        && Date.now() - Number(session.lastEventAt || 0) < 15 * 60 * 1000);
    await eventStore.maintainCommentRetention({ blocked: retentionBlocked });
    return true;
  } finally {
    databaseRecoveryPending = false;
  }
}

async function backfillListenerAvatars({ limit = 10, offset = 0 } = {}) {
  const apiKey = String(globalThis.process?.env?.TIKTOOLS_API_KEY || "").trim();
  if (!apiKey) throw new Error("Tik.tools APIキーが設定されていません");
  const candidates = await eventStore.listenersMissingAvatars({ limit, offset });
  if (!candidates.length) return { requested: 0, updated: 0, failed: 0, items: [] };
  const profiles = await fetchTikToolsProfilesByUserIds(candidates.map((candidate) => candidate.userId), apiKey);
  const items = [];
  for (const candidate of candidates) {
    try {
      const profile = profiles.get(String(candidate.userId));
      if (!profile) throw new Error("Tik.toolsからユーザー情報が返りませんでした");
      const avatarUrl = avatarUrlFromUser(profile);
      if (!avatarUrl) throw new Error("プロフィール画像が見つかりません");
      const updated = await eventStore.updateListenerAvatar(candidate.userId, {
        uniqueId: profile.uniqueId || profile.username || candidate.uniqueId,
        nickname: profile.nickname || candidate.nickname,
        avatarUrl
      });
      items.push({ userId: candidate.userId, uniqueId: candidate.uniqueId, ok: Boolean(updated) });
    } catch (error) {
      items.push({ userId: candidate.userId, uniqueId: candidate.uniqueId, ok: false, error: shortError(error) });
    }
  }
  return {
    requested: candidates.length,
    updated: items.filter((item) => item.ok).length,
    failed: items.filter((item) => !item.ok).length,
    items
  };
}

async function importResolvedListenerAvatars(rawItems) {
  const input = Array.isArray(rawItems) ? rawItems.slice(0, 20) : [];
  if (!input.length) throw new Error("アイコン情報がありません");
  const items = [];
  for (const profile of input) {
    const userId = String(profile?.userId || profile?.user_id || profile?.id || "").trim();
    const uniqueId = String(profile?.uniqueId || profile?.username || "").replace(/^@/, "").trim();
    const avatarUrl = avatarUrlFromUser(profile);
    const targetUserId = await eventStore.listenerIdForIdentity({ userId, uniqueId });
    if ((!/^\d+$/.test(userId) && !uniqueId) || !targetUserId || !/^https:\/\//i.test(avatarUrl)) {
      items.push({ userId, uniqueId, ok: false, error: "一致するユーザーまたは画像URLがありません" });
      continue;
    }
    const updated = await eventStore.updateListenerAvatar(targetUserId, {
      uniqueId,
      nickname: profile.nickname || "",
      avatarUrl
    });
    let cached = false;
    const imageBase64 = String(profile?.imageBase64 || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    const mime = String(profile?.imageMime || "image/jpeg").toLowerCase();
    if (updated && imageBase64 && /^image\/[a-z0-9.+-]+$/i.test(mime)) {
      const imageData = Buffer.from(imageBase64, "base64");
      if (imageData.length > 0 && imageData.length <= 1024 * 1024) {
        cached = await eventStore.storeListenerAvatarData(targetUserId, await optimizeAvatarImage(imageData));
      }
    }
    items.push({ userId, uniqueId, targetUserId, ok: Boolean(updated), cached });
  }
  return {
    requested: input.length,
    updated: items.filter((item) => item.ok).length,
    failed: items.filter((item) => !item.ok).length,
    items
  };
}

async function cacheListenerAvatar(userId, avatarUrl) {
  const id = String(userId || "").trim();
  const url = String(avatarUrl || "").trim();
  if (!id || !/^https:\/\//i.test(url)) return false;
  return runAvatarCacheWork(id, async () => {
    if (await eventStore.listenerHasCachedAvatar(id)) return true;
    const response = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0", accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return false;
    const mime = String(response.headers.get("content-type") || "image/jpeg").split(";")[0];
    if (!mime.startsWith("image/")) return false;
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length || data.length > 1024 * 1024) return false;
    return await eventStore.storeListenerAvatarData(id, await optimizeAvatarImage(data));
  });
}

async function compactListenerAvatars({ limit = 25, after = "" } = {}) {
  const candidates = await eventStore.avatarCompactionCandidates({ limit, after });
  let updated = 0;
  let savedBytes = 0;
  for (const candidate of candidates) {
    try {
      const optimized = await optimizeAvatarImage(candidate.data);
      if (optimized.data.length >= candidate.data.length) continue;
      if (await eventStore.replaceListenerAvatarData(candidate.userId, optimized)) {
        updated += 1;
        savedBytes += candidate.data.length - optimized.data.length;
      }
    } catch {}
  }
  return {
    scanned: candidates.length,
    updated,
    savedBytes,
    nextAfter: candidates.at(-1)?.userId || "",
    done: candidates.length < Math.min(50, Math.max(1, Number(limit || 25)))
  };
}

async function fetchTikToolsProfilesByUserIds(userIds, apiKey) {
  const url = new URL("https://api.tik.tools/webcast/resolve_user_ids");
  url.searchParams.set("apiKey", apiKey);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json"
    },
    body: JSON.stringify({ user_ids: userIds.map(String) })
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Tik.toolsユーザー変換APIが利用できません（HTTP ${response.status}）`);
  }
  if (!response.ok || (payload.status_code != null && payload.status_code !== 0)) {
    throw new Error(payload.error || payload.message || payload.status_msg || payload.detail || `Tik.toolsユーザー変換失敗（HTTP ${response.status}）`);
  }
  const data = payload.data?.users || payload.data || payload.users || {};
  const profiles = new Map();
  if (Array.isArray(data)) {
    for (const profile of data) {
      const userId = String(profile?.userId || profile?.user_id || profile?.id || "");
      if (userId) profiles.set(userId, profile);
    }
  } else {
    for (const [userId, profile] of Object.entries(data)) {
      if (profile && typeof profile === "object") profiles.set(String(userId), profile);
    }
  }
  return profiles;
}

export { server };
