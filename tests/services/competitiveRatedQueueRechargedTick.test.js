// The rated queue and the Recharged reports: the tick runs its season transitions and the pending reports
// under the reports' lock (the fast loop never runs beside them, so no season is finalized under a report);
// the queue starts the fast loop once its start-up recovery is done and stops it on shutdown. A report that
// fails is logged once, a failed run like any other background job.
const mockCalls = [];
const mockProcessPendingRechargedReports = jest.fn(async () => {
    mockCalls.push('recharged');
    return { rated: 0, rejected: 0, waiting: 0, failed: 0, deferred: 0 };
});
const mockRunRechargedExclusive = jest.fn(async work => {
    mockCalls.push('lock:start');
    try {
        return await work();
    } finally {
        mockCalls.push('lock:end');
    }
});
const mockStartRechargedReportLoop = jest.fn(() => true);
const mockStopRechargedReportLoop = jest.fn();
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
    processPendingRechargedReports: (...args) => mockProcessPendingRechargedReports(...args),
    runRechargedExclusive: (...args) => mockRunRechargedExclusive(...args),
    startRechargedReportLoop: (...args) => mockStartRechargedReportLoop(...args),
    stopRechargedReportLoop: (...args) => mockStopRechargedReportLoop(...args)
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

    it('runs the season transitions and the pending reports under the reports\' lock, before the WHR recovery', async () => {
        await competitiveRatedQueue.__tickForTests(client);

        expect(mockCalls).toEqual([
            'lock:start', 'season-ending', 'season-finalize', 'season-activate', 'recharged', 'lock:end', 'whr-sync'
        ]);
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
        expect(mockCalls).toContain('lock:end');
        expect(mockCalls).toContain('whr-sync');
    });

    it('starts the fast loop after the start-up recovery and stops it on shutdown', async () => {
        // The start-up log cleanup finds no log threads in this client; that is not what this test is about.
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await competitiveRatedQueue.ensureCompetitiveRatedQueue(client);

        expect(mockStartRechargedReportLoop).toHaveBeenCalledTimes(1);
        const options = mockStartRechargedReportLoop.mock.calls[0][0];
        expect(options).toEqual({
            client,
            onReportFailed: expect.any(Function),
            onRunFailed: expect.any(Function)
        });
        // The start-up season transitions ran before the loop started.
        expect(mockCalls.indexOf('season-activate')).toBeGreaterThanOrEqual(0);

        const error = new Error('Invalid object name');
        options.onRunFailed(error);
        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'recharged.fast_loop_failed', error);

        await competitiveRatedQueue.stopCompetitiveRatedQueue();
        expect(mockStopRechargedReportLoop).toHaveBeenCalled();
        jest.restoreAllMocks();
    });
});
