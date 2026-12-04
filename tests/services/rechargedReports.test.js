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
        const summary = await load().rateRechargedReports({ client, now: NOW });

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
            guildId: '268737069939949569'
        }));
        // Completed at the rating time, so a rebuild replays matches in the order they were rated.
        expect(rating.completedAtUtc).toBeUndefined();
        // Like a queue match, the legacy mirror and WHR follow from the rating itself.
        expect(rating.skipWhrSync).toBeUndefined();
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 900 }));
    });

    it('gives the series to player 2 when player 2 won more games', async () => {
        addReport({ Player1Score: 0, Player2Score: 1 });
        await load().rateRechargedReports({ now: NOW });

        expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({
            winnerTeamNumber: 2,
            team1Score: 0,
            team2Score: 1
        }));
    });

    it('takes the games each player won as the series score', async () => {
        addReport({ Player1Score: 1, Player2Score: 2 });
        await load().rateRechargedReports({ now: NOW });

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
        const summary = await load().rateRechargedReports({ now: NOW });

        expect(summary.rated).toBe(1);
        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledWith(expect.objectContaining({ seasonId: 4 }));
    });

    it('rejects a report played in a finalized season, without rating it', async () => {
        store.season = SEASONS.dusk;
        addReport({ PlayedAtUtc: new Date('2026-11-29T17:45:12Z'), Player1Score: 2, Player2Score: 0 });
        const summary = await load().rateRechargedReports({ now: NOW });

        expect(summary).toEqual({ rated: 0, rejected: 1, waiting: 0, failed: 0, deferred: 0 });
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('rejects a report played between two seasons', async () => {
        store.season = null;
        addReport();
        await load().rateRechargedReports({ now: NOW });

        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'season_closed' }));
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('leaves a report pending while its season has started but is not activated yet', async () => {
        store.season = { Id: 5, LifecycleStatus: 'scheduled', IsActive: false, IsCompleted: false };
        addReport();
        const summary = await load().rateRechargedReports({ now: NOW });

        expect(summary).toEqual({ rated: 0, rejected: 0, waiting: 1, failed: 0, deferred: 0 });
        expect(store.reports.get(7).Status).toBe('pending');
        expect(mockReportDao.markRejected).not.toHaveBeenCalled();
        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
    });

    it('looks at a waiting report again after 15 seconds and logs it once', async () => {
        store.season = { Id: 5, LifecycleStatus: 'scheduled', IsActive: false, IsCompleted: false };
        addReport();
        const reports = load();

        await reports.rateRechargedReports({ now: NOW });
        expect(await reports.rateRechargedReports({ now: NOW + 14_000 })).toEqual({ rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 1 });
        expect(mockReportDao.getSeasonAt).toHaveBeenCalledTimes(1);

        await reports.rateRechargedReports({ now: NOW + 15_000 });
        expect(mockReportDao.getSeasonAt).toHaveBeenCalledTimes(2);
        const waitLines = console.log.mock.calls.filter(([line]) => String(line).includes('waits'));
        expect(waitLines).toHaveLength(1);

        store.season = SEASONS.chill;
        await reports.rateRechargedReports({ now: NOW + 30_000 });
        expect(store.reports.get(7).Status).toBe('rated');
    });

    it('rejects a report whose player still has no profile after the grace period', async () => {
        addReport({ Player2Id: null, ReceivedAtUtc: new Date(NOW - 25 * 60 * 60_000) });
        const summary = await load().rateRechargedReports({ now: NOW });

        expect(summary.rejected).toBe(1);
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rejected', RejectReason: 'player_not_found' }));
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
    });

    it('asks for the reports of one run plus those held back, with the 24-hour profile grace', async () => {
        const reports = load();
        await reports.rateRechargedReports({ now: NOW });

        expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledWith({
            limit: reports.REPORTS_PER_RUN,
            missingProfileGraceMinutes: 24 * 60
        });
    });

    it('never rates a report twice when a run stops after the rating, before the report is closed', async () => {
        addReport();
        mockReportDao.markRated.mockRejectedValueOnce(new Error('Request timed out'));
        const reports = load();

        const first = await reports.rateRechargedReports({ now: NOW });
        expect(first.failed).toBe(1);
        expect(store.reports.get(7).Status).toBe('pending');
        expect(store.ratedMatches.get(900)).toEqual(expect.objectContaining({ Status: 'completed', ratedCount: 1 }));

        const second = await reports.rateRechargedReports({ now: NOW + 2 * 60_000 });
        expect(second.rated).toBe(1);
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 900 }));
        expect(mockRecordCompetitiveResult).toHaveBeenCalledTimes(1);
        expect(mockRatedMatchDao.createMatchWithDetails).toHaveBeenCalledTimes(1);
        expect(store.ratedMatches.get(900).ratedCount).toBe(1);
    });

    it('finishes a match an earlier run created but did not rate', async () => {
        addReport();
        store.ratedMatches.set(901, { Id: 901, MatchCode: 'recharged:7', SeasonId: 4, Status: 'active', MatchNumber: 150 });
        const summary = await load().rateRechargedReports({ now: NOW });

        expect(summary.rated).toBe(1);
        expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({ ratedMatchId: 901, seasonId: 4 }));
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 901 }));
    });

    it('never rates a match again that staff rolled back', async () => {
        addReport();
        store.ratedMatches.set(902, { Id: 902, MatchCode: 'recharged:7', SeasonId: 4, Status: 'rolled_back', MatchNumber: 151 });
        await load().rateRechargedReports({ now: NOW });

        expect(mockRecordCompetitiveResult).not.toHaveBeenCalled();
        expect(mockRatedMatchDao.createMatchWithDetails).not.toHaveBeenCalled();
        expect(store.reports.get(7)).toEqual(expect.objectContaining({ Status: 'rated', RatedMatchId: 902 }));
    });

    it('rejects the report of a match the season finalization cancelled', async () => {
        addReport();
        store.ratedMatches.set(903, { Id: 903, MatchCode: 'recharged:7', SeasonId: 4, Status: 'cancelled', MatchNumber: 152 });
        await load().rateRechargedReports({ now: NOW });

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
        const summary = await load().rateRechargedReports({ now: NOW });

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

        const first = await reports.rateRechargedReports({ now: NOW, onReportFailed });
        expect(first).toEqual({ rated: 1, rejected: 0, waiting: 0, failed: 1, deferred: 0 });
        expect(store.reports.get(8).Status).toBe('rated');
        expect(onReportFailed).toHaveBeenCalledTimes(1);
        expect(onReportFailed).toHaveBeenCalledWith(expect.objectContaining({ Id: 7 }), expect.any(Error));

        const held = await reports.rateRechargedReports({ now: NOW + 30_000, onReportFailed });
        expect(held).toEqual({ rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 1 });

        const retried = await reports.rateRechargedReports({ now: NOW + 61_000, onReportFailed });
        expect(retried.failed).toBe(1);
        expect(onReportFailed).toHaveBeenCalledTimes(1);

        const fourMinutesLater = await reports.rateRechargedReports({ now: NOW + 61_000 + 4 * 60_000, onReportFailed });
        expect(fourMinutesLater.deferred).toBe(1);

        const recovered = await reports.rateRechargedReports({ now: NOW + 61_000 + 5 * 60_000, onReportFailed });
        expect(recovered.rated).toBe(1);
        expect(store.reports.get(7).Status).toBe('rated');
    });

    it('ends the run on a lost database connection so the loop reports the outage', async () => {
        addReport();
        const lost = Object.assign(new Error('Failed to connect to mssql:1433'), { name: 'ConnectionError', code: 'ESOCKET' });
        mockReportDao.getSeasonAt.mockRejectedValueOnce(lost);

        await expect(load().rateRechargedReports({ now: NOW })).rejects.toBe(lost);
        expect(store.reports.get(7).Status).toBe('pending');
    });

    it('ends the run on a request timeout as well, instead of trying every further report', async () => {
        addReport();
        addReport({ Id: 8, ExternalMatchId: 'wfc-2026-12-03-000008', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 1000) });
        const timeout = Object.assign(new Error('Timeout: Request failed to complete in 30000ms'), { name: 'RequestError', code: 'ETIMEOUT' });
        mockReportDao.getSeasonAt.mockRejectedValueOnce(timeout);

        await expect(load().rateRechargedReports({ now: NOW })).rejects.toBe(timeout);
        expect(mockReportDao.getSeasonAt).toHaveBeenCalledTimes(1);
        expect(store.reports.get(8).Status).toBe('pending');
    });

    it('rates each report once, however often the run repeats', async () => {
        for (let id = 1; id <= 5; id += 1) {
            addReport({ Id: id, ExternalMatchId: `wfc-${id}`, PlayedAtUtc: new Date(PLAYED_AT.getTime() + id * 1000), Player1Score: id % 2 ? 1 : 0, Player2Score: id % 2 ? 0 : 1 });
        }
        const reports = load();
        for (let run = 0; run < 3; run += 1) {
            await reports.rateRechargedReports({ now: NOW + run * 60_000 });
        }

        expect(mockRecordCompetitiveResult).toHaveBeenCalledTimes(5);
        expect([...store.reports.values()].map(report => report.Status)).toEqual(['rated', 'rated', 'rated', 'rated', 'rated']);
        expect(new Set([...store.reports.values()].map(report => report.RatedMatchId)).size).toBe(5);
        expect(mockRecordCompetitiveResult.mock.calls.map(([call]) => call.matchCode)).toEqual([
            'recharged:1', 'recharged:2', 'recharged:3', 'recharged:4', 'recharged:5'
        ]);
    });
});

