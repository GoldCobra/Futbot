// The Discord side of the season steps the website's engine runs (its ADR 0020): its events in
// CompetitiveDiscordEvent, worked off in Id order and at most once each (taken by deleting them, then handled).
const mockEvents = [];
const mockTaken = [];
const mockLogs = [];

jest.mock('../../src/services/competitiveRating', () => ({
    getPendingDiscordEvents: jest.fn(async () => mockEvents.splice(0)),
    takeDiscordEvent: jest.fn(async id => {
        mockTaken.push(id);
        return id !== 999;
    }),
    clearAllCompetitiveRankRoles: jest.fn(async () => ({ members: 12, rolesRemoved: 14, failed: 1 }))
}));

jest.mock('../../src/services/competitiveRatedQueue/matchFlow', () => ({
    cancelMatch: jest.fn(async () => {}),
    postTerminalThreadNotice: jest.fn(async () => {}),
    renderMatchCancelledNoticeMessage: jest.fn(() => 'cancelled notice')
}));

jest.mock('../../src/services/competitiveRatedQueue/matchmaking', () => ({
    closeAllSearchesForSeasonEnd: jest.fn(async () => 3)
}));

jest.mock('../../src/services/competitiveRatedQueue/threadLifecycle', () => ({
    buildCancelledThreadSnapshotFromDb: jest.fn(row => ({ id: row.MatchCode, threadId: row.ThreadId, gameType: row.GameType })),
    finalizeThreadLifecycle: jest.fn(async () => {})
}));

jest.mock('../../src/services/competitiveRatedQueue/runtimeLogger', () => ({
    logRatedError: jest.fn((client, scope, event, error, details) => mockLogs.push(['error', event, error, details])),
    logRatedInfo: jest.fn((client, scope, event, details) => mockLogs.push(['info', event, details])),
    logRatedWarn: jest.fn((client, scope, event, details) => mockLogs.push(['warn', event, details]))
}));

const { processDiscordEvents } = require('../../src/services/competitiveRatedQueue/season');
const { state } = require('../../src/services/competitiveRatedQueue/state');
const competitiveRating = require('../../src/services/competitiveRating');
const matchFlow = require('../../src/services/competitiveRatedQueue/matchFlow');
const threadLifecycle = require('../../src/services/competitiveRatedQueue/threadLifecycle');
const { closeAllSearchesForSeasonEnd } = require('../../src/services/competitiveRatedQueue/matchmaking');

