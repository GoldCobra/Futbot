const CompetitiveRatingDao = require('../db/daos/competitiveRatingDao');
const CompetitiveWhrSyncDao = require('../db/daos/competitiveWhrSyncDao');
const CONSTANTS = require('../utils/constants');
const { getKFactor, ELO_DIVISOR } = require('../utils/competitiveConstants');

const dao = new CompetitiveRatingDao();
const whrSyncDao = new CompetitiveWhrSyncDao();
const RANK_THRESHOLD_CACHE_MS = 5 * 60_000;
const LEGACY_RANK_ROLE_IDS = new Set((CONSTANTS.LEGACY_RANK_ROLE_IDS ?? []).map(String));
// Discord's answers for a user who is not on the server: there is no role to give.
const UNKNOWN_MEMBER = 10007;
const UNKNOWN_USER = 10013;
// The website's rank role requests (processRankRoleSyncs): the pause before a failed one is tried again, by the
// player's failures in a row; a run's time budget; failures in a row that end a run (Discord is likely down).
const RANK_ROLE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const RANK_ROLE_RUN_BUDGET_MS = 30_000;
const RANK_ROLE_FAILURES_TO_STOP = 3;
const rankRoleRetries = new Map();
let rankThresholdCache = {
    expiresAt: 0,
    rows: null
};

// placementK: K of a placement match by the partition's placement rules (getPlacementRules); 100 everywhere but MSC 1v1.
function calculateCompetitiveEloDelta(myElo, opponentElo, score, isPlacement, placementK = getKFactor(myElo, true)) {
    const expected = 1 / (1 + Math.pow(10, (opponentElo - myElo) / ELO_DIVISOR));
    return (isPlacement ? placementK : getKFactor(myElo, false)) * (score - expected);
}

async function getCachedRankThresholds({ force = false } = {}) {
    const now = Date.now();
    if (!force && rankThresholdCache.rows && rankThresholdCache.expiresAt > now) {
        return rankThresholdCache.rows;
    }

    const rows = await dao.getAllRankThresholds();
    rankThresholdCache = {
        rows,
        expiresAt: now + RANK_THRESHOLD_CACHE_MS
    };
    return rows;
}

async function getDefaultCompetitiveRating() {
    const thresholds = await getCachedRankThresholds();
    const defaultThreshold = thresholds.find(row => Number(row.RankNumber) === 0);
    const defaultRating = Number(defaultThreshold?.MinElo);
    if (!Number.isFinite(defaultRating)) {
        throw new Error('CompetitiveRankThreshold rank 0 is missing; cannot determine default competitive rating');
    }
    return defaultRating;
}

function toCompetitiveRankRoleIds(thresholds) {
    return thresholds
        .map(row => row.DiscordRoleId)
        .filter(roleId => roleId && !LEGACY_RANK_ROLE_IDS.has(String(roleId)));
}

// Gives the member the competitive rank role of highestRank and takes the other ones. Answers whether that is settled:
// true when done, when nothing had to change or when the user is not on the server; false when Discord or the database
// failed, so trying again is worth it. It never throws: rating writes must not depend on Discord role APIs.
async function assignCompRankRoles(client, guildId, discordId, highestRank) {
    if (!client || !guildId || !discordId) return true;

    try {
        const thresholds = await getCachedRankThresholds();
        const compRoleIds = toCompetitiveRankRoleIds(thresholds);
        const targetRoleId = thresholds.find(row => Number(row.RankNumber) === Number(highestRank))?.DiscordRoleId ?? null;
        const roleId = targetRoleId && !LEGACY_RANK_ROLE_IDS.has(String(targetRoleId))
            ? targetRoleId
            : null;
        if (!compRoleIds.length) return true;

        const guild = await client.guilds.fetch(guildId);
        const member = await guild.members.fetch(discordId).catch(error => {
            if (error?.code === UNKNOWN_MEMBER || error?.code === UNKNOWN_USER) return null;
            throw error;
        });
        if (!member) return true;

        // Only what differs: the other competitive rank roles go, the target comes if it is missing, and a member who
        // holds exactly the target role costs no Discord call at all. One failed change does not stop the others.
        let settled = true;
        const failed = () => {
            settled = false;
        };
        const held = member.roles.cache.filter(role => compRoleIds.includes(role.id));
        const toRemove = [...held.values()].filter(role => role.id !== roleId);
        await Promise.all(toRemove.map(role => member.roles.remove(role).catch(failed)));

        if (roleId && !held.has(roleId)) {
            await member.roles.add(roleId).catch(failed);
        }
        return settled;
    } catch {
        return false;
    }
}

