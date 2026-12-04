// Recharged RANKED matches as rated MSC 1v1 matches. The Recharged WFC server reports each match to
// the website's API (website ADR 0016), which stores it as 'pending' in ExternalMatchReport; futbot
// stays the only writer of ratings and rates those reports here.
//
// Two runners share one lock, so they never overlap: the fast loop rates a new report about a second
// after it arrives (the website's POST /matches waits for it, so the players see their new ELO when
// the match ends), and the rated queue's minute tick runs its season transitions and then every report
// still pending (the fallback: reports that waited for a profile, failed, or arrived while futbot was
// down). Because the season transitions run under the same lock, a season is never finalized under a
// report being rated.
//
// A report becomes an ordinary completed rated match, as a queue match does: RatedMatch with the
// MatchCode recharged:<report id>, ELO, placement, rank, wins and losses, season rewards, the Discord
// rank role and the legacy mirror (WHR, all-time records, head to head); the rank role and the mirror
// follow right after, in the background. It counts in the season in which it was played, while that
// season is not finalized yet. The score is the games each player won, as the WFC server sends it:
// RANKED is one game (first to 10 goals, owner 2026-12-03), so 1-0. Each report is closed once: 'rated'
// with its RatedMatchId, or 'rejected' with a reason. Every step can run again after a stop at any
// point without rating a match twice: the MatchCode is unique, the match creation and the rating find
// what an earlier run wrote, and a report is closed only while it is pending.
const ExternalMatchReportDao = require('../db/daos/externalMatchReportDao');
const RatedMatchDao = require('../db/daos/ratedMatchDao');
const competitiveRating = require('./competitiveRating');
const { RatedMatchStateError } = require('../db/errors');
const { isConnectionFailure } = require('../db/connectionHealth');
const CONSTANTS = require('../utils/constants');

const reportDao = new ExternalMatchReportDao();
const ratedMatchDao = new RatedMatchDao();

const RECHARGED_GAME_ID = CONSTANTS.SQL_GAME_TYPE_TO_NUMBER.MSC;
const RECHARGED_MODE = '1v1';
const MATCH_CODE_PREFIX = 'recharged:';
// Reports rated per run. The API takes at most 120 reports a minute per key.
const REPORTS_PER_RUN = 50;
// A Discord account without a profile may still log in to Recharged a little later (POST /players
// creates the profile); until then its reports wait, then they are rejected.
const MISSING_PROFILE_GRACE_MINUTES = 24 * 60;
// A report whose rating fails for another reason than a lost connection is tried again later.
const FAILURE_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
// The fast loop: one cheap look for new reports a second. After a failed look it waits longer.
const FAST_INTERVAL_MS = 1000;
const FAST_FAILURE_BACKOFF_MS = [5_000, 15_000, 60_000];
// The fast loop reads the reports above the highest id it saw, less this many: a report whose insert
// committed after a later one's is still found, and a report it holds back stays in reach.
const FAST_LOOK_BEHIND_IDS = 100;

const REJECT_REASONS = Object.freeze({
    // A Discord id without a player profile on mariostrikers.gg, still after the grace period.
    PLAYER_NOT_FOUND: 'player_not_found',
    // Played outside a season that can still be rated: between two seasons, or in a finalized one.
    SEASON_CLOSED: 'season_closed'
});

const OPEN_SEASON_STATES = new Set(['active', 'ending']);

const failuresByReportId = new Map();

function isRechargedReportsEnabled(env = process.env) {
    const value = String(env.RECHARGED_REPORTS_ENABLED ?? '').trim().toLowerCase();
    return !['false', '0', 'off', 'no'].includes(value);
}

function buildRechargedMatchCode(reportId) {
    return `${MATCH_CODE_PREFIX}${reportId}`;
}

// The games each player won, as reported: the higher score wins the series.
function toSeriesResult(report) {
    const team1Score = Number(report.Player1Score);
    const team2Score = Number(report.Player2Score);
    return {
        winnerTeamNumber: team1Score > team2Score ? 1 : 2,
        team1Score,
        team2Score,
        firstTo: Math.max(team1Score, team2Score)
    };
}

