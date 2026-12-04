// futbot's competitive service on the website's rating engine (its ADR 0020): results and rollbacks go to the engine,
// the rank roles stay futbot's, and the mirror fallback and the season reads stay on the database until they move too.
const mockCompleteMatch = jest.fn();
const mockRollbackMatch = jest.fn();
const mockGetBestRank = jest.fn();
const mockGetSeasonQueueAvailability = jest.fn();
const mockSyncPendingCompletedMatches = jest.fn();

jest.mock('../../src/services/competitiveEngine', () => ({
    completeMatch: (...args) => mockCompleteMatch(...args),
    rollbackMatch: (...args) => mockRollbackMatch(...args),
    CompetitiveEngineUnavailableError: class extends Error {}
}));

jest.mock('../../src/db/daos/competitiveRatingDao', () => jest.fn().mockImplementation(() => ({
    getSeasonQueueAvailability: (...args) => mockGetSeasonQueueAvailability(...args),
    getBestCompletedOneVOneRank: (...args) => mockGetBestRank(...args),
    getAllRankThresholds: async () => []
})));

jest.mock('../../src/db/daos/competitiveWhrSyncDao', () => jest.fn().mockImplementation(() => ({
    syncPendingCompletedMatches: (...args) => mockSyncPendingCompletedMatches(...args)
})));

const {
    getSeasonQueueAvailability,
    recordCompetitiveResult,
    rollbackCompetitiveMatch,
    recoverPendingCompetitiveWhrSync
} = require('../../src/services/competitiveRating');

const CHANGES = [
    { playerId: 1, discordId: 'p1', teamNumber: 1, outcome: 'win', eloDelta: 50, eloAfter: 1050, rankAfter: 8 },
    { playerId: 2, discordId: 'p2', teamNumber: 2, outcome: 'loss', eloDelta: -50, eloAfter: 950, rankAfter: 7 }
];

const RESULT = {
    ratedMatchId: 77,
    matchCode: 'q-77',
    seasonId: 4,
    gameType: 2,
    mode: '1v1',
    winnerTeamNumber: 1,
    team1Score: 3,
    team2Score: 1,
    homeTeamNumber: 2,
    awayTeamNumber: 1,
    guildId: 'guild-1'
};

describe('competitiveRating on the rating engine', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockCompleteMatch.mockReset();
        mockRollbackMatch.mockReset();
        mockGetBestRank.mockReset();
        mockGetSeasonQueueAvailability.mockReset();
        mockSyncPendingCompletedMatches.mockReset();
        mockCompleteMatch.mockResolvedValue({ seasonId: 4, seasonName: 'Chill Season 2026', changes: CHANGES });
        mockGetBestRank.mockResolvedValue(8);
        mockSyncPendingCompletedMatches.mockResolvedValue([{ ratedMatchId: 77, syncStatus: 'synced' }]);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("hands a finished match to the engine and answers futbot's result shape", async () => {
        const result = await recordCompetitiveResult({ ...RESULT, client: null });
        expect(mockCompleteMatch).toHaveBeenCalledWith(77, {
            winnerTeamNumber: 1,
            team1Score: 3,
            team2Score: 1,
            homeTeamNumber: 2,
            awayTeamNumber: 1,
            seasonId: 4
        });
        expect(result).toEqual({ seasonName: 'Chill Season 2026', seasonId: 4, changes: CHANGES });
    });

    it('gives the 1v1 players their best rank role right after, without holding the answer up; 2v2 changes no role', async () => {
        const client = { guilds: { fetch: jest.fn() } };
        await recordCompetitiveResult({ ...RESULT, client });
        expect(mockGetBestRank).not.toHaveBeenCalled();
        await jest.runAllTimersAsync();
        expect(mockGetBestRank).toHaveBeenCalledWith(1, 4);
        expect(mockGetBestRank).toHaveBeenCalledWith(2, 4);

        mockGetBestRank.mockClear();
        await recordCompetitiveResult({ ...RESULT, mode: '2v2', client });
        await jest.runAllTimersAsync();
        expect(mockGetBestRank).not.toHaveBeenCalled();
    });

    it('lets an engine error through to the match flow, which decides pending or failure', async () => {
        const unavailable = Object.assign(new Error('engine down'), { code: 'EENGINE' });
        mockCompleteMatch.mockRejectedValue(unavailable);
        await expect(recordCompetitiveResult({ ...RESULT, client: null })).rejects.toBe(unavailable);
    });

    it('refuses a result without a rated match id instead of asking the engine', async () => {
        await expect(recordCompetitiveResult({ ...RESULT, ratedMatchId: null, client: null })).rejects.toThrow('RatedMatch not found for q-77');
        expect(mockCompleteMatch).not.toHaveBeenCalled();
    });

    it('rolls back through the engine; a missing match answers null; the 1v1 players get their roles again', async () => {
        mockRollbackMatch.mockResolvedValueOnce(null);
        await expect(rollbackCompetitiveMatch({ gameId: 2, mode: '1v1', matchNumber: 5, reason: 'wrong', rolledBackByDiscordId: 's' })).resolves.toBeNull();

        const summary = {
            mode: '1v1',
            seasonId: 4,
            currentRatings: [{ playerId: 1, discordId: 'p1' }, { playerId: 2, discordId: 'p2' }]
        };
        mockRollbackMatch.mockResolvedValueOnce(summary);
        const client = { guilds: { fetch: jest.fn() } };
        const result = await rollbackCompetitiveMatch({
            gameId: 2,
            mode: '1v1',
            matchNumber: 5,
            reason: 'wrong report',
            rolledBackByDiscordId: 'staff-1',
            client,
            guildId: 'guild-1'
        });
        expect(result).toBe(summary);
        expect(mockRollbackMatch).toHaveBeenLastCalledWith({
            gameId: 2,
            mode: '1v1',
            matchNumber: 5,
            reason: 'wrong report',
            rolledBackByDiscordId: 'staff-1'
        });
        await jest.runAllTimersAsync();
        expect(mockGetBestRank).toHaveBeenCalledWith(1, 4);
        expect(mockGetBestRank).toHaveBeenCalledWith(2, 4);
    });

    it('exposes DB-backed WHR/TST sync recovery for startup and tick retries', async () => {
        const result = await recoverPendingCompetitiveWhrSync();
        expect(mockSyncPendingCompletedMatches).toHaveBeenCalledTimes(1);
        expect(result).toEqual([{ ratedMatchId: 77, syncStatus: 'synced' }]);
    });

    it('keeps existing season availability answers unchanged', async () => {
        const availability = {
            canQueue: false,
            status: 'scheduled',
            season: { Id: 2, DisplayName: 'Burst Season 2026' },
            message: 'Season has not started yet. Rated matches open soon.'
        };
        mockGetSeasonQueueAvailability.mockResolvedValue(availability);
        await expect(getSeasonQueueAvailability()).resolves.toEqual(availability);
    });
});
