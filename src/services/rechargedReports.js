// Recharged RANKED matches as rated MSC 1v1 matches. The Recharged WFC server reports each match to
// the website's API (website ADR 0016), which stores it as 'pending' in ExternalMatchReport; futbot
// stays the only writer of ratings and rates those reports here.
//
// One loop does all of it: about once a second it rates the pending reports, oldest played first, so
// a report counts about a second after it arrives (the website's POST /matches waits for that and
// answers with both players' new rating). The same loop finishes whatever is still pending after a
// restart, retries a report that failed, and rejects one whose player has no profile after the grace
// period. Each report is rated under one lock with the rated queue's season transitions, so a season
// is never finalized under a report being rated, and the queue's tick never waits for more than one.
//
// A report becomes an ordinary completed rated match, as a queue match does: RatedMatch with the
// MatchCode recharged:<report id>, ELO, placement, rank, wins and losses, season rewards, the Discord
// rank role and the legacy mirror (WHR, all-time records, head to head); the rank role and the mirror
// follow right after, in the background. It counts in the season in which it was played, while that
// season is not finalized yet, and is completed at the time it is rated: a rebuild of the ladder (after a
// rollback) replays matches in that order, which must be the order they were rated in, also for a report
// that waited or arrived late. The score is the games each player won, as the WFC server sends it:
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
// The loop's beat, and how long it waits after a run that failed as a whole (a lost connection).
const LOOP_INTERVAL_MS = 1000;
const LOOP_FAILURE_BACKOFF_MS = [5_000, 15_000, 60_000];
// Reports rated per run. The API takes at most 120 reports a minute per key.
const REPORTS_PER_RUN = 50;
// A Discord account without a profile may still log in to Recharged a little later (POST /players
// creates the profile); until then its reports wait, then they are rejected.
const MISSING_PROFILE_GRACE_MINUTES = 24 * 60;
// A report whose rating fails for another reason than a lost connection is tried again later.
const REPORT_RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
// A report played in a season that is not activated yet is looked at again after this long.
const WAITING_RECHECK_MS = 15_000;

const REJECT_REASONS = Object.freeze({
    // A Discord id without a player profile on mariostrikers.gg, still after the grace period.
    PLAYER_NOT_FOUND: 'player_not_found',
    // Played outside a season that can still be rated: between two seasons, or in a finalized one.
    SEASON_CLOSED: 'season_closed'
});

const OPEN_SEASON_STATES = new Set(['active', 'ending']);

// Reports held back for a while: after a failure (`failures` counts them) or while their season waits.
const heldBackByReportId = new Map();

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
// is activated on the next tick, or once the season before it is finalized); 'closed': reject.
function getSeasonVerdict(season) {
    if (!season) return 'closed';
    const lifecycle = String(season.LifecycleStatus ?? '');
    if (OPEN_SEASON_STATES.has(lifecycle)) return 'open';
    if (lifecycle === 'scheduled' && !season.IsCompleted) return 'waiting';
    return 'closed';
}

// The lock of the loop and the rated queue's season transitions: work runs after every earlier work
// has settled, in call order.
let exclusiveTail = Promise.resolve();

function runRechargedExclusive(work) {
    const run = exclusiveTail.then(() => work());
    exclusiveTail = run.catch(() => {});
    return run;
}

async function reject(report, reason) {
    const closed = await reportDao.markRejected({ reportId: report.Id, reason });
    return { status: 'rejected', reason, closed };
}

async function rateReport(report, season, existingMatch, client) {
    const matchCode = buildRechargedMatchCode(report.Id);
    const result = toSeriesResult(report);
    const seasonId = existingMatch?.SeasonId ?? season.Id;
    const ratedMatch = await ratedMatchDao.createMatchWithDetails({
        matchCode,
        gameId: RECHARGED_GAME_ID,
        mode: RECHARGED_MODE,
        firstTo: result.firstTo,
        seasonId,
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
            seasonId,
            gameType: RECHARGED_GAME_ID,
            mode: RECHARGED_MODE,
            winnerTeamNumber: result.winnerTeamNumber,
            team1Score: result.team1Score,
            team2Score: result.team2Score,
            homeTeamNumber: 1,
            awayTeamNumber: 2,
            client,
            guildId: CONSTANTS.GUILD_ID
        });
    } catch (error) {
        // The season finalization cancelled the match between its creation and its rating.
        if (error instanceof RatedMatchStateError) {
            return reject(report, REJECT_REASONS.SEASON_CLOSED);
        }
        throw error;
    }
    if (!competitive) {
        throw new Error(`Season ${seasonId} was not found while rating ${matchCode}.`);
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

    // The pending query hands out a report without both profiles only after its grace period.
    if (!report.Player1Id || !report.Player2Id) {
        return reject(report, REJECT_REASONS.PLAYER_NOT_FOUND);
    }

    return rateReport(report, season, existingMatch, client);
}

function getBackoffMs(schedule, failureCount) {
    return schedule[Math.min(failureCount, schedule.length) - 1];
}

