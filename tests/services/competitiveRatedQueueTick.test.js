// The rated queue's engine loop and tick: the website's engine runs the season steps and leaves futbot's Discord work
// in CompetitiveDiscordEvent and CompetitiveRankRoleSync (its ADR 0020). One engine run works off the events, then the
// rank role requests; runs never overlap, and the tick never runs or waits for one. The start-up works the events off
// once before the panels. A failed step is logged like any other background job.
const mockCalls = [];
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
    clearAllCompetitiveRankRoles: jest.fn(async () => ({ members: 0, rolesRemoved: 0, failed: 0 })),
    processRankRoleSyncs: jest.fn(async () => {
        mockCalls.push('rank-roles');
        return { handled: 0, dropped: 0 };
    }),
    getPendingDiscordEvents: jest.fn(async () => {
        mockCalls.push('events');
        return [];
    }),
    takeDiscordEvent: jest.fn(async () => true)
}));

jest.mock('../../src/db/daos/ratedMatchDao', () => jest.fn().mockImplementation(() => ({
    getPendingCompletedThreadFinalizations: jest.fn(async () => {
        mockCalls.push('thread-finalizations');
        return [];
    }),
    markThreadFinalizationSucceeded: jest.fn(async () => {}),
    markThreadFinalizationFailed: jest.fn(async () => {}),
    cancelMatch: jest.fn(async () => {})
})));

jest.mock('../../src/services/competitiveRatedQueue/runtimeLogger', () => {
    const actual = jest.requireActual('../../src/services/competitiveRatedQueue/runtimeLogger');
    return {
        ...actual,
        logRatedError: (...args) => mockLogRatedError(...args)
    };
});

const competitiveRatedQueue = require('../../src/services/competitiveRatedQueue');
const { CONFIG } = require('../../src/services/competitiveRatedQueue/constants');
const CONSTANTS = require('../../src/utils/constants');

describe('the rated queue engine loop and tick', () => {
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

    it('an engine run works off the events first, then the requested rank roles', async () => {
        await competitiveRatedQueue.__runEngineWorkForTests(client);

        expect(mockCalls).toEqual(['events', 'rank-roles']);
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        expect(processRankRoleSyncs).toHaveBeenCalledWith(client, CONSTANTS.GUILD_ID);
    });

    it('the tick no longer runs the season steps or the rank roles', async () => {
        await competitiveRatedQueue.__tickForTests(client);

        expect(mockCalls).toContain('thread-finalizations');
        expect(mockCalls).not.toContain('events');
        expect(mockCalls).not.toContain('rank-roles');
    });

    it('runs never overlap: a run in flight is joined', async () => {
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        let finish;
        processRankRoleSyncs.mockImplementationOnce(() => new Promise(resolve => {
            mockCalls.push('rank-roles:start');
            finish = () => resolve({ handled: 0, dropped: 0 });
        }));

        const first = competitiveRatedQueue.__runEngineWorkForTests(client);
        const second = competitiveRatedQueue.__runEngineWorkForTests(client);
        await new Promise(resolve => setImmediate(resolve));
        finish();
        await Promise.all([first, second]);

        expect(mockCalls.filter(call => call === 'events')).toHaveLength(1);
        expect(mockCalls.filter(call => call === 'rank-roles:start')).toHaveLength(1);
    });

    it('logs failed events and still runs the rank roles', async () => {
        const { getPendingDiscordEvents } = require('../../src/services/competitiveRating');
        const error = new Error('Invalid object name');
        getPendingDiscordEvents.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__runEngineWorkForTests(client);

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'engine_events.failed', error);
        expect(mockCalls).toContain('rank-roles');
    });

    it('logs a failed rank role run', async () => {
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        const error = new Error('Invalid object name');
        processRankRoleSyncs.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__runEngineWorkForTests(client);

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'rank_roles.sync_failed', error);
    });

    it('the start-up works the events off once before the panels; the loop runs every 5 s', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
        // The start-up log cleanup finds no log threads in this client; that is not what this test is about.
        jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await competitiveRatedQueue.ensureCompetitiveRatedQueue(client);
            expect(mockCalls[0]).toBe('events');

            const before = mockCalls.filter(call => call === 'events').length;
            await jest.advanceTimersByTimeAsync(5_000);
            expect(mockCalls.filter(call => call === 'events').length).toBe(before + 1);
            await competitiveRatedQueue.stopCompetitiveRatedQueue();
        } finally {
            jest.useRealTimers();
            jest.restoreAllMocks();
        }
    });
});
