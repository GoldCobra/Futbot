// Recharged RANKED reports become rated MSC 1v1 matches (src/services/rechargedReports.js). The DAOs
// are replaced by a small in-memory store, so a run can be stopped at any step and repeated.
const PLAYED_AT = new Date('2026-12-03T18:04:11Z');
const NOW = Date.parse('2026-12-03T18:05:00Z');

const SEASONS = {
    chill: { Id: 4, DisplayName: 'Chill Season 2026', LifecycleStatus: 'active', IsActive: true, IsCompleted: false },
    dusk: { Id: 3, DisplayName: 'Dusk Season 2026', LifecycleStatus: 'completed', IsActive: false, IsCompleted: true }
};

let store;
let mockReportDao;
let mockRatedMatchDao;
let mockRecordCompetitiveResult;

function createStore() {
    return {
        reports: new Map(),
        ratedMatches: new Map(),
        season: SEASONS.chill,
        nextRatedMatchId: 900,
        nextMatchNumber: 145
    };
}

function addReport(overrides = {}) {
    const report = {
        Id: 7,
        ExternalMatchId: 'wfc-2026-12-03-000007',
        Player1DiscordId: '195905866527014912',
        Player1Score: 1,
        Player2DiscordId: '329703291980087296',
        Player2Score: 0,
        PlayedAtUtc: PLAYED_AT,
        ReceivedAtUtc: new Date(NOW - 30_000),
        Player1Id: 223,
        Player2Id: 2441,
        Status: 'pending',
        RatedMatchId: null,
        RejectReason: null,
        ...overrides
    };
    store.reports.set(report.Id, report);
    return report;
}

function pendingReports() {
    return [...store.reports.values()].filter(report => report.Status === 'pending');
}