describe('the engine events of the season steps', () => {
    const thread = { id: '1500000000000000003' };
    const client = { channels: { fetch: jest.fn(async () => thread) } };

    beforeEach(() => {
        mockEvents.length = 0;
        mockTaken.length = 0;
        mockLogs.length = 0;
        jest.clearAllMocks();
        state.activeMatchesById.clear();
    });

    afterEach(() => {
        state.activeMatchesById.clear();
    });

    it('a season end closes every search and logs it as futbot did', async () => {
        mockEvents.push({ Id: 1, Kind: 'season_ending', SeasonId: 4, RatedMatchId: null, Detail: '{"season":4}' });

        expect(await processDiscordEvents(client)).toEqual({ handled: 1, failed: 0 });
        expect(closeAllSearchesForSeasonEnd).toHaveBeenCalledWith(client);
        expect(mockLogs).toEqual([['warn', 'season.ending_started', { season: 4, removedSearches: 3 }]]);
    });

    it('a cancelled match live here goes through the in-memory cancel funnel', async () => {
        const match = { id: 'q-501', ratedMatchId: 501, gameType: 'SMS' };
        state.activeMatchesById.set(match.id, match);
        mockEvents.push({ Id: 2, Kind: 'match_cancelled', SeasonId: 4, RatedMatchId: 501, Detail: '{"matchCode":"q-501"}' });

        await processDiscordEvents(client);

        expect(matchFlow.cancelMatch).toHaveBeenCalledWith(match, client, expect.objectContaining({
            cancelReason: null,
            source: 'season_end',
            logEvent: 'match.season_end_cancelled',
            logDetails: { reason: 'season_end_cancelled' }
        }));
        expect(threadLifecycle.finalizeThreadLifecycle).not.toHaveBeenCalled();
    });

    it('a cancelled match not live here gets its thread notices from the stored row', async () => {
        mockEvents.push({
            Id: 3,
            Kind: 'match_cancelled',
            SeasonId: 4,
            RatedMatchId: 502,
            Detail: JSON.stringify({
                matchCode: 'q-502',
                gameCode: 'MSBL',
                mode: '2v2',
                matchNumber: 41,
                seasonMatchNumber: 3,
                threadId: '1500000000000000003',
                threadUrl: 'https://discord.com/channels/1/502'
            })
        });

        await processDiscordEvents(client);

        expect(threadLifecycle.buildCancelledThreadSnapshotFromDb).toHaveBeenCalledWith({
            Id: 502,
            MatchCode: 'q-502',
            GameType: 'MSBL',
            ModeCode: '2v2',
            MatchNumber: 41,
            SeasonMatchNumber: 3,
            ThreadId: '1500000000000000003',
            ThreadUrl: 'https://discord.com/channels/1/502'
        });
        expect(matchFlow.postTerminalThreadNotice).toHaveBeenCalledTimes(2);
        expect(threadLifecycle.finalizeThreadLifecycle).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'q-502' }),
            client,
            expect.objectContaining({ result: 'cancelled', source: 'season_end_recovery' })
        );
        expect(matchFlow.cancelMatch).not.toHaveBeenCalled();
    });

    it('a cancelled match without a thread needs nothing in Discord', async () => {
        mockEvents.push({ Id: 4, Kind: 'match_cancelled', SeasonId: 4, RatedMatchId: 503, Detail: '{"threadId":null}' });

        expect(await processDiscordEvents(client)).toEqual({ handled: 1, failed: 0 });
        expect(matchFlow.postTerminalThreadNotice).not.toHaveBeenCalled();
    });

    it('the finalization and the activation are logged; the activation wipes every competitive rank role', async () => {
        mockEvents.push(
            { Id: 5, Kind: 'season_finalized', SeasonId: 4, RatedMatchId: null, Detail: '{"season":4,"cancelledMatches":2}' },
            { Id: 6, Kind: 'season_activated', SeasonId: 5, RatedMatchId: null, Detail: '{"season":5}' }
        );

        await processDiscordEvents(client);

        expect(competitiveRating.clearAllCompetitiveRankRoles).toHaveBeenCalledTimes(1);
        expect(mockLogs).toEqual([
            ['warn', 'season.finalized', { season: 4, cancelledMatches: 2 }],
            ['info', 'season.activated', { season: 5 }],
            ['warn', 'season.rank_roles_cleared', { season: 5, members: 12, roles: 14, failed: 1 }]
        ]);
    });

    it('a failed role wipe is logged; the season stays active', async () => {
        const error = new Error('Missing Access');
        competitiveRating.clearAllCompetitiveRankRoles.mockRejectedValueOnce(error);
        mockEvents.push({ Id: 7, Kind: 'season_activated', SeasonId: 5, RatedMatchId: null, Detail: null });

        expect(await processDiscordEvents(client)).toEqual({ handled: 1, failed: 0 });
        expect(mockLogs).toContainEqual(['error', 'season.rank_roles_clear_failed', error, undefined]);
    });

    it('the jobs\' log lines reach the rated log threads under their own event names', async () => {
        mockEvents.push(
            {
                Id: 8,
                Kind: 'log_info',
                SeasonId: null,
                RatedMatchId: null,
                Detail: '{"event":"whr.recalc_complete","details":{"games":"unchanged","legacyStats":"2:1v1=2:2v2=0","tstRows":0}}'
            },
            {
                Id: 9,
                Kind: 'log_error',
                SeasonId: null,
                RatedMatchId: null,
                Detail: '{"event":"whr.runner_recovery_failed","error":"WHR recalculation failed for game type 1 (1: boom)"}'
            }
        );

        await processDiscordEvents(client);

        expect(mockLogs).toEqual([
            ['info', 'whr.recalc_complete', { games: 'unchanged', legacyStats: '2:1v1=2:2v2=0', tstRows: 0 }],
            ['error', 'whr.runner_recovery_failed', 'WHR recalculation failed for game type 1 (1: boom)', undefined]
        ]);
    });

    it('works the events off in their order, each once: one another run took is skipped, a failure does not stop the rest', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        closeAllSearchesForSeasonEnd.mockRejectedValueOnce(new Error('Discord down'));
        mockEvents.push(
            { Id: 10, Kind: 'season_ending', SeasonId: 4, RatedMatchId: null, Detail: null },
            { Id: 999, Kind: 'season_finalized', SeasonId: 4, RatedMatchId: null, Detail: null },
            { Id: 11, Kind: 'mystery', SeasonId: null, RatedMatchId: null, Detail: 'not json' },
            { Id: 12, Kind: 'season_finalized', SeasonId: 4, RatedMatchId: null, Detail: 'not json' }
        );

        expect(await processDiscordEvents(client)).toEqual({ handled: 2, failed: 1 });
        expect(mockTaken).toEqual([10, 999, 11, 12]);
        expect(mockLogs).toEqual([
            ['error', 'engine_event.failed', expect.objectContaining({ message: 'Discord down' }), { kind: 'season_ending', event: 10 }],
            ['warn', 'season.finalized', { season: 4, cancelledMatches: 0 }]
        ]);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Unknown engine event mystery'));
        console.warn.mockRestore();
    });
});