function recordFailure(report, error, now, onReportFailed) {
    const previous = heldBackByReportId.get(report.Id);
    const count = (previous?.failures ?? 0) + 1;
    heldBackByReportId.set(report.Id, { failures: count, retryAt: now + getBackoffMs(REPORT_RETRY_BACKOFF_MS, count) });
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

// A lost connection or a request that ran into its timeout (DB_REQUEST_TIMEOUT_MS) is the database's
// trouble, not the report's: it ends the run, so the lock the season transitions wait for is free again.
function isDatabaseTrouble(error) {
    return isConnectionFailure(error) || error?.code === 'ETIMEOUT';
}

// One run: the pending reports, oldest played first, each under the lock. Database trouble ends the
// run (the next one starts over); any other failure only holds back that report for a while, and a
// report whose season waits is looked at again after WAITING_RECHECK_MS (and logged once). The clock is
// read per report, as a report may wait for the lock (`now` pins it, for tests). `shouldStop` ends the
// run after the current report: the loop was stopped.
async function rateRechargedReports({ client = null, now = null, onReportFailed = null, shouldStop = () => false } = {}) {
    const clock = () => now ?? Date.now();
    const heldBack = [...heldBackByReportId.values()].filter(entry => entry.retryAt > clock()).length;
    const reports = await reportDao.getPendingRechargedReports({
        limit: REPORTS_PER_RUN + heldBack,
        missingProfileGraceMinutes: MISSING_PROFILE_GRACE_MINUTES
    });

    const summary = { rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 };
    let attempted = 0;
    for (const report of reports) {
        if (attempted >= REPORTS_PER_RUN || shouldStop()) break;
        const held = heldBackByReportId.get(report.Id);
        if (held && held.retryAt > clock()) {
            summary.deferred += 1;
            continue;
        }
        attempted += 1;
        try {
            const outcome = await runRechargedExclusive(() => processRechargedReport(report, { client }));
            summary[outcome.status] += 1;
            if (outcome.status === 'waiting') {
                heldBackByReportId.set(report.Id, { failures: held?.failures ?? 0, waiting: true, retryAt: clock() + WAITING_RECHECK_MS });
                if (!held?.waiting) console.log(describeOutcome(report, outcome));
                continue;
            }
            heldBackByReportId.delete(report.Id);
            console.log(describeOutcome(report, outcome));
        } catch (error) {
            if (isDatabaseTrouble(error)) throw error;
            summary.failed += 1;
            recordFailure(report, error, clock(), onReportFailed);
        }
    }
    return summary;
}

// `generation` changes with every start and stop: a beat of an earlier start never schedules another.
const loop = {
    started: false,
    generation: 0,
    timer: null,
    running: null,
    failures: 0,
    options: {}
};

function scheduleBeat(generation, delayMs) {
    if (!loop.started || generation !== loop.generation) return;
    loop.timer = setTimeout(() => {
        loop.timer = null;
        const run = beat(generation);
        loop.running = run;
        run.finally(() => {
            if (loop.running === run) loop.running = null;
        });
    }, delayMs);
    loop.timer.unref?.();
}

// One beat: a run (each report under the lock, behind season transitions in progress), then the next
// beat. After a failed run it waits longer and reports the first failure of a streak only.
async function beat(generation) {
    const { client = null, onReportFailed = null, onRunFailed = null } = loop.options;
    let delayMs = LOOP_INTERVAL_MS;
    try {
        await rateRechargedReports({ client, onReportFailed, shouldStop: () => generation !== loop.generation });
        loop.failures = 0;
    } catch (error) {
        loop.failures += 1;
        delayMs = getBackoffMs(LOOP_FAILURE_BACKOFF_MS, loop.failures);
        if (loop.failures === 1 && typeof onRunFailed === 'function') {
            try {
                onRunFailed(error);
            } catch (logError) {
                console.error(`[Recharged] Failure log failed: ${logError.message}`);
            }
        }
    }
    scheduleBeat(generation, delayMs);
}

function startRechargedReportLoop({ client = null, onReportFailed = null, onRunFailed = null } = {}) {
    if (loop.started || !isRechargedReportsEnabled()) {
        return false;
    }
    loop.started = true;
    loop.generation += 1;
    loop.failures = 0;
    loop.options = { client, onReportFailed, onRunFailed };
    scheduleBeat(loop.generation, 0);
    return true;
}

// Stops the loop; the answer settles once a run in progress has finished, which ends after its current
// report (shutdown waits for it, a few seconds at most, before it closes the database pool).
function stopRechargedReportLoop() {
    loop.started = false;
    loop.generation += 1;
    if (loop.timer) {
        clearTimeout(loop.timer);
        loop.timer = null;
    }
    return loop.running ?? Promise.resolve();
}

function __resetForTests() {
    stopRechargedReportLoop();
    heldBackByReportId.clear();
    loop.failures = 0;
    loop.options = {};
    exclusiveTail = Promise.resolve();
}

module.exports = {
    LOOP_INTERVAL_MS,
    MATCH_CODE_PREFIX,
    MISSING_PROFILE_GRACE_MINUTES,
    REJECT_REASONS,
    REPORTS_PER_RUN,
    buildRechargedMatchCode,
    getSeasonVerdict,
    isRechargedReportsEnabled,
    processRechargedReport,
    rateRechargedReports,
    runRechargedExclusive,
    startRechargedReportLoop,
    stopRechargedReportLoop,
    toSeriesResult,
    __resetForTests
};