beforeEach(() => {
    jest.resetModules();
    process.env.RECHARGED_REPORTS_ENABLED = 'true';
    store = createStore();

    mockReportDao = {
        getPendingRechargedReports: jest.fn(async ({ limit }) => pendingReports()
            .sort((a, b) => a.PlayedAtUtc - b.PlayedAtUtc || a.Id - b.Id)
            .slice(0, limit)
            .map(report => ({ ...report }))),
        getNewRechargedReports: jest.fn(async ({ afterId, limit }) => ({
            maxId: Math.max(0, ...[...store.reports.keys()]),
            reports: pendingReports()
                .filter(report => report.Id > afterId && report.Player1Id && report.Player2Id)
                .sort((a, b) => a.Id - b.Id)
                .slice(0, limit)
                .map(report => ({ ...report }))
        })),
        getSeasonAt: jest.fn(async () => store.season),
        getRatedMatchByCode: jest.fn(async matchCode => {
            const match = [...store.ratedMatches.values()].find(row => row.MatchCode === matchCode);
            return match ? { Id: match.Id, SeasonId: match.SeasonId, Status: match.Status, MatchNumber: match.MatchNumber } : null;
        }),
        markRated: jest.fn(async ({ reportId, ratedMatchId }) => {
            const report = store.reports.get(reportId);
            if (!report || report.Status !== 'pending') return false;
            Object.assign(report, { Status: 'rated', RatedMatchId: ratedMatchId });
            return true;
        }),
        markRejected: jest.fn(async ({ reportId, reason }) => {
            const report = store.reports.get(reportId);
            if (!report || report.Status !== 'pending') return false;
            Object.assign(report, { Status: 'rejected', RejectReason: reason });
            return true;
        })
    };

    mockRatedMatchDao = {
        createMatchWithDetails: jest.fn(async ({ matchCode, seasonId }) => {
            const existing = [...store.ratedMatches.values()].find(row => row.MatchCode === matchCode);
            if (existing) {
                if (existing.Status === 'creating') existing.Status = 'active';
                return { id: existing.Id, matchNumber: existing.MatchNumber, seasonMatchNumber: 1, seasonId, status: existing.Status, existing: true };
            }
            const match = { Id: store.nextRatedMatchId++, MatchCode: matchCode, SeasonId: seasonId, Status: 'active', MatchNumber: store.nextMatchNumber++ };
            store.ratedMatches.set(match.Id, match);
            return { id: match.Id, matchNumber: match.MatchNumber, seasonMatchNumber: 1, seasonId, status: 'creating', existing: false };
        })
    };

    mockRecordCompetitiveResult = jest.fn(async ({ ratedMatchId, seasonId, winnerTeamNumber }) => {
        const match = store.ratedMatches.get(ratedMatchId);
        if (match.Status === 'cancelled') {
            const { RatedMatchStateError } = jest.requireActual('../../src/db/errors');
            throw new RatedMatchStateError(`RatedMatch ${ratedMatchId} is cancelled; its result is not rated`, { ratedMatchId, status: 'cancelled' });
        }
        if (match.Status !== 'completed') {
            match.Status = 'completed';
            match.ratedCount = (match.ratedCount ?? 0) + 1;
        }
        return {
            seasonId,
            seasonName: 'Chill Season 2026',
            changes: [
                { playerId: 223, teamNumber: 1, eloDelta: winnerTeamNumber === 1 ? 50 : -50 },
                { playerId: 2441, teamNumber: 2, eloDelta: winnerTeamNumber === 2 ? 50 : -50 }
            ]
        };
    });

    jest.doMock('../../src/db/daos/externalMatchReportDao', () => jest.fn().mockImplementation(() => mockReportDao));
    jest.doMock('../../src/db/daos/ratedMatchDao', () => jest.fn().mockImplementation(() => mockRatedMatchDao));
    jest.doMock('../../src/services/competitiveRating', () => ({
        recordCompetitiveResult: (...args) => mockRecordCompetitiveResult(...args)
    }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    process.env.RECHARGED_REPORTS_ENABLED = 'false';
    jest.dontMock('../../src/db/daos/externalMatchReportDao');
    jest.dontMock('../../src/db/daos/ratedMatchDao');
    jest.dontMock('../../src/services/competitiveRating');
    jest.restoreAllMocks();
});

function load() {
    return require('../../src/services/rechargedReports');
}

describe('Recharged reports as rated MSC 1v1 matches', () => {
    it('rates a pending report as a 1-0 MSC 1v1 match in the season it was played in', async () => {
        addReport();
        const client = { id: 'client' };
        const summary = await load().processPendingRechargedReports({ client, now: NOW });

        expect(summary).toEqual({ rated: 1, rejected: 0, waiting: 0, failed: 0, deferred: 0 });
        expect(mockReportDao.getSeasonAt).toHaveBeenCalledWith(PLAYED_AT);
        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledWith({
            matchCode: 'recharged:7',
            gameId: 1,
            mode: '1v1',
            firstTo: 1,
            seasonId: 4,
            homeTeamNumber: 1,
            awayTeamNumber: 2,
            participants: [
                { playerId: 223, discordId: '195905866527014912', teamNumber: 1, isRepresentative: true },
                { playerId: 2441, discordId: '329703291980087296', teamNumber: 2, isRepresentative: true }
            ],
            guildId: '268737069939949569',
            panelChannelId: null,
            threadId: null,
            threadUrl: null
        });
        const rating = mockRecordCompetitiveResult.mock.calls[0][0];
        expect(rating).toEqual(expect.objectContaining({
            ratedMatchId: 900,
            matchCode: 'recharged:7',
            seasonId: 4,
            gameType: 1,
            mode: '1v1',
            winnerTeamNumber: 1,
            team1Score: 1,
            team2Score: 0,
            homeTeamNumber: 1,
            awayTeamNumber: 2,
            client,
            guildId: '268737069939949569',
            completedAtUtc: PLAYED_AT
        }));
        // Like a queue match, the legacy mirror and WHR follow from the rating itself.
        expect(rating.skipWhrSync).toBeUndefined();
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 900 }));
    });

    it('gives the series to player 2 when player 2 won more games', async () => {
        addReport({ Player1Score: 0, Player2Score: 1 });
        await load().processPendingRechargedReports({ now: NOW });

        expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({
            winnerTeamNumber: 2,
            team1Score: 0,
            team2Score: 1
        }));
    });

    it('takes the games each player won as the series score', async () => {
        addReport({ Player1Score: 1, Player2Score: 2 });
        await load().processPendingRechargedReports({ now: NOW });

        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledWith(expect.objectContaining({ firstTo: 2 }));
        expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({
            winnerTeamNumber: 2,
            team1Score: 1,
            team2Score: 2
        }));
    });

    it('rates into a season that has ended but is not finalized yet', async () => {
        store.season = { ...SEASONS.chill, LifecycleStatus: 'ending', IsActive: false };
        addReport();
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary.rated).toBe(1);
        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledWith(expect.objectContaining({ seasonId: 4 }));
    });

    it('rejects a report played in a finalized season, without rating it', async () => {
        store.season = SEASONS.dusk;
        addReport({ PlayedAtUtc: new Date('2026-11-29T17:45:12Z'), Player1Score: 2, Player2Score: 0 });
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary).toEqual({ rated: 0, rejected: 1, waiting: 0, failed: 0, deferred: 0 });
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('rejects a report played between two seasons', async () => {
        store.season = null;
        addReport();
        await load().processPendingRechargedReports({ now: NOW });

        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('leaves a report pending while its season has started but is not activated yet', async () => {
        store.season = { Id: 5, LifecycleStatus: 'scheduled', IsActive: false, IsCompleted: false };
        addReport();
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary).toEqual({ rated: 0, rejected: 0, waiting: 1, failed: 0, deferred: 0 });
        expect(store.reports.get(7).Status).toBe('pending');
        expect(mockReportDao.markRejected).not.toHaveBeenCalled();
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('rejects a report whose player still has no profile after the grace period', async () => {
        addReport({ Player2Id: null, ReceivedAtUtc: new Date(NOW - 25 * 60 * 60_000) });
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary.rejected).toBe(1);
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'player_not_found' }));
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
    });

    it('asks for the reports of one run plus those held back, with the 24-hour profile grace', async () => {
        const reports = load();
        await reports.processPendingRechargedReports({ now: NOW });

        expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledWith({
            limit: reports.REPORTS_PER_RUN,
            missingProfileGraceMinutes: 24 * 60
        });
    });

    it('never rates a report twice when a run stops after the rating, before the report is closed', async () => {
        addReport();
        mockReportDao.markRated.mockRejectedValueOnce(new Error('Request timed out'));
        const reports = load();

        const first = await reports.processPendingRechargedReports({ now: NOW });
        expect(first.failed).toBe(1);
        expect(store.reports.get(7).Status).toBe('pending');
        expect(store.ratedMatches.get(900)).toEqual(expect.objectContaining({ Status: 'completed', ratedCount: 1 }));

        const second = await reports.processPendingRechargedReports({ now: NOW + 2 * 60_000 });
        expect(second.rated).toBe(1);
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 900 }));
        expect(mockRecordCompetitiveResult).toHaveBeenCalledTimes(1);
        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledTimes(1);
        expect(store.ratedMatches.get(900).ratedCount).toBe(1);
    });

    it('finishes a match an earlier run created but did not rate', async () => {
        addReport();
        store.ratedMatches.set(901, { Id: 901, MatchCode: 'recharged:7', SeasonId: 4, Status: 'active', MatchNumber: 150 });
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary.rated).toBe(1);
        expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({ ratedMatchId: 901, seasonId: 4 }));
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 901 }));
    });

    it('never rates a match again that staff rolled back', async () => {
        addReport();
        store.ratedMatches.set(902, { Id: 902, MatchCode: 'recharged:7', SeasonId: 4, Status: 'rolled_back', MatchNumber: 151 });
        await load().processPendingRechargedReports({ now: NOW });

        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 902 }));
    });

    it('rejects the report of a match the season finalization cancelled', async () => {
        addReport();
        store.ratedMatches.set(903, { Id: 903, MatchCode: 'recharged:7', SeasonId: 4, Status: 'cancelled', MatchNumber: 152 });
        await load().processPendingRechargedReports({ now: NOW });

        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
    });

    it('rejects the report when the season is finalized between the match creation and its rating', async () => {
        addReport();
        mockRatedMatchDao.createMatchWithDetails.mockImplementationOnce(async ({ matchCode, seasonId }) => {
            const match = { Id: 904, MatchCode: matchCode, SeasonId: seasonId, Status: 'cancelled', MatchNumber: 153 };
            store.ratedMatches.set(match.Id, match);
            return { id: 904, matchNumber: 153, seasonMatchNumber: 1, seasonId, status: 'creating', existing: false };
        });
        const summary = await load().processPendingRechargedReports({ now: NOW });

        expect(summary.rejected).toBe(1);
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
    });

    it('holds back a failing report, retries it after the backoff, and logs it to staff once', async () => {
        addReport();
        addReport({ Id: 8, ExternalMatchId: 'wfc-2026-12-03-000008', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 60_000) });
        const createMatch = mockRatedMatchDao.createMatchWithDetails.getMockImplementation();
        let failuresLeft = 2;
        mockRatedMatchDao.createMatchWithDetails.mockImplementation(async input => {
            if (input.matchCode === 'recharged:7' && failuresLeft > 0) {
                failuresLeft -= 1;
                throw new Error('Conversion failed');
            }
            return createMatch(input);
        });
        const onReportFailed = jest.fn();
        const reports = load();

        const first = await reports.processPendingRechargedReports({ now: NOW, onReportFailed });
        expect(first).toEqual({ rated: 1, rejected: 0, waiting: 0, failed: 1, deferred: 0 });
        expect(store.reports.get(8).Status).toBe('rated');
        expect(onReportFailed).toHaveBeenCalledTimes(1);
        expect(onReportFailed).toHaveBeenCalledWith(expect.objectContaining({ Id: 7 }), expect.any(Error));

        const held = await reports.processPendingRechargedReports({ now: NOW + 30_000, onReportFailed });
        expect(held).toEqual({ rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 1 });

        const retried = await reports.processPendingRechargedReports({ now: NOW + 61_000, onReportFailed });
        expect(retried.failed).toBe(1);
        expect(onReportFailed).toHaveBeenCalledTimes(1);

        const fourMinutesLater = await reports.processPendingRechargedReports({ now: NOW + 61_000 + 4 * 60_000, onReportFailed });
        expect(fourMinutesLater.deferred).toBe(1);

        const recovered = await reports.processPendingRechargedReports({ now: NOW + 61_000 + 5 * 60_000, onReportFailed });
        expect(recovered.rated).toBe(1);
        expect(store.reports.get(7).Status).toBe('rated');
    });

    it('ends the run on a lost database connection so the tick reports the outage', async () => {
        addReport();
        const lost = Object.assign(new Error('Failed to connect to mssql:1433'), { name: 'ConnectionError', code: 'ESOCKET' });
        mockReportDao.getSeasonAt.mockRejectedValueOnce(lost);

        await expect(load().processPendingRechargedReports({ now: NOW })).rejects.toBe(lost);
        expect(store.reports.get(7).Status).toBe('pending');
    });

    it('does nothing while RECHARGED_REPORTS_ENABLED is off', async () => {
        process.env.RECHARGED_REPORTS_ENABLED = 'false';
        addReport();

        await expect(load().processPendingRechargedReports({ now: NOW })).resolves.toBeNull();
        expect(mockReportDao.getPendingRechargedReports).not.toHaveBeenCalled();
    });

    it('rates each report once, however often the run repeats', async () => {
        for (let id = 1; id <= 5; id += 1) {
            addReport({ Id: id, ExternalMatchId: `wfc-${id}`, PlayedAtUtc: new Date(PLAYED_AT.getTime() + id * 1000), Player1Score: id % 2 ? 1 : 0, Player2Score: id % 2 ? 0 : 1 });
        }
        const reports = load();
        for (let run = 0; run < 3; run += 1) {
            await reports.processPendingRechargedReports({ now: NOW + run * 60_000 });
        }

        expect(mockRecordCompetitiveResult).toHaveBeenCalledTimes(5);
        expect([...store.reports.values()].map(report => report.Status)).toEqual(['rated', 'rated', 'rated', 'rated', 'rated']);
        expect(new Set([...store.reports.values()].map(report => report.RatedMatchId)).size).toBe(5);
        expect(mockRecordCompetitiveResult.mock.calls.map(([call]) => call.matchCode)).toEqual([
            'recharged:1', 'recharged:2', 'recharged:3', 'recharged:4', 'recharged:5'
        ]);
    });
});