// 'open': rate into it; 'waiting': the season has started by the clock but is not activated yet (it
// is activated on the same tick, or once the season before it is finalized); 'closed': reject.
function getSeasonVerdict(season) {
    if (!season) return 'closed';
    const lifecycle = String(season.LifecycleStatus ?? '');
    if (OPEN_SEASON_STATES.has(lifecycle)) return 'open';
    if (lifecycle === 'scheduled' && !season.IsCompleted) return 'waiting';
    return 'closed';
}

// The lock of both runners: work runs after every earlier work has settled, in call order.
let exclusiveTail = Promise.resolve();
let exclusiveDepth = 0;

function runRechargedExclusive(work) {
    exclusiveDepth += 1;
    const run = exclusiveTail.then(() => work()).finally(() => {
        exclusiveDepth -= 1;
    });
    exclusiveTail = run.catch(() => {});
    return run;
}

function isRechargedExclusiveBusy() {
    return exclusiveDepth > 0;
}

async function reject(report, reason) {
    const closed = await reportDao.markRejected({ reportId: report.Id, reason });
    return { status: 'rejected', reason, closed };
}

async function rateReport(report, season, existingMatch, client) {
    const matchCode = buildRechargedMatchCode(report.Id);
    const result = toSeriesResult(report);
    const ratedMatch = await ratedMatchDao.createMatchWithDetails({
        matchCode,
        gameId: RECHARGED_GAME_ID,
        mode: RECHARGED_MODE,
        firstTo: result.firstTo,
        seasonId: existingMatch?.SeasonId ?? season.Id,
        homeTeamNumber: 1,
        awayTeamNumber: 2,
        participants: [
            { playerId: report.Player1Id, discordId: report.Player1DiscordId, teamNumber: 1, isRepresentative: true },
            { playerId: report.Player2Id, discordId: report.Player2DiscordId, teamNumber: 2, isRepresentative: true }
        ],
        guildId: CONSTANTS.GUILD_ID,
        panelChannelId: null,
        threadId: null,
        threadUrl: null
    });

    let competitive;
    try {
        competitive = await competitiveRating.recordCompetitiveResult({
            ratedMatchId: ratedMatch.id,
            matchCode,
            seasonId: existingMatch?.SeasonId ?? season.Id,
            gameType: RECHARGED_GAME_ID,
            mode: RECHARGED_MODE,
            winnerTeamNumber: result.winnerTeamNumber,
            team1Score: result.team1Score,
            team2Score: result.team2Score,
            homeTeamNumber: 1,
            awayTeamNumber: 2,
            client,
            guildId: CONSTANTS.GUILD_ID,
            completedAtUtc: report.PlayedAtUtc
        });
    } catch (error) {
        // The season finalization cancelled the match between its creation and its rating.
        if (error instanceof RatedMatchStateError) {
            return reject(report, REJECT_REASONS.SEASON_CLOSED);
        }
        throw error;
    }
    if (!competitive) {
        throw new Error(`Season ${season.Id} was not found while rating ${matchCode}.`);
    }

    const closed = await reportDao.markRated({ reportId: report.Id, ratedMatchId: ratedMatch.id });
    return {
        status: 'rated',
        closed,
        ratedMatchId: ratedMatch.id,
        matchNumber: ratedMatch.matchNumber,
        seasonId: competitive.seasonId,
        changes: competitive.changes ?? []
    };
}