// Season start wipes the ladder: every competitive rank role (Unranked included) is stripped from
// the whole guild, so the new season begins with nobody carrying a rank. The per-match flow then
// re-adds Unranked on a player's first completed 1v1 and the real rank role once placement is done.
async function clearAllCompetitiveRankRoles(client, guildId) {
    const summary = { members: 0, rolesRemoved: 0, failed: 0 };
    if (!client || !guildId) return summary;

    const compRoleIds = toCompetitiveRankRoleIds(await getCachedRankThresholds());
    if (!compRoleIds.length) return summary;
    const compRoleIdSet = new Set(compRoleIds.map(String));

    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return summary;
    // No Discord endpoint lists members by role, so the full member list has to be cached first.
    const members = await guild.members.fetch().catch(() => null);
    if (!members) return summary;

    for (const member of members.values()) {
        const held = [...member.roles.cache.filter(role => compRoleIdSet.has(String(role.id))).values()];
        if (!held.length) continue;

        summary.members += 1;
        try {
            // One PATCH per member instead of one per role.
            await member.roles.remove(held, 'Competitive season start: rank role reset');
            summary.rolesRemoved += held.length;
        } catch {
            summary.failed += 1;
        }
    }

    return summary;
}

async function updateOneVOneRankRoles(changes, seasonId, client, guildId) {
    if (!client || !guildId) return;
    const uniquePlayers = new Map();
    for (const change of changes) {
        uniquePlayers.set(change.playerId, change.discordId);
    }

    await Promise.all([...uniquePlayers.entries()].map(async ([playerId, discordId]) => {
        const highestRank = await dao.getBestCompletedOneVOneRank(playerId, seasonId);
        await assignCompRankRoles(client, guildId, discordId, highestRank);
    }));
}

// The rank roles of the players the website rated (Recharged reports, CompetitiveRankRoleSync): the tick works off the
// website's requests, one per player, with the player's best completed 1v1 rank of the season, as after a match futbot
// rates itself. A request is deleted, by the Version it was read with, once its role is settled; one of a season no
// longer open is dropped (the season start wiped the roles). A failed role change keeps its request, which is tried
// again after a pause per player (1, 5, 15 minutes, then hourly). Three failures in a row end the run, and a run starts
// no request after 30 s, so it never holds up the season transitions for long.
async function processRankRoleSyncs(client, guildId, { limit = 50, now = Date.now } = {}) {
    const summary = { handled: 0, dropped: 0, failed: 0 };
    if (!client || !guildId) return summary;
    const requests = await dao.getPendingRankRoleSyncs(limit);
    if (requests.length < limit) forgetSettledRankRoleRetries(requests);
    const startedAt = now();
    let failuresInARow = 0;
    for (const request of requests) {
        if (now() - startedAt >= RANK_ROLE_RUN_BUDGET_MS) break;
        const retry = rankRoleRetries.get(request.PlayerId);
        if (retry && retry.notBefore > now()) continue;
        if (request.SeasonOpen && request.DiscordId) {
            const highestRank = await dao.getBestCompletedOneVOneRank(request.PlayerId, request.SeasonId);
            if (!(await assignCompRankRoles(client, guildId, request.DiscordId, highestRank))) {
                const tries = (retry?.tries ?? 0) + 1;
                const pause = RANK_ROLE_RETRY_MS[Math.min(tries, RANK_ROLE_RETRY_MS.length) - 1];
                rankRoleRetries.set(request.PlayerId, { tries, notBefore: now() + pause });
                summary.failed += 1;
                failuresInARow += 1;
                if (failuresInARow >= RANK_ROLE_FAILURES_TO_STOP) break;
                continue;
            }
            summary.handled += 1;
        } else {
            summary.dropped += 1;
        }
        failuresInARow = 0;
        rankRoleRetries.delete(request.PlayerId);
        await dao.deleteRankRoleSync({ playerId: request.PlayerId, version: request.Version });
    }
    if (summary.failed) {
        console.warn(`[CompetitiveRating] Rank roles: ${summary.failed} not given (Discord or database failed), kept for a retry`);
    }
    return summary;
}