describe('the fast loop', () => {
    it('rates new reports at once, oldest played first, and moves its floor up behind the newest id', async () => {
        addReport({ Id: 41, ExternalMatchId: 'wfc-41', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 2000) });
        addReport({ Id: 42, ExternalMatchId: 'wfc-42', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 1000) });
        addReport({ Id: 300, ExternalMatchId: 'wfc-300', Status: 'rated' });
        const reports = load();

        const summary = await reports.processNewRechargedReports({ now: NOW });
        expect(summary.rated).toBe(2);
        expect(mockReportDao.getNewRechargedReports).toHaveBeenLastCalledWith({ afterId: 0, limit: reports.REPORTS_PER_RUN });
        expect(mockRecordCompetitiveResult.mock.calls.map(([call]) => call.matchCode)).toEqual(['recharged:42', 'recharged:41']);

        await reports.processNewRechargedReports({ now: NOW });
        expect(mockReportDao.getNewRechargedReports).toHaveBeenLastCalledWith({ afterId: 300 - reports.FAST_LOOK_BEHIND_IDS, limit: reports.REPORTS_PER_RUN });
        expect(mockRecordCompetitiveResult).toHaveBeenCalledTimes(2);
    });

    it('leaves a report without both profiles to the minute tick', async () => {
        addReport({ Player2Id: null });
        const summary = await load().processNewRechargedReports({ now: NOW });

        expect(summary).toEqual({ rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 });
        expect(store.reports.get(7).Status).toBe('pending');
    });

    it('skips its beat while the minute tick holds the lock, and runs on the next one', async () => {
        addReport();
        const reports = load();
        let releaseTick;
        const tickWork = reports.runRechargedExclusive(() => new Promise(resolve => { releaseTick = resolve; }));
        expect(reports.isRechargedExclusiveBusy()).toBe(true);

        await reports.__runFastLoopOnceForTests();
        expect(mockReportDao.getNewRechargedReports).not.toHaveBeenCalled();

        releaseTick();
        await tickWork;
        expect(reports.isRechargedExclusiveBusy()).toBe(false);
        await reports.__runFastLoopOnceForTests();
        expect(store.reports.get(7).Status).toBe('rated');
        reports.__resetForTests();
    });

    it('runs the tick\'s work only after a fast run in progress has finished', async () => {
        const reports = load();
        const order = [];
        let releaseFast;
        const fast = reports.runRechargedExclusive(async () => {
            order.push('fast:start');
            await new Promise(resolve => { releaseFast = resolve; });
            order.push('fast:end');
        });
        const tick = reports.runRechargedExclusive(async () => { order.push('tick'); });
        await Promise.resolve();
        releaseFast();
        await Promise.all([fast, tick]);

        expect(order).toEqual(['fast:start', 'fast:end', 'tick']);
        expect(reports.isRechargedExclusiveBusy()).toBe(false);
    });

    it('beats about once a second once started, and stops', async () => {
        jest.useFakeTimers();
        try {
            addReport();
            const reports = load();
            expect(reports.startRechargedReportLoop({ client: { id: 'client' } })).toBe(true);
            expect(reports.startRechargedReportLoop({})).toBe(false);

            await jest.advanceTimersByTimeAsync(reports.FAST_INTERVAL_MS);
            expect(store.reports.get(7).Status).toBe('rated');
            expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({ client: { id: 'client' } }));

            await jest.advanceTimersByTimeAsync(3 * reports.FAST_INTERVAL_MS);
            const looks = mockReportDao.getNewRechargedReports.mock.calls.length;
            expect(looks).toBe(4);

            reports.stopRechargedReportLoop();
            await jest.advanceTimersByTimeAsync(5 * reports.FAST_INTERVAL_MS);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(looks);
        } finally {
            jest.useRealTimers();
        }
    });

    it('does not start while RECHARGED_REPORTS_ENABLED is off', () => {
        process.env.RECHARGED_REPORTS_ENABLED = 'false';
        expect(load().startRechargedReportLoop({})).toBe(false);
    });

    it('waits longer after a failed look and reports the first failure of a streak only', async () => {
        jest.useFakeTimers();
        try {
            const lost = Object.assign(new Error('Failed to connect to mssql:1433'), { name: 'ConnectionError', code: 'ESOCKET' });
            mockReportDao.getNewRechargedReports.mockRejectedValue(lost);
            const onRunFailed = jest.fn();
            const reports = load();
            reports.startRechargedReportLoop({ onRunFailed });

            await jest.advanceTimersByTimeAsync(reports.FAST_INTERVAL_MS);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(1);
            expect(onRunFailed).toHaveBeenCalledWith(lost);

            await jest.advanceTimersByTimeAsync(4_000);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(1_000);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(2);
            expect(onRunFailed).toHaveBeenCalledTimes(1);

            mockReportDao.getNewRechargedReports.mockResolvedValue({ maxId: 0, reports: [] });
            await jest.advanceTimersByTimeAsync(15_000);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(3);
            await jest.advanceTimersByTimeAsync(reports.FAST_INTERVAL_MS);
            expect(mockReportDao.getNewRechargedReports).toHaveBeenCalledTimes(4);
            reports.stopRechargedReportLoop();
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('Recharged report rules', () => {
    it('names a match after its report id, within RatedMatch.MatchCode\'s 24 characters', () => {
        const { buildRechargedMatchCode } = load();
        expect(buildRechargedMatchCode(7)).toBe('recharged:7');
        expect(buildRechargedMatchCode(2147483647).length).toBeLessThanOrEqual(24);
    });

    it('reads the season states', () => {
        const { getSeasonVerdict } = load();
        expect(getSeasonVerdict({ LifecycleStatus: 'active' })).toBe('open');
        expect(getSeasonVerdict({ LifecycleStatus: 'ending' })).toBe('open');
        expect(getSeasonVerdict({ LifecycleStatus: 'scheduled', IsCompleted: false })).toBe('waiting');
        expect(getSeasonVerdict({ LifecycleStatus: 'completed', IsCompleted: true })).toBe('closed');
        expect(getSeasonVerdict(null)).toBe('closed');
    });

    it('is on unless RECHARGED_REPORTS_ENABLED switches it off', () => {
        const { isRechargedReportsEnabled } = load();
        expect(isRechargedReportsEnabled({})).toBe(true);
        expect(isRechargedReportsEnabled({ RECHARGED_REPORTS_ENABLED: 'true' })).toBe(true);
        for (const off of ['false', '0', 'off', 'no', ' FALSE ']) {
            expect(isRechargedReportsEnabled({ RECHARGED_REPORTS_ENABLED: off })).toBe(false);
        }
    });
});