describe('the loop', () => {
    it('rates the pending reports at once when started, then about once a second, and stops', async () => {
        jest.useFakeTimers();
        try {
            addReport();
            const reports = load();
            expect(reports.startRechargedReportLoop({ client: { id: 'client' } })).toBe(true);
            expect(reports.startRechargedReportLoop({})).toBe(false);

            await jest.advanceTimersByTimeAsync(0);
            expect(store.reports.get(7).Status).toBe('rated');
            expect(mockRecordCompetitiveResult).toHaveBeenCalledWith(expect.objectContaining({ client: { id: 'client' } }));

            addReport({ Id: 8, ExternalMatchId: 'wfc-2026-12-03-000008' });
            await jest.advanceTimersByTimeAsync(reports.LOOP_INTERVAL_MS);
            expect(store.reports.get(8).Status).toBe('rated');
            const looks = mockReportDao.getPendingRechargedReports.mock.calls.length;
            expect(looks).toBe(2);

            await jest.advanceTimersByTimeAsync(3 * reports.LOOP_INTERVAL_MS);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(looks + 3);

            reports.stopRechargedReportLoop();
            await jest.advanceTimersByTimeAsync(5 * reports.LOOP_INTERVAL_MS);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(looks + 3);
        } finally {
            jest.useRealTimers();
        }
    });

    it('does not start while RECHARGED_REPORTS_ENABLED is off', () => {
        process.env.RECHARGED_REPORTS_ENABLED = 'false';
        expect(load().startRechargedReportLoop({})).toBe(false);
        expect(mockReportDao.getPendingRechargedReports).not.toHaveBeenCalled();
    });

    it('rates a report only after season transitions in progress have finished, and never beside them', async () => {
        jest.useFakeTimers();
        try {
            addReport();
            const reports = load();
            const order = [];
            let finishTransitions;
            const transitions = reports.runRechargedExclusive(async () => {
                order.push('transitions:start');
                await new Promise(resolve => { finishTransitions = resolve; });
                order.push('transitions:end');
            });
            const findMatch = mockReportDao.getRatedMatchByCode.getMockImplementation();
            mockReportDao.getRatedMatchByCode.mockImplementation(async matchCode => {
                order.push('rating');
                return findMatch(matchCode);
            });

            reports.startRechargedReportLoop({});
            await jest.advanceTimersByTimeAsync(5 * reports.LOOP_INTERVAL_MS);
            expect(order).toEqual(['transitions:start']);

            finishTransitions();
            await transitions;
            await jest.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['transitions:start', 'transitions:end', 'rating']);
            expect(store.reports.get(7).Status).toBe('rated');
            await reports.stopRechargedReportLoop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('lets the season transitions in between two reports of one run', async () => {
        addReport();
        addReport({ Id: 8, ExternalMatchId: 'wfc-2026-12-03-000008', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 1000) });
        const reports = load();
        const order = [];
        const findMatch = mockReportDao.getRatedMatchByCode.getMockImplementation();
        mockReportDao.getRatedMatchByCode.mockImplementation(async matchCode => {
            order.push(matchCode);
            if (matchCode === 'recharged:7') {
                reports.runRechargedExclusive(async () => { order.push('transitions'); });
            }
            return findMatch(matchCode);
        });

        await reports.rateRechargedReports({ now: NOW });
        expect(order).toEqual(['recharged:7', 'transitions', 'recharged:8']);
    });

    it('keeps one beat chain through a quick stop and start, and its stop waits for the run in progress', async () => {
        jest.useFakeTimers();
        try {
            const reports = load();
            let finishRun;
            mockReportDao.getPendingRechargedReports.mockImplementationOnce(() => new Promise(resolve => { finishRun = () => resolve([]); }));
            reports.startRechargedReportLoop({});
            await jest.advanceTimersByTimeAsync(0);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(1);

            let stopped = false;
            const stop = reports.stopRechargedReportLoop().then(() => { stopped = true; });
            await jest.advanceTimersByTimeAsync(0);
            expect(stopped).toBe(false);
            expect(reports.startRechargedReportLoop({})).toBe(true);
            finishRun();
            await stop;
            expect(stopped).toBe(true);

            await jest.advanceTimersByTimeAsync(3 * reports.LOOP_INTERVAL_MS);
            // The new start's first beat plus three more; the stopped run scheduled nothing.
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(1 + 1 + 3);
            await reports.stopRechargedReportLoop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('ends a run after its current report once the loop is stopped', async () => {
        jest.useFakeTimers();
        try {
            addReport();
            addReport({ Id: 8, ExternalMatchId: 'wfc-2026-12-03-000008', PlayedAtUtc: new Date(PLAYED_AT.getTime() + 1000) });
            const reports = load();
            let stop;
            const findMatch = mockReportDao.getRatedMatchByCode.getMockImplementation();
            mockReportDao.getRatedMatchByCode.mockImplementation(async matchCode => {
                if (matchCode === 'recharged:7') stop = reports.stopRechargedReportLoop();
                return findMatch(matchCode);
            });

            reports.startRechargedReportLoop({});
            await jest.advanceTimersByTimeAsync(0);
            await stop;
            expect(store.reports.get(7).Status).toBe('rated');
            expect(store.reports.get(8).Status).toBe('pending');
        } finally {
            jest.useRealTimers();
        }
    });

    it('waits longer after a failed run and reports the first failure of a streak only', async () => {
        jest.useFakeTimers();
        try {
            const lost = Object.assign(new Error('Failed to connect to mssql:1433'), { name: 'ConnectionError', code: 'ESOCKET' });
            mockReportDao.getPendingRechargedReports.mockRejectedValue(lost);
            const onRunFailed = jest.fn();
            const reports = load();
            reports.startRechargedReportLoop({ onRunFailed });

            await jest.advanceTimersByTimeAsync(0);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(1);
            expect(onRunFailed).toHaveBeenCalledWith(lost);

            await jest.advanceTimersByTimeAsync(4_000);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(1_000);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(2);
            expect(onRunFailed).toHaveBeenCalledTimes(1);

            mockReportDao.getPendingRechargedReports.mockResolvedValue([]);
            await jest.advanceTimersByTimeAsync(15_000);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(3);
            await jest.advanceTimersByTimeAsync(reports.LOOP_INTERVAL_MS);
            expect(mockReportDao.getPendingRechargedReports).toHaveBeenCalledTimes(4);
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
