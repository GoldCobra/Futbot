const { executeQuery } = require('../sqlClient');
const { competitiveTable } = require('../../utils/competitiveConstants');

// Match reports the Recharged WFC server sends to the website's API (website ADR 0016). The website
// stores them as 'pending' in ExternalMatchReport; futbot rates them (services/rechargedReports.js)
// and closes each one exactly once: 'rated' with its RatedMatchId, or 'rejected' with a reason code.
// Only live reports are read: the test phase's rows are 'test' and can never be rated.
const T = {
    report: competitiveTable('ExternalMatchReport'),
    season: competitiveTable('CompetitiveSeason'),
    ratedMatch: competitiveTable('RatedMatch')
};

class ExternalMatchReportDao {
    // The oldest pending reports by the time they were played, with the players' profile ids (null
    // when a Discord account has no profile). A report still waiting for a profile is left out while
    // its grace period runs, so it never takes the place of reports that can be rated now.
    async getPendingRechargedReports({ limit, missingProfileGraceMinutes }) {
        const result = await executeQuery(
            `SELECT TOP (@limit)
                    report.Id,
                    report.ExternalMatchId,
                    report.Player1DiscordId,
                    report.Player1Score,
                    report.Player2DiscordId,
                    report.Player2Score,
                    report.PlayedAtUtc,
                    report.ReceivedAtUtc,
                    player1.ID AS Player1Id,
                    player2.ID AS Player2Id
             FROM ${T.report} report
             LEFT JOIN dbo.Player player1 ON player1.DiscordID = report.Player1DiscordId
             LEFT JOIN dbo.Player player2 ON player2.DiscordID = report.Player2DiscordId
             WHERE report.Source = 'recharged'
               AND report.Environment = 'live'
               AND report.Status = 'pending'
               AND (
                    (player1.ID IS NOT NULL AND player2.ID IS NOT NULL)
                    OR report.ReceivedAtUtc <= DATEADD(minute, -@graceMinutes, SYSUTCDATETIME())
               )
             ORDER BY report.PlayedAtUtc ASC, report.Id ASC`,
            { limit, graceMinutes: missingProfileGraceMinutes }
        );
        return result.recordset;
    }

    // The fast loop's look, about once a second, so it stays cheap at any table size: the highest
    // report id (the primary key's last row) and the pending live reports above `afterId` (a range of
    // the primary key) whose two players have profiles; the others are the minute tick's.
    async getNewRechargedReports({ afterId, limit }) {
        const result = await executeQuery(
            `SELECT ISNULL(MAX(Id), 0) AS MaxId FROM ${T.report};
             SELECT TOP (@limit)
                    report.Id,
                    report.ExternalMatchId,
                    report.Player1DiscordId,
                    report.Player1Score,
                    report.Player2DiscordId,
                    report.Player2Score,
                    report.PlayedAtUtc,
                    report.ReceivedAtUtc,
                    player1.ID AS Player1Id,
                    player2.ID AS Player2Id
             FROM ${T.report} report
             INNER JOIN dbo.Player player1 ON player1.DiscordID = report.Player1DiscordId
             INNER JOIN dbo.Player player2 ON player2.DiscordID = report.Player2DiscordId
             WHERE report.Id > @afterId
               AND report.Source = 'recharged'
               AND report.Environment = 'live'
               AND report.Status = 'pending'
             ORDER BY report.Id ASC`,
            { afterId, limit }
        );
        const [maxRows = [], reports = []] = result.recordsets ?? [];
        return { maxId: Number(maxRows[0]?.MaxId ?? 0), reports };
    }

    // The season whose time span holds the moment a match was played, whatever its lifecycle state.
    async getSeasonAt(playedAtUtc) {
        const result = await executeQuery(
            `SELECT TOP 1 Id, DisplayName, StartDateUtc, EndDateUtc, LifecycleStatus, IsActive, IsCompleted
             FROM ${T.season}
             WHERE StartDateUtc <= @playedAtUtc
               AND EndDateUtc > @playedAtUtc
             ORDER BY StartDateUtc DESC, Id DESC`,
            { playedAtUtc }
        );
        return result.recordset[0] ?? null;
    }

    async getRatedMatchByCode(matchCode) {
        const result = await executeQuery(
            `SELECT TOP 1 Id, SeasonId, Status, MatchNumber
             FROM ${T.ratedMatch}
             WHERE MatchCode = @matchCode`,
            { matchCode }
        );
        return result.recordset[0] ?? null;
    }

    // Both closing writes touch a report only while it is pending: a report is closed once, and a
    // second run changes nothing. They answer whether this call closed it.
    async markRated({ reportId, ratedMatchId }) {
        const result = await executeQuery(
            `UPDATE ${T.report}
             SET Status = 'rated',
                 RatedMatchId = @ratedMatchId,
                 RejectReason = NULL,
                 ProcessedAtUtc = SYSUTCDATETIME()
             WHERE Id = @reportId
               AND Environment = 'live'
               AND Status = 'pending'`,
            { reportId, ratedMatchId }
        );
        return (result.rowsAffected?.[0] ?? 0) === 1;
    }

    async markRejected({ reportId, reason }) {
        const result = await executeQuery(
            `UPDATE ${T.report}
             SET Status = 'rejected',
                 RejectReason = @reason,
                 ProcessedAtUtc = SYSUTCDATETIME()
             WHERE Id = @reportId
               AND Environment = 'live'
               AND Status = 'pending'`,
            { reportId, reason }
        );
        return (result.rowsAffected?.[0] ?? 0) === 1;
    }
}

module.exports = ExternalMatchReportDao;
