// The SQL behind the Recharged reports (src/db/daos/externalMatchReportDao.js).
describe('ExternalMatchReportDao', () => {
    let dao;
    let mockExecuteQuery;

    beforeEach(() => {
        jest.resetModules();
        mockExecuteQuery = jest.fn(async () => ({ recordset: [], rowsAffected: [1] }));
        jest.doMock('../../src/db/sqlClient', () => ({
            executeQuery: (...args) => mockExecuteQuery(...args)
        }));
        const ExternalMatchReportDao = require('../../src/db/daos/externalMatchReportDao');
        dao = new ExternalMatchReportDao();
    });

    afterEach(() => {
        jest.dontMock('../../src/db/sqlClient');
    });

    const compact = query => query.replace(/\s+/g, ' ');

    it('reads only pending live Recharged reports, oldest played first, with both profiles or past the grace', async () => {
        await dao.getPendingRechargedReports({ limit: 50, missingProfileGraceMinutes: 1440 });

        const [query, params] = mockExecuteQuery.mock.calls[0];
        const text = compact(query);
        expect(text).toContain('SELECT TOP (@limit)');
        expect(text).toContain('FROM [rocci121_toby].[ExternalMatchReport] report');
        expect(text).toContain("report.Source = 'recharged'");
        expect(text).toContain("report.Environment = 'live'");
        expect(text).toContain("report.Status = 'pending'");
        expect(text).toContain('LEFT JOIN dbo.Player player1 ON player1.DiscordID = report.Player1DiscordId');
        expect(text).toContain('LEFT JOIN dbo.Player player2 ON player2.DiscordID = report.Player2DiscordId');
        expect(text).toContain('(player1.ID IS NOT NULL AND player2.ID IS NOT NULL) OR report.ReceivedAtUtc <= DATEADD(minute, -@graceMinutes, SYSUTCDATETIME())');
        expect(text).toContain('ORDER BY report.PlayedAtUtc ASC, report.Id ASC');
        expect(params).toEqual({ limit: 50, graceMinutes: 1440 });
    });

    it('looks for new reports with one cheap batch: the highest id and the pending ones above the floor', async () => {
        mockExecuteQuery.mockResolvedValueOnce({
            recordsets: [[{ MaxId: 812 }], [{ Id: 810, Player1Id: 223, Player2Id: 2441 }]]
        });

        await expect(dao.getNewRechargedReports({ afterId: 712, limit: 50 })).resolves.toEqual({
            maxId: 812,
            reports: [{ Id: 810, Player1Id: 223, Player2Id: 2441 }]
        });
        const [query, params] = mockExecuteQuery.mock.calls[0];
        const text = compact(query);
        expect(text).toContain('SELECT ISNULL(MAX(Id), 0) AS MaxId FROM [rocci121_toby].[ExternalMatchReport];');
        expect(text).toContain('INNER JOIN dbo.Player player1 ON player1.DiscordID = report.Player1DiscordId');
        expect(text).toContain('INNER JOIN dbo.Player player2 ON player2.DiscordID = report.Player2DiscordId');
        expect(text).toContain("WHERE report.Id > @afterId AND report.Source = 'recharged' AND report.Environment = 'live' AND report.Status = 'pending'");
        expect(text).toContain('ORDER BY report.Id ASC');
        expect(params).toEqual({ afterId: 712, limit: 50 });

        mockExecuteQuery.mockResolvedValueOnce({ recordsets: [[{ MaxId: 0 }], []] });
        await expect(dao.getNewRechargedReports({ afterId: 0, limit: 50 })).resolves.toEqual({ maxId: 0, reports: [] });
    });

    it('finds the season whose span holds the time a match was played', async () => {
        const playedAtUtc = new Date('2026-12-03T18:04:11Z');
        mockExecuteQuery.mockResolvedValueOnce({ recordset: [{ Id: 4, LifecycleStatus: 'active' }] });

        await expect(dao.getSeasonAt(playedAtUtc)).resolves.toEqual({ Id: 4, LifecycleStatus: 'active' });
        const [query, params] = mockExecuteQuery.mock.calls[0];
        expect(compact(query)).toContain('WHERE StartDateUtc <= @playedAtUtc AND EndDateUtc > @playedAtUtc');
        expect(params).toEqual({ playedAtUtc });
    });

    it('closes a report only while it is pending and says whether this call closed it', async () => {
        await expect(dao.markRated({ reportId: 7, ratedMatchId: 900 })).resolves.toBe(true);
        const [ratedQuery, ratedParams] = mockExecuteQuery.mock.calls[0];
        expect(compact(ratedQuery)).toContain("SET Status = 'rated', RatedMatchId = @ratedMatchId, RejectReason = NULL, ProcessedAtUtc = SYSUTCDATETIME()");
        expect(compact(ratedQuery)).toContain("WHERE Id = @reportId AND Environment = 'live' AND Status = 'pending'");
        expect(ratedParams).toEqual({ reportId: 7, ratedMatchId: 900 });

        mockExecuteQuery.mockResolvedValueOnce({ recordset: [], rowsAffected: [0] });
        await expect(dao.markRejected({ reportId: 7, reason: 'season_closed' })).resolves.toBe(false);
        const [rejectedQuery, rejectedParams] = mockExecuteQuery.mock.calls[1];
        expect(compact(rejectedQuery)).toContain("SET Status = 'rejected', RejectReason = @reason, ProcessedAtUtc = SYSUTCDATETIME()");
        expect(compact(rejectedQuery)).toContain("WHERE Id = @reportId AND Environment = 'live' AND Status = 'pending'");
        expect(rejectedParams).toEqual({ reportId: 7, reason: 'season_closed' });
    });

    it('looks a rated match up by its MatchCode', async () => {
        mockExecuteQuery.mockResolvedValueOnce({ recordset: [{ Id: 900, SeasonId: 4, Status: 'completed', MatchNumber: 145 }] });

        await expect(dao.getRatedMatchByCode('recharged:7')).resolves.toEqual({ Id: 900, SeasonId: 4, Status: 'completed', MatchNumber: 145 });
        const [query, params] = mockExecuteQuery.mock.calls[0];
        expect(compact(query)).toContain('FROM [rocci121_toby].[RatedMatch] WHERE MatchCode = @matchCode');
        expect(params).toEqual({ matchCode: 'recharged:7' });
    });
});
