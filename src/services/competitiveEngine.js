// The website backend's competitive rating engine (website ADR 0020): futbot hands every match result, tournament
// report and rollback to it and keeps only the Discord side. The engine is reached on the Docker network
// (COMPETITIVE_ENGINE_URL, default http://msc-website-backend:8787) with the shared COMPETITIVE_INTERNAL_SECRET.
//
// How its answers are taken:
// - 2xx: the result.
// - 409 MATCH_CANCELLED / SEASON_CLOSED: the result can never be rated -> RatedMatchStateError (dropped and logged, as
//   a cancelled match always was).
// - Any other answer with an engine code (MATCH_NOT_FOUND, MATCH_NOT_READY, SEASON_MISMATCH, REPORT_REFUSED,
//   ROLLBACK_REFUSED, ENGINE_ERROR, BAD_REQUEST) -> CompetitiveEngineError: a deterministic refusal (the failure path).
// - 503 ENGINE_BUSY / DB_UNAVAILABLE, a network error, a timeout, and ANY answer without an engine code (the routes
//   switched off, a wrong secret, a backend being replaced) -> CompetitiveEngineUnavailableError, code EENGINE: a
//   transient write error, so the persisted pending-write queue sends it again. A misconfiguration never loses a result.

const { RatedMatchStateError } = require('../db/errors');

const DEFAULT_ENGINE_URL = 'http://msc-website-backend:8787';
const NEVER_RATED = new Set(['MATCH_CANCELLED', 'SEASON_CLOSED']);
const REFUSALS = new Set([
    'MATCH_NOT_FOUND',
    'MATCH_NOT_READY',
    'SEASON_MISMATCH',
    'REPORT_REFUSED',
    'ROLLBACK_REFUSED',
    'ENGINE_ERROR',
    'BAD_REQUEST'
]);
// Network errors that prove the request never reached the engine: nothing was written.
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

const TIMEOUTS_MS = Object.freeze({
    complete: 15_000,
    report: 30_000,
    rollback: 60_000
});

class CompetitiveEngineUnavailableError extends Error {
    constructor(message, { status = null, engineCode = null, outcomeUnknown = false } = {}) {
        super(message);
        this.name = 'CompetitiveEngineUnavailableError';
        // A transient write error (sqlClient's isTransientDbError knows the code): sent again later.
        this.code = 'EENGINE';
        this.status = status;
        this.engineCode = engineCode;
        // The request may have been carried out (a timeout after it was sent): the caller cannot know.
        this.outcomeUnknown = outcomeUnknown;
    }
}

class CompetitiveEngineError extends Error {
    constructor(message, { status = null, engineCode = null } = {}) {
        super(message);
        this.name = 'CompetitiveEngineError';
        this.status = status;
        this.engineCode = engineCode;
    }
}

function engineSettings() {
    return {
        baseUrl: (process.env.COMPETITIVE_ENGINE_URL || DEFAULT_ENGINE_URL).replace(/\/+$/, ''),
        secret: process.env.COMPETITIVE_INTERNAL_SECRET || ''
    };
}

