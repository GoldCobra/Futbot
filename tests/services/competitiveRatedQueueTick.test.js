// The rated queue's tick: the season transitions, then the rank roles the website asked for when it rated Recharged
// reports (CompetitiveRankRoleSync), detached, then the rest of the tick; the start-up does the same once. Both run in
// one line, and a tick never waits for a rank role run. A failed step is logged like any other background job and the
// tick goes on.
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
    recoverPendingCompetitiveWhrSync: jest.fn(async () => {
        mockCalls.push('whr-sync');
        return [];
    }),
    processRankRoleSyncs: jest.fn(async () => {
        mockCalls.push('rank-roles');
        return { handled: 0, dropped: 0 };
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

describe('the rated queue tick', () => {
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

    const settle = () => competitiveRatedQueue.__seasonWorkForTests();

    it('runs the season transitions first, then the requested rank roles detached from the rest of the tick', async () => {
        await competitiveRatedQueue.__tickForTests(client);
        await settle();

        expect(mockCalls.slice(0, 3)).toEqual(['season-ending', 'season-finalize', 'season-activate']);
        expect(mockCalls).toEqual(expect.arrayContaining(['rank-roles', 'whr-sync']));
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        expect(processRankRoleSyncs).toHaveBeenCalledWith(client, CONSTANTS.GUILD_ID);
    });

    it('never waits for Discord: a slow rank role run does not hold up the tick', async () => {
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        let finish;
        processRankRoleSyncs.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));

        await competitiveRatedQueue.__tickForTests(client);

        expect(mockCalls).toContain('whr-sync');
        finish({ handled: 0, dropped: 0 });
        await settle();
    });

    it('a tick during a rank role run does not wait for it: its season transitions follow that run, once', async () => {
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        let finish;
        processRankRoleSyncs.mockImplementationOnce(() => new Promise(resolve => {
            mockCalls.push('rank-roles:start');
            finish = () => { mockCalls.push('rank-roles:end'); resolve({ handled: 1, dropped: 0, failed: 0 }); };
        }));

        await competitiveRatedQueue.__tickForTests(client);
        mockCalls.length = 0;
        await competitiveRatedQueue.__tickForTests(client);
        expect(mockCalls).toContain('whr-sync');
        expect(mockCalls).not.toContain('season-ending');
        await competitiveRatedQueue.__tickForTests(client);
        finish();
        await settle();

        expect(mockCalls.indexOf('rank-roles:end')).toBeLessThan(mockCalls.indexOf('season-ending'));
        expect(mockCalls.filter(call => call === 'season-ending')).toHaveLength(1);
        expect(mockCalls.filter(call => call === 'rank-roles')).toHaveLength(1);
    });

    it('logs failed season transitions and still finishes the tick', async () => {
        const { beginDueSeasonEnding } = require('../../src/services/competitiveRating');
        const error = new Error('Invalid column name');
        beginDueSeasonEnding.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__tickForTests(client);
        await settle();

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'season.transition_failed', error);
        expect(mockCalls).toEqual(expect.arrayContaining(['rank-roles', 'whr-sync']));
    });

    it('logs a failed rank role run', async () => {
        const { processRankRoleSyncs } = require('../../src/services/competitiveRating');
        const error = new Error('Invalid object name');
        processRankRoleSyncs.mockRejectedValueOnce(error);

        await competitiveRatedQueue.__tickForTests(client);
        await settle();

        expect(mockLogRatedError).toHaveBeenCalledWith(client, { all: true }, 'rank_roles.sync_failed', error);
        expect(mockCalls).toContain('whr-sync');
    });

    it('runs the season transitions and the requested rank roles once at start-up', async () => {
        // The start-up log cleanup finds no log threads in this client; that is not what this test is about.
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await competitiveRatedQueue.ensureCompetitiveRatedQueue(client);
        await settle();

        expect(mockCalls.slice(0, 4)).toEqual(['season-ending', 'season-finalize', 'season-activate', 'rank-roles']);
        await competitiveRatedQueue.stopCompetitiveRatedQueue();
        jest.restoreAllMocks();
    });
});
