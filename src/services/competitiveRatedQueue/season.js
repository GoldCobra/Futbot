// The Discord side of the season steps. The website's engine runs them (its ADR 0020: ending, finalization with the
// running matches cancelled, activation) and leaves what futbot has to do in its outbox, CompetitiveDiscordEvent, in
// the step's own transaction. The engine loop works the events off in Id order, at most once each: an event is taken
// by deleting it, then handled; a failure is logged, as a lost notice was before.
// - season_ending: every search closed (their private notices, the panels), logged;
// - match_cancelled: the season-end notice in the match's thread, through the in-memory cancel funnel when the match
//   is live here, or from the stored row after a restart;
// - season_finalized: logged;
// - season_activated: every competitive rank role wiped, logged;
// - log_info / log_error: a line of the engine's background jobs (WHR, the mirror fallback, failures).
const {
    clearAllCompetitiveRankRoles,
    getPendingDiscordEvents,
    takeDiscordEvent
} = require('../competitiveRating');
const {
    BL_X_EMOJI,
    CANCELLED_THREAD_PREFIX,
    CONSTANTS
} = require('./constants');
const { quoteThreadLines } = require('./formatting');
const { state } = require('./state');
const {
    logRatedError,
    logRatedInfo,
    logRatedWarn
} = require('./runtimeLogger');
const { buildCancelledThreadSnapshotFromDb, finalizeThreadLifecycle } = require('./threadLifecycle');
const {
    cancelMatch,
    postTerminalThreadNotice,
    renderMatchCancelledNoticeMessage
} = require('./matchFlow');
const { closeAllSearchesForSeasonEnd } = require('./matchmaking');

const EVENTS_PER_RUN = 50;

function renderSeasonEndCancelMessage() {
    return quoteThreadLines(
        `${BL_X_EMOJI} Season ended. The match was cancelled because the season finalization grace period expired.`
    );
}

async function cancelInMemoryMatchForSeasonEnd(match, client) {
    // The season finalization transaction already flipped the DB row, so no cancelReason here.
    await cancelMatch(match, client, {
        cancelReason: null,
        reasonMessage: renderSeasonEndCancelMessage(),
        closeReason: `${match.gameType} competitive match cancelled by season end`,
        renameReason: `${match.gameType} competitive match season-end rename`,
        source: 'season_end',
        logEvent: 'match.season_end_cancelled',
        logDetails: { reason: 'season_end_cancelled' }
    });
}

async function finalizeSeasonEndCancelledThread(row, client) {
    if (!row?.ThreadId) {
        return;
    }
    const snapshot = buildCancelledThreadSnapshotFromDb(row);
    const thread = await client.channels.fetch(row.ThreadId).catch(() => null);
    await postTerminalThreadNotice(thread, snapshot, client, renderSeasonEndCancelMessage(), [], 'match.season_end_cancel_notice_failed');
    await postTerminalThreadNotice(thread, snapshot, client, renderMatchCancelledNoticeMessage(), [], 'match.cancel_notice_failed');
    await finalizeThreadLifecycle(snapshot, client, {
        prefix: CANCELLED_THREAD_PREFIX,
        closeReason: `${snapshot.gameType} competitive match cancelled by season end`,
        renameReason: `${snapshot.gameType} competitive match season-end rename`,
        result: 'cancelled',
        source: 'season_end_recovery'
    });
}

function parseDetail(event) {
    if (!event.Detail) return {};
    try {
        const detail = JSON.parse(event.Detail);
        return detail && typeof detail === 'object' ? detail : {};
    } catch {
        return {};
    }
}

async function handleMatchCancelled(event, detail, client) {
    const live = [...state.activeMatchesById.values()]
        .find(match => Number(match.ratedMatchId) === Number(event.RatedMatchId));
    if (live) {
        await cancelInMemoryMatchForSeasonEnd(live, client);
        return;
    }
    await finalizeSeasonEndCancelledThread({
        Id: event.RatedMatchId,
        MatchCode: detail.matchCode,
        GameType: detail.gameCode,
        ModeCode: detail.mode,
        MatchNumber: detail.matchNumber,
        SeasonMatchNumber: detail.seasonMatchNumber,
        ThreadId: detail.threadId,
        ThreadUrl: detail.threadUrl
    }, client);
}

async function handleSeasonActivated(event, client) {
    logRatedInfo(client, { all: true }, 'season.activated', { season: event.SeasonId });
    // Best effort: the season is active in the DB already, so a Discord failure is logged, not retried.
    const cleared = await clearAllCompetitiveRankRoles(client, CONSTANTS.GUILD_ID)
        .catch(error => {
            logRatedError(client, { all: true }, 'season.rank_roles_clear_failed', error);
            return null;
        });
    if (cleared) {
        logRatedWarn(client, { all: true }, 'season.rank_roles_cleared', {
            season: event.SeasonId,
            members: cleared.members,
            roles: cleared.rolesRemoved,
            failed: cleared.failed
        });
    }
}

async function handleDiscordEvent(event, client) {
    const detail = parseDetail(event);
    switch (event.Kind) {
        case 'season_ending': {
            const removedSearches = await closeAllSearchesForSeasonEnd(client);
            logRatedWarn(client, { all: true }, 'season.ending_started', { season: event.SeasonId, removedSearches });
            return;
        }
        case 'match_cancelled':
            await handleMatchCancelled(event, detail, client);
            return;
        case 'season_finalized':
            logRatedWarn(client, { all: true }, 'season.finalized', {
                season: event.SeasonId,
                cancelledMatches: detail.cancelledMatches ?? 0
            });
            return;
        case 'season_activated':
            await handleSeasonActivated(event, client);
            return;
        case 'log_info':
            logRatedInfo(client, { all: true }, detail.event ?? 'engine.info', detail.details ?? {});
            return;
        case 'log_error':
            logRatedError(client, { all: true }, detail.event ?? 'engine.error', detail.error ?? 'Unknown engine failure');
            return;
        default:
            console.warn(`[RatedQueue] Unknown engine event ${event.Kind} (${event.Id}) dropped`);
    }
}

// One pass over the engine's events, oldest first. Answers how many were handled and how many failed.
async function processDiscordEvents(client, { limit = EVENTS_PER_RUN } = {}) {
    const summary = { handled: 0, failed: 0 };
    const events = await getPendingDiscordEvents(limit);
    for (const event of events) {
        if (!(await takeDiscordEvent(event.Id))) continue;
        try {
            await handleDiscordEvent(event, client);
            summary.handled += 1;
        } catch (error) {
            summary.failed += 1;
            logRatedError(client, { all: true }, 'engine_event.failed', error, { kind: event.Kind, event: event.Id });
        }
    }
    return summary;
}

module.exports = {
    processDiscordEvents
};