function parseJson(text) {
    try {
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
}

async function callEngine(path, body, { timeoutMs, fetchImpl = globalThis.fetch } = {}) {
    const { baseUrl, secret } = engineSettings();
    if (!secret) {
        throw new CompetitiveEngineUnavailableError('COMPETITIVE_INTERNAL_SECRET is not set; the rating engine cannot be asked.');
    }
    let response;
    try {
        response = await fetchImpl(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        const cause = error?.cause ?? error;
        const notSent = NOT_SENT_CODES.has(cause?.code);
        throw new CompetitiveEngineUnavailableError(
            `The rating engine did not answer (${cause?.code ?? error?.name ?? 'error'}).`,
            { outcomeUnknown: !notSent }
        );
    }
    const text = await response.text().catch(() => '');
    const payload = parseJson(text);
    if (response.ok) return payload;
    const engineCode = typeof payload?.code === 'string' ? payload.code : null;
    const message = typeof payload?.error === 'string' && payload.error ? payload.error : `The rating engine answered ${response.status}.`;
    if (NEVER_RATED.has(engineCode)) {
        throw new RatedMatchStateError(message, { status: engineCode === 'MATCH_CANCELLED' ? 'cancelled' : 'season_closed' });
    }
    if (REFUSALS.has(engineCode)) {
        throw new CompetitiveEngineError(message, { status: response.status, engineCode });
    }
    throw new CompetitiveEngineUnavailableError(
        `The rating engine is not available right now (${response.status}${engineCode ? ` ${engineCode}` : ''}).`,
        { status: response.status, engineCode }
    );
}

function toChange(row) {
    return {
        ratedMatchId: row.rated_match_id,
        playerId: row.player_id,
        discordId: row.discord_id,
        teamNumber: row.team_number,
        outcome: row.outcome,
        eloBefore: row.elo_before,
        eloAfter: row.elo_after,
        eloDelta: row.elo_delta,
        rankBefore: row.rank_before,
        rankAfter: row.rank_after,
        placementBefore: row.placement_before,
        placementAfter: row.placement_after,
        placementComplete: row.placement_complete,
        placementGamesLeft: row.placement_games_left
    };
}

/** A finished queue match: { seasonId, seasonName, changes } in the shape futbot's DAO answered. */
async function completeMatch(ratedMatchId, result, options = {}) {
    const answer = await callEngine(`/internal/competitive/matches/${encodeURIComponent(ratedMatchId)}/complete`, {
        winner_team_number: result.winnerTeamNumber,
        team1_score: result.team1Score,
        team2_score: result.team2Score,
        home_team_number: result.homeTeamNumber,
        away_team_number: result.awayTeamNumber,
        season_id: result.seasonId ?? null
    }, { timeoutMs: TIMEOUTS_MS.complete, ...options });
    return {
        seasonId: answer.season_id,
        seasonName: answer.season_name,
        changes: (answer.changes ?? []).map(toChange)
    };
}

/** A tournament report, stored and rated by the engine in one transaction. */
async function reportMatch(report, options = {}) {
    const answer = await callEngine('/internal/competitive/reports', report, { timeoutMs: TIMEOUTS_MS.report, ...options });
    return {
        seasonId: answer.season_id,
        seasonName: answer.season_name,
        match: {
            id: answer.match.id,
            gameCode: answer.match.game_code,
            mode: answer.match.mode,
            matchNumber: answer.match.match_number,
            seasonMatchNumber: answer.match.season_match_number,
            legacyMatchId: answer.match.legacy_match_id,
            legacyMultiMatchId: answer.match.legacy_multi_match_id
        },
        changes: (answer.changes ?? []).map(toChange)
    };
}

/** A rollback with its partition rebuild; null when no match has that number. The summary in futbot's shape. */
async function rollbackMatch(request, options = {}) {
    let answer;
    try {
        answer = await callEngine('/internal/competitive/rollbacks', {
            game_id: request.gameId,
            mode: request.mode,
            match_number: request.matchNumber,
            reason: request.reason,
            rolled_back_by_discord_id: request.rolledBackByDiscordId
        }, { timeoutMs: TIMEOUTS_MS.rollback, ...options });
    } catch (error) {
        if (error instanceof CompetitiveEngineError && error.engineCode === 'MATCH_NOT_FOUND') return null;
        throw error;
    }
    return {
        status: answer.status,
        alreadyRolledBack: answer.already_rolled_back,
        rollbackId: answer.rollback_id,
        seasonId: answer.season_id,
        gameId: answer.game_id,
        gameCode: answer.game_code,
        mode: answer.mode,
        matchId: answer.match_id,
        matchCode: answer.match_code,
        matchNumber: answer.match_number,
        threadId: answer.thread_id,
        threadUrl: answer.thread_url,
        reason: answer.reason,
        rolledBackByDiscordId: answer.rolled_back_by_discord_id,
        threadNoticeMessageId: answer.thread_notice_message_id,
        threadFinalizeStatus: answer.thread_finalize_status,
        snapshotCount: answer.snapshot_count,
        replayedMatchCount: answer.replayed_match_count,
        recalculatedChangeCount: answer.recalculated_change_count,
        recalculatedRewardCount: answer.recalculated_reward_count,
        recalculatedAwardResultCount: answer.recalculated_award_result_count,
        changes: (answer.changes ?? []).map(toChange),
        currentRatings: (answer.current_ratings ?? []).map(row => ({
            playerId: row.player_id,
            discordId: row.discord_id,
            playerName: row.player_name,
            teamNumber: row.team_number,
            currentElo: row.current_elo,
            currentRankNumber: row.current_rank_number
        })),
        whrSync: answer.whr_sync && {
            syncStatus: answer.whr_sync.sync_status,
            legacyMatchId: answer.whr_sync.legacy_match_id,
            legacyMultiMatchId: answer.whr_sync.legacy_multi_match_id,
            lastError: answer.whr_sync.last_error
        },
        dbVerification: {
            verified: answer.db_verification?.verified ?? false,
            errors: answer.db_verification?.errors ?? [],
            matchStatus: answer.db_verification?.match_status ?? null,
            rollbackSnapshotCount: answer.db_verification?.rollback_snapshot_count ?? 0,
            currentChangeCount: answer.db_verification?.current_change_count ?? 0,
            whrSyncStatus: answer.db_verification?.whr_sync_status ?? null
        }
    };
}

module.exports = {
    CompetitiveEngineError,
    CompetitiveEngineUnavailableError,
    completeMatch,
    reportMatch,
    rollbackMatch,
    TIMEOUTS_MS,
    __private: { callEngine, engineSettings }
};
