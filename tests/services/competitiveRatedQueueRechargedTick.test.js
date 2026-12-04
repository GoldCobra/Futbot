// The rated queue and the Recharged reports: the tick runs its season transitions under the reports' lock
// (the reports' loop never rates beside them, so no season is finalized under a report) and rates nothing
// itself; the queue starts the loop once its start-up recovery is done and stops it on shutdown. A report
// that fails is logged once, a failed run like any other background job.
const mockCalls = [];
const mockRunRechargedExclusive = jest.fn(async work => {
    mockCalls.push('lock:start');
    try {
        return await work();
    } finally {
        mockCalls.push('lock:end');
    }
});
const mockStartRechargedReportLoop = jest.fn(() => {
    mockCalls.push('loop:start');
    return true;
});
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

    it('runs the season transitions under the reports\' lock and rates no report itself', async () => {
        await competitiveRatedQueue.__tickForTests(client);

        expect(mockCalls).toEqual(['lock:start', 'season-ending', 'season-finalize', 'season-activate', 'lock:end', 'whr-sync']);
        expect(mockRunRechargedExclusive).toHaveBeenCalledTimes(1);
    });

    it('logs failed season transitions under the lock and still finishes the tick', async () => {
        const { beginDueSeasonEnding } = require('../../src/services/competitiveRating');
        const error = new Error('Invalid column name');
        beginDueSeasonEnding.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__tickForTests(client);

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'season.transition_failed', error);
        expect(mockCalls).toContain('lock:end');
        expect(mockCalls).toContain('whr-sync');
    });

    it('starts the reports\' loop right after the start-up season transitions and stops it on shutdown', async () => {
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
        // The start-up season transitions ran under the lock, and the loop started right after them.
        expect(mockCalls.slice(0, 6)).toEqual(['lock:start', 'season-ending', 'season-finalize', 'season-activate', 'lock:end', 'loop:start']);

        const error = new Error('Invalid object name');
        options.onRunFailed(error);
        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'recharged.reports_failed', error);

        const reportError = new Error('Conversion failed');
        options.onReportFailed({ Id: 7, ExternalMatchId: 'wfc-2026-12-03-000007' }, reportError);
        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'recharged.report_failed', reportError, {
            report: 7,
            matchId: 'wfc-2026-12-03-000007'
        });

        await competitiveRatedQueue.stopCompetitiveRatedQueue();
        expect(mockStopRechargedReportLoop).toHaveBeenCalled();
        jest.restoreAllMocks();
    });

    it('shuts down within five seconds even while a Recharged report is still being rated', async () => {
        jest.useFakeTimers();
        try {
            mockStopRechargedReportLoop.mockReturnValueOnce(new Promise(() => {}));
            let stopped = false;
            const stopping = competitiveRatedQueue.stopCompetitiveRatedQueue().then(() => { stopped = true; });
            await jest.advanceTimersByTimeAsync(4_999);
            expect(stopped).toBe(false);
            await jest.advanceTimersByTimeAsync(1);
            await stopping;
            expect(stopped).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });
});
