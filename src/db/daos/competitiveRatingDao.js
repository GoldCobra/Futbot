const { executeQuery, sql } = require('../sqlClient');
const { competitiveTable } = require('../../utils/competitiveConstants');

const T = {
    season: competitiveTable('CompetitiveSeason'),
    threshold: competitiveTable('CompetitiveRankThreshold'),
    rating: competitiveTable('CompetitivePlayerRating'),
    rollback: competitiveTable('CompetitiveMatchRollback'),
    rankRoleSync: competitiveTable('CompetitiveRankRoleSync'),
    discordEvent: competitiveTable('CompetitiveDiscordEvent')
};

// The competitive reads futbot's threads, matchmaking and rank roles need, and the work the website's engine leaves
// for futbot (its ADR 0020): rank role requests (CompetitiveRankRoleSync) and Discord events (CompetitiveDiscordEvent).
// The ratings, the season steps and their rewards and awards are the engine's.
class CompetitiveRatingDao {
    async getActiveSeason() {
        const result = await executeQuery(
            `SELECT TOP 1 Id, SeasonNumber, DisplayName,
                    StartDateUtc AS StartDate, EndDateUtc AS EndDate,
                    StartDateUtc, EndDateUtc, SoftResetFactor,
                    LifecycleStatus, EndingStartedAtUtc, FinalizeAfterUtc,
                    FinalizedAtUtc, ActivatedAtUtc
             FROM ${T.season}
             WHERE IsActive = 1
               AND LifecycleStatus = 'active'
             ORDER BY Id DESC`
        );
        return result.recordset[0] ?? null;
    }

    async getSeasonQueueAvailability() {
        const current = await executeQuery(
            `SELECT TOP 1 Id, SeasonNumber, DisplayName, StartDateUtc, EndDateUtc,
                    IsActive, IsCompleted, LifecycleStatus, FinalizeAfterUtc
             FROM ${T.season}
             WHERE LifecycleStatus IN ('active','ending')
             ORDER BY CASE WHEN LifecycleStatus = 'active' THEN 0 ELSE 1 END, Id DESC`
        );
        const season = current.recordset[0];
        if (season?.LifecycleStatus === 'active' && season.IsActive) {
            const now = Date.now();
            const startsAt = new Date(season.StartDateUtc).getTime();
            const endsAt = new Date(season.EndDateUtc).getTime();
            if (startsAt <= now && endsAt > now) {
                return {
                    canQueue: true,
                    status: 'active',
                    season,
                    message: null
                };
            }
            if (startsAt > now) {
                return {
                    canQueue: false,
                    status: 'scheduled',
                    season,
                    message: 'Season has not started yet. Rated matches open soon.'
                };
            }
        }
        if (season?.LifecycleStatus === 'ending' || season) {
            return {
                canQueue: false,
                status: 'ending',
                season,
                message: 'Season ended. New Season will start soon.'
            };
        }

        const upcoming = await executeQuery(
            `SELECT TOP 1 Id, SeasonNumber, DisplayName, StartDateUtc, EndDateUtc,
                    IsActive, IsCompleted, LifecycleStatus
             FROM ${T.season}
             WHERE LifecycleStatus = 'scheduled'
               AND IsCompleted = 0
             ORDER BY StartDateUtc ASC, Id ASC`
        );
        return {
            canQueue: false,
            status: upcoming.recordset[0] ? 'scheduled' : 'unavailable',
            season: upcoming.recordset[0] ?? null,
            message: 'Season ended. New Season will start soon.'
        };
    }

    async getPlayerIdByDiscordId(discordId) {
        const result = await executeQuery(
            'SELECT Id FROM dbo.Player WHERE DiscordID = @discordId',
            { discordId }
        );
        return result.recordset[0]?.Id ?? null;
    }

