// The rated queue's tick rates the Recharged reports right after the season transitions, so a report is
// rated into the season it was played in and no season is finalized while one is being rated; a report
// that fails is logged once, a failed run like any other background job.
const mockCalls = [];
const mockProcessPendingRechargedReports = jest.fn(async () => {
    mockCalls.push('recharged');
    return { rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 };
});
const mockLogRatedError = jest.fn();

jest.mock('../../src/db/sqlClient', () => ({
    executeQuery: jest.fn(async () => ({ recordset: [] })),
    isTransientDbError: () => false
}));

jest.mock('../../src/services/competitiveRating', () => ({
    recordCompetitiveResult: jest.fn(),
    getPlayerRating: jest.fn(async () => null),
    getPlayerRatingForSeason: jest.fn(async () => null),
    getActiveSeason: jest.fn(async () => null),
    getDefaultCompetitiveRating: jest.fn(async () => 500),
    getSeasonQueueAvailability: jest.fn(async () => ({ canQueue: false, status: 'unavailable' })),
    recoverPendingCompetitiveWhrSync: jest.fn(async () => {
        mockCalls.push('whr-sync');
        return [];
    }),
    beginDueSeasonEnding: jest.fn(async () => {
        mockCalls.push('season-ending');
        return null;
    }),
    finalizeDueEndingSeason: jest.fn(async () => {
        mockCalls.push('season-finalize');
        return null;
    }),
    activateDueSeason: jest.fn(async () => {
        mockCalls.push('season-activate');
        return null;
    })
}));

jest.mock('../../src/services/competitiveWhrRunner', () => ({
    runPendingCompetitiveWhrRunner: jest.fn(async () => ({ games: [] }))
}));

jest.mock('../../src/db/daos/ratedMatchDao', () => jest.fn().mockImplementation(() => ({
    getPendingCompletedThreadFinalizations: jest.fn(async () => []),
    markThreadFinalizationSucceeded: jest.fn(async () => {}),
    markThreadFinalizationFailed: jest.fn(async () => {}),
    cancelMatch: jest.fn(async () => {})
})));

jest.mock('../../src/services/rechargedReports', () => ({
    processPendingRechargedReports: (...args) => mockProcessPendingRechargedReports(...args)
}));

jest.mock('../../src/services/competitiveRatedQueue/runtimeLogger', () => {
    const actual = jest.requireActual('../../src/services/competitiveRatedQueue/runtimeLogger');
    return {
        ...actual,
        logRatedError: (...args) => mockLogRatedError(...args)
    };
});

const competitiveRatedQueue = require('../../src/services/competitiveRatedQueue');
const { CONFIG } = require('../../src/services/competitiveRatedQueue/constants');

describe('the rated queue tick and the Recharged reports', () => {
    const client = {
        channels: { fetch: jest.fn(async () => null) },
        guilds: { fetch: jest.fn(async () => null) }
    };
    let panelChannels;

    beforeEach(() => {
        mockCalls.length = 0;
        jest.clearAllMocks();
        // No panels: the tick's panel work is not what this test is about.
        panelChannels = CONFIG.PANEL_CHANNELS.splice(0, CONFIG.PANEL_CHANNELS.length);
    });

    afterEach(() => {
        CONFIG.PANEL_CHANNELS.push(...panelChannels);
        competitiveRatedQueue.__resetState();
    });

    it('rates the reports after the season transitions and before the WHR recovery', async () => {
        await competitiveRatedQueue.__tickForTests(client);

        expect(mockCalls).toEqual(['season-ending', 'season-finalize', 'season-activate', 'recharged', 'whr-sync']);
        expect(mockProcessPendingRechargedReports).toHaveBeenCalledWith(expect.objectContaining({
            client,
            onReportFailed: expect.any(Function)
        }));
    });

    it('logs a failing report once to staff with its ids', async () => {
        await competitiveRatedQueue.__tickForTests(client);
        const { onReportFailed } = mockProcessPendingRechargedReports.mock.calls[0][0];
        const error = new Error('Conversion failed');

        onReportFailed({ Id: 7, ExternalMatchId: 'wfc-2026-12-03-000007' }, error);

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'recharged.report_failed', error, {
            report: 7,
            matchId: 'wfc-2026-12-03-000007'
        });
    });

    it('logs a failed run like any other background job and still finishes the tick', async () => {
        const error = new Error('Invalid column name');
        mockProcessPendingRechargedReports.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__tickForTests(client);

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'recharged.reports_failed', error);
        expect(mockCalls).toContain('whr-sync');
    });
});