// Forgets the retry pauses of players without a request any more; only with every request read (fewer than the limit).
function forgetSettledRankRoleRetries(requests) {
    const waiting = new Set(requests.map(request => request.PlayerId));
    for (const playerId of rankRoleRetries.keys()) {
        if (!waiting.has(playerId)) rankRoleRetries.delete(playerId);
    }
}

function scheduleOneVOneRankRoleUpdate(changes, seasonId, client, guildId) {
    setTimeout(() => {
        updateOneVOneRankRoles(changes, seasonId, client, guildId)
            .catch(error => console.warn(`[CompetitiveRating] Rank role update failed: ${error.message}`));
    }, 0).unref?.();
}

function scheduleCompetitiveWhrSync(ratedMatchId) {
    if (!ratedMatchId) return;
    setTimeout(() => {
        whrSyncDao.syncCompletedMatch({ ratedMatchId })
            .catch(error => console.warn(`[CompetitiveRating] WHR/TST sync failed: ${error.message}`));
    }, 0).unref?.();
}

async function recoverPendingCompetitiveWhrSync() {
    const results = await whrSyncDao.syncPendingCompletedMatches();
    const failed = results.filter(result => result.syncStatus === 'failed');
    if (failed.length) {
        console.warn(`[CompetitiveRating] WHR/TST sync recovery failed for ${failed.length} match(es)`);
    }
    return results;
}

async function recordCompetitiveResult({
    ratedMatchId,
    matchCode,
    seasonId,
    gameType,
    mode,
    winnerTeamNumber,
    team1Score,
    team2Score,
    homeTeamNumber,
    awayTeamNumber,
    client,
    guildId,
    skipWhrSync = false,
    completedAtUtc = null
}) {
    const season = seasonId
        ? await dao.getSeasonById(seasonId)
        : await dao.getActiveSeason();
    if (!season) return null;

    const changes = await dao.recordMatchCompletion({
        ratedMatchId,
        matchCode,
        seasonId: season.Id,
        gameType,
        mode,
        winnerTeamNumber,
        team1Score,
        team2Score,
        homeTeamNumber,
        awayTeamNumber,
        completedAtUtc
    }, calculateCompetitiveEloDelta);

    if (mode === '1v1') {
        scheduleOneVOneRankRoleUpdate(changes, season.Id, client, guildId);
    }
    if (!skipWhrSync) {
        scheduleCompetitiveWhrSync(ratedMatchId);
    }

    return {
        seasonName: season.DisplayName,
        seasonId: season.Id,
        changes
    };
}

async function rebuildRatingPartition({ seasonId, gameId, mode }) {
    return dao.rebuildRatingPartition({ seasonId, gameId, mode }, calculateCompetitiveEloDelta);
}

function buildRollbackVerification(rollback, state) {
    const errors = [];

    if (!state) {
        errors.push('match readback returned no row');
    } else {
        if (Number(state.matchId) !== Number(rollback.matchId)) {
            errors.push(`readback match id ${state.matchId} did not match rollback match id ${rollback.matchId}`);
        }
        if (state.matchStatus !== 'rolled_back') {
            errors.push(`RatedMatch status is '${state.matchStatus}', expected 'rolled_back'`);
        }
        if (!state.rollbackId) {
            errors.push('rollback audit row is missing');
        } else if (Number(state.rollbackId) !== Number(rollback.rollbackId)) {
            errors.push(`rollback audit row is #${state.rollbackId}, expected #${rollback.rollbackId}`);
        }
        if (!state.rollbackRatedMatchId) {
            errors.push('rollback audit row is not linked to a RatedMatch');
        } else if (Number(state.rollbackRatedMatchId) !== Number(rollback.matchId)) {
            errors.push(`rollback audit row points to RatedMatch ${state.rollbackRatedMatchId}, expected ${rollback.matchId}`);
        }
        if (!rollback.alreadyRolledBack && Number(state.rollbackSnapshotCount) < Number(rollback.snapshotCount ?? 0)) {
            errors.push(`rollback snapshot count is ${state.rollbackSnapshotCount}, expected at least ${rollback.snapshotCount}`);
        }
        if (rollback.whrSync?.syncStatus === 'rolled_back' && state.whrSyncStatus !== 'rolled_back') {
            errors.push(`WHR/TST sync status is '${state.whrSyncStatus ?? 'missing'}', expected 'rolled_back'`);
        }
    }

    return {
        verified: errors.length === 0,
        errors,
        matchId: state?.matchId ?? null,
        matchStatus: state?.matchStatus ?? null,
        rollbackId: state?.rollbackId ?? null,
        rollbackSnapshotCount: state?.rollbackSnapshotCount ?? 0,
        currentChangeCount: state?.currentChangeCount ?? 0,
        whrSyncId: state?.whrSyncId ?? null,
        whrSyncStatus: state?.whrSyncStatus ?? null
    };
}