async function processRechargedReport(report, { client = null } = {}) {
    const existingMatch = await reportDao.getRatedMatchByCode(buildRechargedMatchCode(report.Id));
    if (existingMatch) {
        const status = String(existingMatch.Status ?? '');
        // An earlier run rated the match and stopped before closing the report. A match staff rolled
        // back afterwards stays rolled back: it is never rated again.
        if (status === 'completed' || status === 'rolled_back') {
            const closed = await reportDao.markRated({ reportId: report.Id, ratedMatchId: existingMatch.Id });
            return { status: 'rated', closed, ratedMatchId: existingMatch.Id, matchNumber: existingMatch.MatchNumber, resumed: true };
        }
        if (status === 'cancelled') {
            return reject(report, REJECT_REASONS.SEASON_CLOSED);
        }
        // 'creating' or 'active': an earlier run stopped half way; finish it below.
    }

    const season = await reportDao.getSeasonAt(report.PlayedAtUtc);
    const verdict = getSeasonVerdict(season);
    if (verdict === 'waiting') {
        return { status: 'waiting', reason: 'season_not_active_yet' };
    }
    if (verdict === 'closed') {
        return reject(report, REJECT_REASONS.SEASON_CLOSED);
    }

    // The fast loop hands out reports with both profiles only; the minute tick hands out one without
    // them only after its grace period.
    if (!report.Player1Id || !report.Player2Id) {
        return reject(report, REJECT_REASONS.PLAYER_NOT_FOUND);
    }

    return rateReport(report, season, existingMatch, client);
}

function getBackoffMs(schedule, failureCount) {
    return schedule[Math.min(failureCount, schedule.length) - 1];
}

function recordFailure(report, error, now, onReportFailed) {
    const previous = failuresByReportId.get(report.Id);
    const count = (previous?.count ?? 0) + 1;
    failuresByReportId.set(report.Id, { count, retryAt: now + getBackoffMs(FAILURE_BACKOFF_MS, count) });
    console.error(`[Recharged] Report ${report.Id} (${report.ExternalMatchId}) failed (attempt ${count}): ${error.message}`);
    // Staff hear about a report once per bot start, not on every retry.
    if (count === 1 && typeof onReportFailed === 'function') {
        try {
            onReportFailed(report, error);
        } catch (logError) {
            console.error(`[Recharged] Failure log failed: ${logError.message}`);
        }
    }
}

function describeOutcome(report, outcome) {
    const label = `[Recharged] Report ${report.Id} (${report.ExternalMatchId})`;
    if (outcome.status === 'rated') {
        const deltas = (outcome.changes ?? [])
            .map(change => `player ${change.playerId} ${change.eloDelta >= 0 ? '+' : ''}${Math.round(change.eloDelta)}`)
            .join(', ');
        return `${label} rated as MSC 1v1 #${outcome.matchNumber ?? '?'} (RatedMatch ${outcome.ratedMatchId}${outcome.resumed ? ', resumed' : ''}${deltas ? `; ${deltas}` : ''})`;
    }
    if (outcome.status === 'rejected') {
        return `${label} rejected: ${outcome.reason}`;
    }
    return `${label} waits: ${outcome.reason}`;
}

function byPlayedAt(a, b) {
    return new Date(a.PlayedAtUtc).getTime() - new Date(b.PlayedAtUtc).getTime() || Number(a.Id) - Number(b.Id);
}

// Rates the given reports in order. A lost connection ends the run (the next run starts over); any
// other failure only holds back that report for a while.
async function processReports(reports, { client, now, onReportFailed }) {
    const summary = { rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 };
    let attempted = 0;
    for (const report of reports) {
        if (attempted >= REPORTS_PER_RUN) break;
        const failure = failuresByReportId.get(report.Id);
        if (failure && failure.retryAt > now) {
            summary.deferred += 1;
            continue;
        }
        attempted += 1;
        try {
            const outcome = await processRechargedReport(report, { client });
            summary[outcome.status] += 1;
            failuresByReportId.delete(report.Id);
            console.log(describeOutcome(report, outcome));
        } catch (error) {
            if (isConnectionFailure(error)) throw error;
            summary.failed += 1;
            recordFailure(report, error, now, onReportFailed);
        }
    }
    return summary;
}

