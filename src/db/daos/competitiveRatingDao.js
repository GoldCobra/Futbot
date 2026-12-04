const { executeQuery, getPool, sql } = require('../sqlClient');
const { runRequest } = require('../requests');
const {
    competitiveTable,
    PLACEMENT_GAMES_REQUIRED,
    MSC_GAME_ID,
    RECHARGED_FIRST_SEASON_ID
} = require('../../utils/competitiveConstants');
const {
    advanceRewardProgress,
    createInitialRewardProgress,
    getRewardTierForRank,
    normalizeRewardProgress,
    shouldCountRewardWin,
    shouldEnsureRewardProgress
} = require('../../utils/competitiveSeasonRewards');
const {
    getSeasonAwardDefinition,
    formatAwardMetric
} = require('../../utils/competitiveSeasonAwards');

const T = {
    game: competitiveTable('CompetitiveGame'),
    mode: competitiveTable('CompetitiveMode'),
    season: competitiveTable('CompetitiveSeason'),
    threshold: competitiveTable('CompetitiveRankThreshold'),
    rating: competitiveTable('CompetitivePlayerRating'),
    change: competitiveTable('CompetitiveRatingChange'),
    snapshot: competitiveTable('CompetitiveSeasonSnapshot'),
    ratedMatch: competitiveTable('RatedMatch'),
    ratedParticipant: competitiveTable('RatedMatchParticipant'),
    ratedGame: competitiveTable('RatedMatchGame'),
    rollback: competitiveTable('CompetitiveMatchRollback'),
    rollbackSnapshot: competitiveTable('CompetitiveMatchRollbackChangeSnapshot'),
    whrSync: competitiveTable('CompetitiveWhrSync'),
    seasonMatchSequence: competitiveTable('CompetitiveSeasonMatchSequence'),
    rewardProgress: competitiveTable('CompetitiveSeasonRewardProgress'),
    rewardEarned: competitiveTable('CompetitiveSeasonRewardEarned'),
    awardResult: competitiveTable('CompetitiveSeasonAwardResult'),
    awardResultPlayer: competitiveTable('CompetitiveSeasonAwardResultPlayer'),
    leaderboard: competitiveTable('CompetitiveLeaderboard'),
    externalReport: competitiveTable('ExternalMatchReport'),
    rankRoleSync: competitiveTable('CompetitiveRankRoleSync')
};

const SEASON_END_GRACE_MINUTES = 60;

// A season award says a player stands on the ladder, so it requires a finished placement -
// the same bar TOP_10 has always applied. Without it three games are enough to take an award,
// and for BIGGEST_UPSET the metric is not even meaningful yet: it is measured from EloBefore,
// which is still swinging under the placement K-factor. Applied to the final rating row of the
// season, exactly like TOP_10. A partition where nobody finished placement simply awards nothing.
function placedPlayerFilter(playerColumn) {
    return `EXISTS (
                    SELECT 1
                    FROM ${T.rating} placed
                    WHERE placed.SeasonId = @seasonId
                      AND placed.GameId = @gameId
                      AND placed.ModeCode = @mode
                      AND placed.PlayerId = ${playerColumn}
                      AND placed.PlacementComplete = 1
                  )`;
}

function toNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function normalizeRewardChange(change) {
    return {
        ratedMatchId: change.RatedMatchId ?? change.ratedMatchId,
        seasonId: change.SeasonId ?? change.seasonId,
        playerId: change.PlayerId ?? change.playerId,
        gameId: change.GameId ?? change.gameId ?? change.gameType,
        modeCode: change.ModeCode ?? change.modeCode ?? change.mode,
        outcome: change.Outcome ?? change.outcome,
        rankAfter: toNumber(change.RankAfter ?? change.rankAfter),
        eloAfter: toNumber(change.EloAfter ?? change.eloAfter),
        placementBefore: toNumber(change.PlacementBefore ?? change.placementBefore),
        placementAfter: toNumber(change.PlacementAfter ?? change.placementAfter)
    };
}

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

    async _acquireSeasonTransitionLock(transaction) {
        const result = await runRequest(
            transaction,
            `DECLARE @LockResult INT;
             EXEC @LockResult = sys.sp_getapplock
                @Resource = 'competitive-season-transition',
                @LockMode = 'Exclusive',
                @LockOwner = 'Transaction',
                @LockTimeout = 0;
             SELECT @LockResult AS LockResult;`
        );
        const lockResult = Number(result.recordset[0]?.LockResult ?? -999);
        if (lockResult < 0) {
            return false;
        }
        return true;
    }

    async beginDueSeasonEnding() {
        const pool = await getPool();
        const transaction = new sql.Transaction(pool);
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

        try {
            if (!await this._acquireSeasonTransitionLock(transaction)) {
                await transaction.commit();
                return null;
            }

            const result = await runRequest(
                transaction,
                `UPDATE ${T.season}
                 SET LifecycleStatus = 'ending',
                     IsActive = 0,
                     EndingStartedAtUtc = COALESCE(EndingStartedAtUtc, SYSUTCDATETIME()),
                     FinalizeAfterUtc = COALESCE(FinalizeAfterUtc, DATEADD(minute, @graceMinutes, EndDateUtc)),
                     TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
                     TransitionAttemptCount = TransitionAttemptCount + 1,
                     TransitionLastError = NULL
                 OUTPUT INSERTED.*
                 WHERE Id = (
                    SELECT TOP 1 Id
                    FROM ${T.season} WITH (UPDLOCK, HOLDLOCK)
                    WHERE LifecycleStatus = 'active'
                      AND IsActive = 1
                      AND EndDateUtc <= SYSUTCDATETIME()
                    ORDER BY EndDateUtc ASC, Id ASC
                 )`,
                { graceMinutes: SEASON_END_GRACE_MINUTES }
            );

            await transaction.commit();
            return result.recordset[0] ?? null;
        } catch (err) {
            await transaction.rollback().catch(() => {});
            throw err;
        }
    }

    async finalizeDueEndingSeason() {
        const pool = await getPool();
        const transaction = new sql.Transaction(pool);
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

        try {
            if (!await this._acquireSeasonTransitionLock(transaction)) {
                await transaction.commit();
                return null;
            }

            const seasonResult = await runRequest(
                transaction,
                `SELECT TOP 1 *
                 FROM ${T.season} WITH (UPDLOCK, HOLDLOCK)
                 WHERE LifecycleStatus = 'ending'
                   AND FinalizeAfterUtc <= SYSUTCDATETIME()
                 ORDER BY FinalizeAfterUtc ASC, Id ASC`
            );
            const season = seasonResult.recordset[0];
            if (!season) {
                await transaction.commit();
                return null;
            }

            const cancelledResult = await runRequest(
                transaction,
                `DECLARE @CancelledMatches TABLE (
                    Id INT,
                    MatchCode NVARCHAR(100),
                    GameId TINYINT,
                    ModeCode VARCHAR(10),
                    MatchNumber INT,
                    SeasonMatchNumber INT,
                    ThreadId NVARCHAR(30),
                    ThreadUrl NVARCHAR(300)
                 );

                 UPDATE rm
                 SET Status = 'cancelled',
                     CancelReason = 'season_end_cancelled',
                     CancelledAtUtc = SYSUTCDATETIME()
                 OUTPUT INSERTED.Id,
                        INSERTED.MatchCode,
                        INSERTED.GameId,
                        INSERTED.ModeCode,
                        INSERTED.MatchNumber,
                        INSERTED.SeasonMatchNumber,
                        INSERTED.ThreadId,
                        INSERTED.ThreadUrl
                 INTO @CancelledMatches
                 FROM ${T.ratedMatch} rm
                 WHERE rm.SeasonId = @seasonId
                   AND rm.Status IN ('creating','active');

                 SELECT cancelled.*,
                        game.Code AS GameType
                 FROM @CancelledMatches cancelled
                 INNER JOIN ${T.game} game ON game.Id = cancelled.GameId
                 ORDER BY cancelled.Id ASC;`,
                { seasonId: season.Id }
            );

            await runRequest(
                transaction,
                `INSERT INTO ${T.snapshot} (
                    SeasonId, PlayerId, GameId, ModeCode, FinalElo, FinalRankNumber,
                    PeakElo, PeakRankNumber, TotalWins, TotalLosses
                 )
                 SELECT SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber,
                        PeakElo, PeakRankNumber, MatchWins, MatchLosses
                 FROM ${T.rating} rating
                 WHERE SeasonId = @seasonId
                   AND NOT EXISTS (
                       SELECT 1
                       FROM ${T.snapshot} existing
                       WHERE existing.SeasonId = rating.SeasonId
                         AND existing.PlayerId = rating.PlayerId
                         AND existing.GameId = rating.GameId
                         AND existing.ModeCode = rating.ModeCode
                   )`,
                { seasonId: season.Id }
            );

            const partitionsResult = await runRequest(
                transaction,
                `SELECT game.Id AS GameId, mode.Code AS ModeCode
                 FROM ${T.game} game
                 CROSS JOIN ${T.mode} mode
                 WHERE game.IsActive = 1
                   AND mode.IsActive = 1
                 ORDER BY game.SortOrder ASC, mode.SortOrder ASC`
            );

            const rewardResults = [];
            const awardResults = [];
            for (const partition of partitionsResult.recordset) {
                rewardResults.push({
                    gameId: partition.GameId,
                    mode: partition.ModeCode,
                    ...await this._rebuildRewardPartition(transaction, {
                        seasonId: season.Id,
                        gameId: partition.GameId,
                        mode: partition.ModeCode,
                        writeFinalEarned: true
                    })
                });
                awardResults.push({
                    gameId: partition.GameId,
                    mode: partition.ModeCode,
                    ...await this._rebuildAwardPartition(transaction, {
                        seasonId: season.Id,
                        gameId: partition.GameId,
                        mode: partition.ModeCode
                    })
                });
            }

            const completedResult = await runRequest(
                transaction,
                `UPDATE ${T.season}
                 SET LifecycleStatus = 'completed',
                     IsActive = 0,
                     IsCompleted = 1,
                     FinalizedAtUtc = COALESCE(FinalizedAtUtc, SYSUTCDATETIME()),
                     TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
                     TransitionAttemptCount = TransitionAttemptCount + 1,
                     TransitionLastError = NULL
                 OUTPUT INSERTED.*
                 WHERE Id = @seasonId`,
                { seasonId: season.Id }
            );

            await transaction.commit();
            return {
                season: completedResult.recordset[0] ?? season,
                cancelledMatches: cancelledResult.recordset,
                rewardResults,
                awardResults
            };
        } catch (err) {
            await transaction.rollback().catch(() => {});
            throw err;
        }
    }

    async activateDueSeason() {
        const pool = await getPool();
        const transaction = new sql.Transaction(pool);
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

        try {
            if (!await this._acquireSeasonTransitionLock(transaction)) {
                await transaction.commit();
                return null;
            }

            const activeOrEnding = await runRequest(
                transaction,
                `SELECT TOP 1 Id
                 FROM ${T.season} WITH (UPDLOCK, HOLDLOCK)
                 WHERE LifecycleStatus IN ('active','ending')
                    OR IsActive = 1`
            );
            if (activeOrEnding.recordset[0]) {
                await transaction.commit();
                return null;
            }

            const nextResult = await runRequest(
                transaction,
                `SELECT TOP 1 *
                 FROM ${T.season} WITH (UPDLOCK, HOLDLOCK)
                 WHERE LifecycleStatus = 'scheduled'
                   AND IsCompleted = 0
                   AND StartDateUtc <= SYSUTCDATETIME()
                 ORDER BY StartDateUtc ASC, Id ASC`
            );
            const nextSeason = nextResult.recordset[0];
            if (!nextSeason) {
                await transaction.commit();
                return null;
            }

            const previousResult = await runRequest(
                transaction,
                `SELECT TOP 1 Id
                 FROM ${T.season}
                 WHERE LifecycleStatus = 'completed'
                   AND IsCompleted = 1
                 ORDER BY EndDateUtc DESC, Id DESC`
            );
            const previousSeasonId = previousResult.recordset[0]?.Id ?? null;
            if (previousSeasonId) {
                // Carry the ladder into the new season. Players who finished placement keep their
                // rank and stay placed - only unplaced players redo the 5 placement matches.
                // How much ELO carries over is set per season by SoftResetFactor:
                // 1.00 keeps it all, 0.70 is the usual soft reset, 0.00 sends everyone to the default.
                const defaultRating = await this.getDefaultRating(transaction);
                await runRequest(
                    transaction,
                    `INSERT INTO ${T.rating} (
                        SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber,
                        PlacementPlayed, PlacementComplete, PeakElo, PeakRankNumber
                     )
                     SELECT @newSeasonId, oldRating.PlayerId, oldRating.GameId, oldRating.ModeCode,
                            carriedElo.Elo,
                            CASE WHEN oldRating.PlacementComplete = 1 THEN carriedRank.RankNumber ELSE 0 END,
                            CASE WHEN oldRating.PlacementComplete = 1 THEN @placementGamesRequired ELSE 0 END,
                            CASE WHEN oldRating.PlacementComplete = 1 THEN 1 ELSE 0 END,
                            carriedElo.Elo,
                            CASE WHEN oldRating.PlacementComplete = 1 THEN carriedRank.RankNumber ELSE 0 END
                     FROM ${T.rating} oldRating
                     CROSS APPLY (
                         SELECT @defaultRating + (oldRating.Elo - @defaultRating) * @softResetFactor AS Elo
                     ) AS carriedElo
                     CROSS APPLY (
                         SELECT ISNULL(MAX(threshold.RankNumber), 1) AS RankNumber
                         FROM ${T.threshold} threshold
                         WHERE threshold.IsActive = 1
                           AND threshold.RankNumber > 0
                           AND threshold.MinElo <= carriedElo.Elo
                     ) AS carriedRank
                     WHERE oldRating.SeasonId = @oldSeasonId
                       AND NOT EXISTS (
                           SELECT 1
                           FROM ${T.rating} newRating
                           WHERE newRating.SeasonId = @newSeasonId
                             AND newRating.PlayerId = oldRating.PlayerId
                             AND newRating.GameId = oldRating.GameId
                             AND newRating.ModeCode = oldRating.ModeCode
                       )`,
                    {
                        newSeasonId: nextSeason.Id,
                        oldSeasonId: previousSeasonId,
                        defaultRating,
                        softResetFactor: nextSeason.SoftResetFactor,
                        placementGamesRequired: PLACEMENT_GAMES_REQUIRED
                    }
                );
            }

            await runRequest(
                transaction,
                `INSERT INTO ${T.seasonMatchSequence} (SeasonId, GameId, ModeCode, NextSeasonMatchNumber)
                 SELECT @newSeasonId, game.Id, mode.Code, 1
                 FROM ${T.game} game
                 CROSS JOIN ${T.mode} mode
                 WHERE game.IsActive = 1
                   AND mode.IsActive = 1
                   AND NOT EXISTS (
                       SELECT 1
                       FROM ${T.seasonMatchSequence} existing
                       WHERE existing.SeasonId = @newSeasonId
                         AND existing.GameId = game.Id
                         AND existing.ModeCode = mode.Code
                   )`,
                { newSeasonId: nextSeason.Id }
            );

            const activated = await runRequest(
                transaction,
                `UPDATE ${T.season}
                 SET LifecycleStatus = 'active',
                     IsActive = 1,
                     IsCompleted = 0,
                     ActivatedAtUtc = COALESCE(ActivatedAtUtc, SYSUTCDATETIME()),
                     TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
                     TransitionAttemptCount = TransitionAttemptCount + 1,
                     TransitionLastError = NULL
                 OUTPUT INSERTED.*
                 WHERE Id = @newSeasonId`,
                { newSeasonId: nextSeason.Id }
            );

            await transaction.commit();
            return activated.recordset[0] ?? null;
        } catch (err) {
            await transaction.rollback().catch(() => {});
            throw err;
        }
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

    async getDefaultRating(runner = null) {
        const query = `
            SELECT TOP 1 MinElo
            FROM ${T.threshold}
            WHERE IsActive = 1 AND RankNumber = 0`;
        const result = runner
            ? await runRequest(runner, query)
            : await executeQuery(query);
        const defaultRating = Number(result.recordset[0]?.MinElo);
        if (!Number.isFinite(defaultRating)) {
            throw new Error('CompetitiveRankThreshold rank 0 is missing; cannot determine default competitive rating');
        }
        return defaultRating;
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

    async _rebuildAwardPartition(transaction, { seasonId, gameId, mode }) {
        await runRequest(
            transaction,
            `DELETE playerRows
             FROM ${T.awardResultPlayer} playerRows
             INNER JOIN ${T.awardResult} result
                ON result.Id = playerRows.AwardResultId
             WHERE result.SeasonId = @seasonId
               AND result.GameId = @gameId
               AND result.ModeCode = @mode;

             DELETE FROM ${T.awardResult}
             WHERE SeasonId = @seasonId
               AND GameId = @gameId
               AND ModeCode = @mode;`,
            { seasonId, gameId, mode }
        );

        const partition = { seasonId, gameId, mode };
        let insertedAwardResults = 0;
        insertedAwardResults += await this._insertTop10Awards(transaction, partition);
        insertedAwardResults += await this._insertRatingMetricAward(transaction, partition, {
            awardCode: 'MOST_WINS',
            metricExpression: 'MatchWins',
            whereClause: 'MatchWins > 0',
            metricSuffix: 'wins'
        });
        insertedAwardResults += await this._insertBiggestUpsetAwards(transaction, partition);
        // MSC 1v1 from the first Recharged season on is Recharged's RANKED, one game per match (owner, 2026-12-04): no
        // Clutch Player, as every win would count, and a sweep is a win without a goal against (10-0), by the goals of the
        // match's Recharged report. Older seasons, MSC 2v2 and the other games keep the game-based rules. The report is
        // read without range locks: finalization is SERIALIZABLE, and a rated report never changes, so new reports the
        // website stores meanwhile are not held up.
        const isRechargedPartition = Number(gameId) === MSC_GAME_ID
            && mode === '1v1'
            && Number(seasonId) >= RECHARGED_FIRST_SEASON_ID;
        if (!isRechargedPartition) {
            insertedAwardResults += await this._insertMatchCountAward(transaction, partition, {
                awardCode: 'CLUTCH_PLAYER',
                condition: `(
                    CASE WHEN rm.WinnerTeamNumber = 1 THEN rm.Team2Score ELSE rm.Team1Score END
                ) = rm.FirstTo - 1`,
                metricSuffix: 'clutch wins'
            });
        }
        insertedAwardResults += await this._insertMatchCountAward(transaction, partition, {
            awardCode: 'SWEEP_SPECIALIST',
            condition: isRechargedPartition
                ? `EXISTS (
                    SELECT 1
                    FROM ${T.externalReport} report WITH (READCOMMITTEDLOCK)
                    WHERE report.RatedMatchId = rm.Id
                      AND (CASE WHEN rm.WinnerTeamNumber = 1 THEN report.Player2Goals ELSE report.Player1Goals END) = 0
                      AND (CASE WHEN rm.WinnerTeamNumber = 1 THEN report.Player1Goals ELSE report.Player2Goals END) > 0
                )`
                : `rm.FirstTo > 1 AND (
                    CASE WHEN rm.WinnerTeamNumber = 1 THEN rm.Team2Score ELSE rm.Team1Score END
                ) <= rm.FirstTo - 2`,
            metricSuffix: 'sweeps'
        });
        insertedAwardResults += await this._insertMatchCountAward(transaction, partition, {
            awardCode: 'COMEBACK_KING',
            condition: `EXISTS (
                SELECT 1
                FROM ${T.ratedGame} firstGame
                WHERE firstGame.RatedMatchId = rm.Id
                  AND firstGame.GameNumber = 1
                  AND firstGame.WinnerTeamNumber <> rm.WinnerTeamNumber
            )`,
            metricSuffix: 'comeback wins'
        });
        insertedAwardResults += await this._insertRatingMetricAward(transaction, partition, {
            awardCode: 'MOST_ACTIVE',
            metricExpression: 'MatchWins + MatchLosses',
            whereClause: 'MatchWins + MatchLosses > 0',
            metricSuffix: 'matches'
        });
        insertedAwardResults += await this._insertRatingMetricAward(transaction, partition, {
            awardCode: 'IRON_PLAYER',
            metricExpression: 'MatchWins + MatchLosses',
            whereClause: 'MatchWins + MatchLosses > 0 AND MatchWins * 2 >= MatchWins + MatchLosses',
            metricSuffix: 'matches'
        });
        if (mode === '2v2') {
            insertedAwardResults += await this._insertDuoOfTheSeasonAwards(transaction, partition);
        }

        return { insertedAwardResults };
    }

    async _insertSeasonAwardResult(transaction, partition, {
        awardCode,
        rankPosition = 1,
        metricValue,
        metricLabel,
        ratedMatchId = null,
        playerIds
    }) {
        if (!playerIds?.length) return 0;
        const award = getSeasonAwardDefinition(awardCode);
        if (!award) {
            throw new Error(`Unknown competitive season award code '${awardCode}'`);
        }
        const result = await runRequest(
            transaction,
            `INSERT INTO ${T.awardResult} (
                SeasonId, GameId, ModeCode, AwardCode, AwardName,
                RankPosition, MetricValue, MetricLabel, RatedMatchId
             )
             OUTPUT INSERTED.Id
             VALUES (
                @seasonId, @gameId, @mode, @awardCode, @awardName,
                @rankPosition, @metricValue, @metricLabel, @ratedMatchId
             )`,
            {
                ...partition,
                awardCode,
                awardName: award.name,
                rankPosition,
                metricValue: Number(metricValue ?? 0),
                metricLabel: metricLabel ?? null,
                ratedMatchId
            }
        );
        const awardResultId = result.recordset[0]?.Id;
        for (const [index, playerId] of playerIds.entries()) {
            await runRequest(
                transaction,
                `INSERT INTO ${T.awardResultPlayer} (AwardResultId, PlayerId, SlotNumber)
                 VALUES (@awardResultId, @playerId, @slotNumber)`,
                {
                    awardResultId,
                    playerId,
                    slotNumber: index + 1
                }
            );
        }
        return 1;
    }

    async _insertTop10Awards(transaction, partition) {
        const result = await runRequest(
            transaction,
            `WITH ranked AS (
                SELECT
                    ROW_NUMBER() OVER (
                        ORDER BY Elo DESC, MatchWins DESC, MatchLosses ASC, UpdatedAtUtc ASC, PlayerId ASC
                    ) AS Position,
                    PlayerId,
                    Elo
                FROM ${T.rating}
                WHERE SeasonId = @seasonId
                  AND GameId = @gameId
                  AND ModeCode = @mode
                  AND PlacementComplete = 1
                  AND MatchWins + MatchLosses > 0
             )
             SELECT Position, PlayerId, CAST(Elo AS DECIMAL(19,4)) AS MetricValue
             FROM ranked
             WHERE Position <= 10
             ORDER BY Position ASC`,
            partition
        );
        let count = 0;
        for (const row of result.recordset) {
            count += await this._insertSeasonAwardResult(transaction, partition, {
                awardCode: 'TOP_10',
                rankPosition: row.Position,
                metricValue: row.MetricValue,
                metricLabel: formatAwardMetric(row.MetricValue, 'ELO'),
                playerIds: [row.PlayerId]
            });
        }
        return count;
    }

    async _insertRatingMetricAward(transaction, partition, {
        awardCode,
        metricExpression,
        whereClause,
        metricSuffix
    }) {
        const result = await runRequest(
            transaction,
            `WITH candidates AS (
                SELECT PlayerId, CAST(${metricExpression} AS DECIMAL(19,4)) AS MetricValue
                FROM ${T.rating}
                WHERE SeasonId = @seasonId
                  AND GameId = @gameId
                  AND ModeCode = @mode
                  AND PlacementComplete = 1
                  AND ${whereClause}
             ),
             best AS (
                SELECT MAX(MetricValue) AS MetricValue FROM candidates
             )
             SELECT candidates.PlayerId, candidates.MetricValue
             FROM candidates
             CROSS JOIN best
             WHERE best.MetricValue IS NOT NULL
               AND candidates.MetricValue = best.MetricValue
             ORDER BY candidates.PlayerId ASC`,
            partition
        );
        let count = 0;
        for (const row of result.recordset) {
            count += await this._insertSeasonAwardResult(transaction, partition, {
                awardCode,
                metricValue: row.MetricValue,
                metricLabel: formatAwardMetric(row.MetricValue, metricSuffix),
                playerIds: [row.PlayerId]
            });
        }
        return count;
    }

    async _insertBiggestUpsetAwards(transaction, partition) {
        const result = await runRequest(
            transaction,
            `WITH teamAverages AS (
                SELECT RatedMatchId, TeamNumber, AVG(EloBefore) AS AverageEloBefore
                FROM ${T.change}
                WHERE SeasonId = @seasonId
                  AND GameId = @gameId
                  AND ModeCode = @mode
                GROUP BY RatedMatchId, TeamNumber
             ),
             upsets AS (
                SELECT
                    crc.PlayerId,
                    rm.Id AS RatedMatchId,
                    CAST(loser.AverageEloBefore - winner.AverageEloBefore AS DECIMAL(19,4)) AS MetricValue
                FROM ${T.ratedMatch} rm
                INNER JOIN ${T.change} crc
                    ON crc.RatedMatchId = rm.Id
                   AND crc.TeamNumber = rm.WinnerTeamNumber
                   AND crc.Outcome = 'win'
                INNER JOIN teamAverages winner
                    ON winner.RatedMatchId = rm.Id
                   AND winner.TeamNumber = rm.WinnerTeamNumber
                INNER JOIN teamAverages loser
                    ON loser.RatedMatchId = rm.Id
                   AND loser.TeamNumber <> rm.WinnerTeamNumber
                WHERE rm.SeasonId = @seasonId
                  AND rm.GameId = @gameId
                  AND rm.ModeCode = @mode
                  AND rm.Status = 'completed'
                  AND loser.AverageEloBefore > winner.AverageEloBefore
                  AND ${placedPlayerFilter('crc.PlayerId')}
             ),
             best AS (
                SELECT MAX(MetricValue) AS MetricValue FROM upsets
             )
             SELECT upsets.PlayerId, upsets.RatedMatchId, upsets.MetricValue
             FROM upsets
             CROSS JOIN best
             WHERE best.MetricValue IS NOT NULL
               AND upsets.MetricValue = best.MetricValue
             ORDER BY upsets.RatedMatchId ASC, upsets.PlayerId ASC`,
            partition
        );
        let count = 0;
        for (const row of result.recordset) {
            count += await this._insertSeasonAwardResult(transaction, partition, {
                awardCode: 'BIGGEST_UPSET',
                metricValue: row.MetricValue,
                metricLabel: formatAwardMetric(row.MetricValue, 'ELO underdog'),
                ratedMatchId: row.RatedMatchId,
                playerIds: [row.PlayerId]
            });
        }
        return count;
    }

    async _insertMatchCountAward(transaction, partition, {
        awardCode,
        condition,
        metricSuffix
    }) {
        const result = await runRequest(
            transaction,
            `WITH candidates AS (
                SELECT crc.PlayerId, CAST(COUNT(*) AS DECIMAL(19,4)) AS MetricValue
                FROM ${T.ratedMatch} rm
                INNER JOIN ${T.change} crc
                    ON crc.RatedMatchId = rm.Id
                   AND crc.TeamNumber = rm.WinnerTeamNumber
                   AND crc.Outcome = 'win'
                WHERE rm.SeasonId = @seasonId
                  AND rm.GameId = @gameId
                  AND rm.ModeCode = @mode
                  AND rm.Status = 'completed'
                  AND ${placedPlayerFilter('crc.PlayerId')}
                  AND ${condition}
                GROUP BY crc.PlayerId
             ),
             best AS (
                SELECT MAX(MetricValue) AS MetricValue FROM candidates
             )
             SELECT candidates.PlayerId, candidates.MetricValue
             FROM candidates
             CROSS JOIN best
             WHERE best.MetricValue IS NOT NULL
               AND candidates.MetricValue = best.MetricValue
             ORDER BY candidates.PlayerId ASC`,
            partition
        );
        let count = 0;
        for (const row of result.recordset) {
            count += await this._insertSeasonAwardResult(transaction, partition, {
                awardCode,
                metricValue: row.MetricValue,
                metricLabel: formatAwardMetric(row.MetricValue, metricSuffix),
                playerIds: [row.PlayerId]
            });
        }
        return count;
    }

    async _insertDuoOfTheSeasonAwards(transaction, partition) {
        const result = await runRequest(
            transaction,
            `WITH winningPairs AS (
                SELECT
                    CASE WHEN p1.PlayerId < p2.PlayerId THEN p1.PlayerId ELSE p2.PlayerId END AS PlayerId1,
                    CASE WHEN p1.PlayerId < p2.PlayerId THEN p2.PlayerId ELSE p1.PlayerId END AS PlayerId2
                FROM ${T.ratedMatch} rm
                INNER JOIN ${T.ratedParticipant} p1
                    ON p1.RatedMatchId = rm.Id
                   AND p1.TeamNumber = rm.WinnerTeamNumber
                INNER JOIN ${T.ratedParticipant} p2
                    ON p2.RatedMatchId = rm.Id
                   AND p2.TeamNumber = rm.WinnerTeamNumber
                   AND p2.PlayerId <> p1.PlayerId
                WHERE rm.SeasonId = @seasonId
                  AND rm.GameId = @gameId
                  AND rm.ModeCode = @mode
                  AND rm.Status = 'completed'
                  AND rm.ModeCode = '2v2'
                  AND ${placedPlayerFilter('p1.PlayerId')}
                  AND ${placedPlayerFilter('p2.PlayerId')}
             ),
             candidates AS (
                SELECT PlayerId1, PlayerId2, CAST(COUNT(*) / 2 AS DECIMAL(19,4)) AS MetricValue
                FROM winningPairs
                GROUP BY PlayerId1, PlayerId2
             ),
             best AS (
                SELECT MAX(MetricValue) AS MetricValue FROM candidates
             )
             SELECT candidates.PlayerId1, candidates.PlayerId2, candidates.MetricValue
             FROM candidates
             CROSS JOIN best
             WHERE best.MetricValue IS NOT NULL
               AND candidates.MetricValue = best.MetricValue
               AND candidates.MetricValue > 0
             ORDER BY candidates.PlayerId1 ASC, candidates.PlayerId2 ASC`,
            partition
        );
        let count = 0;
        for (const row of result.recordset) {
            count += await this._insertSeasonAwardResult(transaction, partition, {
                awardCode: 'DUO_OF_THE_SEASON',
                metricValue: row.MetricValue,
                metricLabel: formatAwardMetric(row.MetricValue, 'duo wins'),
                playerIds: [row.PlayerId1, row.PlayerId2]
            });
        }
        return count;
    }

    async _getRewardProgressForUpdate(transaction, change) {
        const existing = await runRequest(
            transaction,
            `SELECT TOP 1 *
             FROM ${T.rewardProgress} WITH (UPDLOCK, HOLDLOCK)
             WHERE SeasonId = @seasonId
               AND PlayerId = @playerId
               AND GameId = @gameId
               AND ModeCode = @modeCode`,
            change
        );
        if (existing.recordset[0]) {
            return normalizeRewardProgress(existing.recordset[0]);
        }

        const initial = createInitialRewardProgress();
        const inserted = await runRequest(
            transaction,
            `INSERT INTO ${T.rewardProgress} (
                SeasonId, PlayerId, GameId, ModeCode,
                HighestEarnedTier, HighestEarnedTierOrder,
                CurrentTargetTier, CurrentTargetTierOrder,
                CurrentTargetWins, RequiredWins
             )
             OUTPUT INSERTED.*
             VALUES (
                @seasonId, @playerId, @gameId, @modeCode,
                @highestEarnedTier, @highestEarnedTierOrder,
                @currentTargetTier, @currentTargetTierOrder,
                @currentTargetWins, @requiredWins
             )`,
            {
                ...change,
                highestEarnedTier: initial.highestEarnedTier,
                highestEarnedTierOrder: initial.highestEarnedTierOrder,
                currentTargetTier: initial.currentTargetTier,
                currentTargetTierOrder: initial.currentTargetTierOrder,
                currentTargetWins: initial.currentTargetWins,
                requiredWins: initial.requiredWins
            }
        );
        return normalizeRewardProgress(inserted.recordset[0]);
    }

    async _saveRewardProgress(transaction, change, progress) {
        await runRequest(
            transaction,
            `UPDATE ${T.rewardProgress}
             SET HighestEarnedTier = @highestEarnedTier,
                 HighestEarnedTierOrder = @highestEarnedTierOrder,
                 CurrentTargetTier = @currentTargetTier,
                 CurrentTargetTierOrder = @currentTargetTierOrder,
                 CurrentTargetWins = @currentTargetWins,
                 RequiredWins = @requiredWins,
                 UpdatedAtUtc = SYSUTCDATETIME()
             WHERE SeasonId = @seasonId
               AND PlayerId = @playerId
               AND GameId = @gameId
               AND ModeCode = @modeCode`,
            {
                ...change,
                highestEarnedTier: progress.highestEarnedTier,
                highestEarnedTierOrder: progress.highestEarnedTierOrder,
                currentTargetTier: progress.currentTargetTier,
                currentTargetTierOrder: progress.currentTargetTierOrder,
                currentTargetWins: progress.currentTargetWins,
                requiredWins: progress.requiredWins
            }
        );
    }

    async _insertRewardEarned(transaction, change, earnedTier) {
        const result = await runRequest(
            transaction,
            `INSERT INTO ${T.rewardEarned} (
                SeasonId, PlayerId, GameId, ModeCode,
                Tier, TierOrder, RatedMatchId, RankAfter, EloAfter
             )
             SELECT @seasonId, @playerId, @gameId, @modeCode,
                    @tier, @tierOrder, @ratedMatchId, @rankAfter, @eloAfter
             WHERE NOT EXISTS (
                SELECT 1
                FROM ${T.rewardEarned}
                WHERE SeasonId = @seasonId
                  AND PlayerId = @playerId
                  AND GameId = @gameId
                  AND ModeCode = @modeCode
                  AND Tier = @tier
             )`,
            {
                ...change,
                tier: earnedTier.tier,
                tierOrder: earnedTier.order
            }
        );
        return result.rowsAffected?.[0] ?? 0;
    }

    async _applySeasonRewardProgressForChanges(transaction, rawChanges, thresholds = null, options = {}) {
        if (!rawChanges?.length) {
            return { progressRowsTouched: 0, earnedRowsInserted: 0 };
        }
        const writeFinalEarned = Boolean(options.writeFinalEarned);

        const resolvedThresholds = thresholds ?? (await runRequest(
            transaction,
            `SELECT RankNumber, Tier, Name, IsActive
             FROM ${T.threshold}
             WHERE IsActive = 1
             ORDER BY RankNumber ASC`
        )).recordset;

        let progressRowsTouched = 0;
        let earnedRowsInserted = 0;
        for (const rawChange of rawChanges) {
            const change = normalizeRewardChange(rawChange);
            if (!shouldEnsureRewardProgress(change)) {
                continue;
            }

            let progress = await this._getRewardProgressForUpdate(transaction, change);
            progressRowsTouched += 1;
            if (!shouldCountRewardWin(change)) {
                continue;
            }

            const qualifyingTier = getRewardTierForRank(change.rankAfter, resolvedThresholds);
            const advanced = advanceRewardProgress(progress, qualifyingTier?.order);
            if (!advanced.counted) {
                continue;
            }

            progress = advanced.progress;
            if (advanced.earnedTier && writeFinalEarned) {
                earnedRowsInserted += await this._insertRewardEarned(transaction, change, advanced.earnedTier);
            }
            await this._saveRewardProgress(transaction, change, progress);
        }

        return { progressRowsTouched, earnedRowsInserted };
    }

    async _rebuildRewardPartition(transaction, { seasonId, gameId, mode, writeFinalEarned = false }) {
        const deleteFinalRows = writeFinalEarned
            ? `DELETE FROM ${T.rewardEarned}
               WHERE SeasonId = @seasonId
                 AND GameId = @gameId
                 AND ModeCode = @mode;`
            : '';
        await runRequest(
            transaction,
            `${deleteFinalRows}
             DELETE FROM ${T.rewardProgress}
             WHERE SeasonId = @seasonId
               AND GameId = @gameId
               AND ModeCode = @mode;`,
            { seasonId, gameId, mode }
        );

        const thresholds = (await runRequest(
            transaction,
            `SELECT RankNumber, Tier, Name, IsActive
             FROM ${T.threshold}
             WHERE IsActive = 1
             ORDER BY RankNumber ASC`
        )).recordset;
        const changes = await runRequest(
            transaction,
            `SELECT crc.RatedMatchId,
                    crc.SeasonId,
                    crc.PlayerId,
                    crc.GameId,
                    crc.ModeCode,
                    crc.Outcome,
                    crc.RankAfter,
                    crc.EloAfter,
                    crc.PlacementBefore,
                    crc.PlacementAfter
             FROM ${T.change} crc
             INNER JOIN ${T.ratedMatch} rm ON rm.Id = crc.RatedMatchId
             WHERE crc.SeasonId = @seasonId
               AND crc.GameId = @gameId
               AND crc.ModeCode = @mode
               AND rm.Status = 'completed'
             ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC, crc.Id ASC`,
            { seasonId, gameId, mode }
        );
        return this._applySeasonRewardProgressForChanges(transaction, changes.recordset, thresholds, { writeFinalEarned });
    }

}

module.exports = CompetitiveRatingDao;