async function verifyRollbackCommitted(rollback) {
    const state = await dao.getRollbackCommitState({
        gameId: rollback.gameId,
        mode: rollback.mode,
        matchNumber: rollback.matchNumber
    });
    const verification = buildRollbackVerification(rollback, state);
    if (!verification.verified) {
        throw new Error(`Rollback DB verification failed for ${rollback.gameCode} ${rollback.mode} #${rollback.matchNumber}: ${verification.errors.join('; ')}`);
    }
    return verification;
}

async function rollbackCompetitiveMatch({
    gameId,
    mode,
    matchNumber,
    reason,
    rolledBackByDiscordId,
    client,
    guildId
}) {
    const rollback = await dao.rollbackMatchByNumber({
        gameId,
        mode,
        matchNumber,
        reason,
        rolledBackByDiscordId
    }, calculateCompetitiveEloDelta);
    if (!rollback) return null;

    try {
        rollback.whrSync = await whrSyncDao.markRolledBack({ ratedMatchId: rollback.matchId });
    } catch (error) {
        rollback.whrSync = {
            syncStatus: 'failed',
            lastError: error.message
        };
        console.warn(`[CompetitiveRating] Rollback WHR/TST sync failed: ${error.message}`);
    }

    rollback.dbVerification = await verifyRollbackCommitted(rollback);

    if (rollback.mode === '1v1') {
        setTimeout(() => {
            Promise.all((rollback.currentRatings ?? []).map(async rating => {
                const highestRank = await dao.getBestCompletedOneVOneRank(rating.playerId, rollback.seasonId);
                await assignCompRankRoles(client, guildId, rating.discordId, highestRank);
            })).catch(error => console.warn(`[CompetitiveRating] Rollback rank role update failed: ${error.message}`));
        }, 0).unref?.();
    }

    return rollback;
}

async function getPlayerRating(discordId, gameType, mode = '1v1') {
    const season = await dao.getActiveSeason();
    if (!season) return null;
    return dao.getPlayerRating(discordId, gameType, season.Id, mode);
}

async function getPlayerRatingForSeason(discordId, gameType, seasonId, mode = '1v1') {
    if (!seasonId) return null;
    return dao.getPlayerRating(discordId, gameType, seasonId, mode);
}

async function getAllRankThresholds() {
    return getCachedRankThresholds();
}

async function getActiveSeason() {
    return dao.getActiveSeason();
}

async function getSeasonQueueAvailability() {
    return dao.getSeasonQueueAvailability();
}

async function beginDueSeasonEnding() {
    return dao.beginDueSeasonEnding();
}

async function finalizeDueEndingSeason() {
    return dao.finalizeDueEndingSeason();
}

async function activateDueSeason() {
    return dao.activateDueSeason();
}

module.exports = {
    recordCompetitiveResult,
    rollbackCompetitiveMatch,
    assignCompRankRoles,
    clearAllCompetitiveRankRoles,
    getPlayerRating,
    getPlayerRatingForSeason,
    getActiveSeason,
    getSeasonQueueAvailability,
    beginDueSeasonEnding,
    finalizeDueEndingSeason,
    activateDueSeason,
    getAllRankThresholds,
    getDefaultCompetitiveRating,
    calculateCompetitiveEloDelta,
    rebuildRatingPartition,
    scheduleCompetitiveWhrSync,
    recoverPendingCompetitiveWhrSync,
    processRankRoleSyncs,
    __private: {
        buildRollbackVerification,
        resetRankRoleRetries: () => rankRoleRetries.clear()
    }
};