// The minute tick's run: every pending report, oldest played first.
async function processPendingRechargedReports({ client = null, now = Date.now(), onReportFailed = null } = {}) {
    if (!isRechargedReportsEnabled()) {
        return null;
    }

    const backedOff = [...failuresByReportId.values()].filter(failure => failure.retryAt > now).length;
    const reports = await reportDao.getPendingRechargedReports({
        limit: REPORTS_PER_RUN + backedOff,
        missingProfileGraceMinutes: MISSING_PROFILE_GRACE_MINUTES
    });
    return processReports(reports, { client, now, onReportFailed });
}

const fastLoop = {
    started: false,
    timer: null,
    afterId: 0,
    failures: 0,
    options: {}
};

// The fast loop's run: the reports above its look-behind floor that can be rated now, oldest played
// first. The floor follows the highest report id there is.
async function processNewRechargedReports({ client = null, now = Date.now(), onReportFailed = null } = {}) {
    if (!isRechargedReportsEnabled()) {
        return null;
    }

    const { maxId, reports } = await reportDao.getNewRechargedReports({ afterId: fastLoop.afterId, limit: REPORTS_PER_RUN });
    fastLoop.afterId = Math.max(fastLoop.afterId, Number(maxId) - FAST_LOOK_BEHIND_IDS, 0);
    if (!reports.length) {
        return { rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 };
    }
    return processReports([...reports].sort(byPlayedAt), { client, now, onReportFailed });
}

function scheduleFastRun(delayMs) {
    if (!fastLoop.started) return;
    fastLoop.timer = setTimeout(runFastLoopOnce, delayMs);
    fastLoop.timer.unref?.();
}

// One beat of the fast loop. While the minute tick holds the lock it skips the beat instead of queueing
// behind it; after a failure it waits longer and reports the first failure of a streak only.
async function runFastLoopOnce() {
    fastLoop.timer = null;
    let delayMs = FAST_INTERVAL_MS;
    if (!isRechargedExclusiveBusy()) {
        const { client = null, onReportFailed = null, onRunFailed = null } = fastLoop.options;
        try {
            await runRechargedExclusive(() => processNewRechargedReports({ client, onReportFailed }));
            fastLoop.failures = 0;
        } catch (error) {
            fastLoop.failures += 1;
            delayMs = getBackoffMs(FAST_FAILURE_BACKOFF_MS, fastLoop.failures);
            if (fastLoop.failures === 1 && typeof onRunFailed === 'function') {
                try {
                    onRunFailed(error);
                } catch (logError) {
                    console.error(`[Recharged] Failure log failed: ${logError.message}`);
                }
            }
        }
    }
    scheduleFastRun(delayMs);
}

function startRechargedReportLoop({ client = null, onReportFailed = null, onRunFailed = null } = {}) {
    if (fastLoop.started || !isRechargedReportsEnabled()) {
        return false;
    }
    fastLoop.started = true;
    fastLoop.failures = 0;
    fastLoop.options = { client, onReportFailed, onRunFailed };
    scheduleFastRun(FAST_INTERVAL_MS);
    return true;
}

function stopRechargedReportLoop() {
    fastLoop.started = false;
    if (fastLoop.timer) {
        clearTimeout(fastLoop.timer);
        fastLoop.timer = null;
    }
}

function __resetForTests() {
    stopRechargedReportLoop();
    failuresByReportId.clear();
    fastLoop.afterId = 0;
    fastLoop.failures = 0;
    fastLoop.options = {};
    exclusiveTail = Promise.resolve();
    exclusiveDepth = 0;
}

module.exports = {
    FAST_INTERVAL_MS,
    FAST_LOOK_BEHIND_IDS,
    MATCH_CODE_PREFIX,
    MISSING_PROFILE_GRACE_MINUTES,
    REJECT_REASONS,
    REPORTS_PER_RUN,
    buildRechargedMatchCode,
    getSeasonVerdict,
    isRechargedExclusiveBusy,
    isRechargedReportsEnabled,
    processNewRechargedReports,
    processPendingRechargedReports,
    processRechargedReport,
    runRechargedExclusive,
    startRechargedReportLoop,
    stopRechargedReportLoop,
    toSeriesResult,
    __runFastLoopOnceForTests: runFastLoopOnce,
    __resetForTests
};