    async getPlayerRating(discordId, gameType, seasonId, mode = '1v1') {
        const result = await executeQuery(
            `SELECT cpr.*,
                    cpr.GameId AS GameType,
                    cpr.ModeCode AS Mode,
                    cpr.RankNumber AS Rank,
                    cpr.PeakRankNumber AS PeakRank,
                    crt.Name AS RankName,
                    crt.Tier AS RankTier,
                    crt.DiscordRoleId
             FROM ${T.rating} cpr
             INNER JOIN dbo.Player p ON cpr.PlayerId = p.Id
             LEFT JOIN ${T.threshold} crt
                ON cpr.RankNumber = crt.RankNumber AND crt.IsActive = 1
             WHERE p.DiscordID = @discordId
               AND cpr.GameId = @gameType
               AND cpr.SeasonId = @seasonId
               AND cpr.ModeCode = @mode`,
            { discordId, gameType, seasonId, mode }
        );
        return result.recordset[0] ?? null;
    }

    async getAllRankThresholds() {
        const result = await executeQuery(
            `SELECT * FROM ${T.threshold} WHERE IsActive = 1 ORDER BY RankNumber`
        );
        return result.recordset;
    }

    async getPendingRankRoleSyncs(limit = 50) {
        const result = await executeQuery(
            `SELECT TOP (@limit) sync.PlayerId, sync.SeasonId, sync.Version, player.DiscordID AS DiscordId,
                    CASE WHEN season.LifecycleStatus IN ('active', 'ending') THEN 1 ELSE 0 END AS SeasonOpen
             FROM ${T.rankRoleSync} sync
             LEFT JOIN dbo.Player player ON player.ID = sync.PlayerId
             LEFT JOIN ${T.season} season ON season.Id = sync.SeasonId
             ORDER BY sync.RequestedAtUtc ASC, sync.PlayerId ASC`,
            { limit }
        );
        return result.recordset;
    }

    // Deletes a request only as it was read: a newer request of the player (a new Version) stays for the next run.
    async deleteRankRoleSync({ playerId, version }) {
        const result = await executeQuery(
            `DELETE FROM ${T.rankRoleSync} WHERE PlayerId = @playerId AND Version = @version`,
            { playerId, version: [sql.Binary(8), version] }
        );
        return (result.rowsAffected?.[0] ?? 0) === 1;
    }

    async getBestCompletedOneVOneRank(playerId, seasonId) {
        const result = await executeQuery(
            `SELECT COALESCE(MAX(CASE
                        WHEN PlacementComplete = 1 THEN RankNumber
                        ELSE 0
                    END), 0) AS HighestRank
             FROM ${T.rating}
             WHERE PlayerId = @playerId
               AND SeasonId = @seasonId
               AND ModeCode = '1v1'`,
            { playerId, seasonId }
        );
        return result.recordset[0]?.HighestRank ?? 0;
    }

    async updateRollbackThreadStatus({ rollbackId, threadNoticeMessageId = null, threadFinalizeStatus }) {
        await executeQuery(
            `UPDATE ${T.rollback}
             SET ThreadNoticeMessageId = COALESCE(@threadNoticeMessageId, ThreadNoticeMessageId),
                 ThreadFinalizeStatus = @threadFinalizeStatus
             WHERE Id = @rollbackId`,
            { rollbackId, threadNoticeMessageId, threadFinalizeStatus }
        );
    }

    // The engine's Discord events, oldest first.
    async getPendingDiscordEvents(limit = 50) {
        const result = await executeQuery(
            `SELECT TOP (@limit) Id, Kind, SeasonId, RatedMatchId, Detail
             FROM ${T.discordEvent}
             ORDER BY Id ASC`,
            { limit }
        );
        return result.recordset;
    }

    // An event is taken by deleting it, so it is handled at most once; false when another run took it first.
    async takeDiscordEvent(id) {
        const result = await executeQuery(
            `DELETE FROM ${T.discordEvent} WHERE Id = @id`,
            { id }
        );
        return (result.rowsAffected?.[0] ?? 0) === 1;
    }
}

module.exports = CompetitiveRatingDao;
