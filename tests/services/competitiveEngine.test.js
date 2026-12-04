// The rating engine client: a result is never lost to a misconfiguration (any answer without an engine code is "send it
// again"), a cancelled match is dropped, a refusal reaches the failure path, and the answers keep futbot's shapes.
const { RatedMatchStateError } = require('../../src/db/errors');
const { isTransientDbError } = require('../../src/db/sqlClient');
const {
    CompetitiveEngineError,
    CompetitiveEngineUnavailableError,
    completeMatch,
    rollbackMatch
} = require('../../src/services/competitiveEngine');

const RESULT = { winnerTeamNumber: 1, team1Score: 3, team2Score: 1, homeTeamNumber: 2, awayTeamNumber: 1, seasonId: 4 };

function answering(status, body) {
    return jest.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => (body === undefined ? '' : JSON.stringify(body))
    }));
}

describe('competitive engine client', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        process.env.COMPETITIVE_INTERNAL_SECRET = 's'.repeat(40);
        process.env.COMPETITIVE_ENGINE_URL = 'http://engine:8787/';
    });

    afterEach(() => {
        process.env = { ...saved };
    });

    it("posts the result with the secret and answers futbot's change shape", async () => {
        const fetchImpl = answering(200, {
            status: 'rated',
            season_id: 4,
            season_name: 'Chill Season 2026',
            changes: [{
                rated_match_id: 77,
                player_id: 11,
                discord_id: '111',
                team_number: 1,
                outcome: 'win',
                elo_before: 1000,
                elo_after: 1032.5,
                elo_delta: 32.5,
                rank_before: 7,
                rank_after: 8,
                placement_before: 5,
                placement_after: 5,
                placement_complete: true,
                placement_games_left: 0
            }]
        });
        const result = await completeMatch(77, RESULT, { fetchImpl });
        const [url, request] = fetchImpl.mock.calls[0];
        expect(url).toBe('http://engine:8787/internal/competitive/matches/77/complete');
        expect(request.headers.Authorization).toBe(`Bearer ${'s'.repeat(40)}`);
        expect(JSON.parse(request.body)).toEqual({
            winner_team_number: 1,
            team1_score: 3,
            team2_score: 1,
            home_team_number: 2,
            away_team_number: 1,
            season_id: 4
        });
        expect(result).toEqual({
            seasonId: 4,
            seasonName: 'Chill Season 2026',
            changes: [{
                ratedMatchId: 77,
                playerId: 11,
                discordId: '111',
                teamNumber: 1,
                outcome: 'win',
                eloBefore: 1000,
                eloAfter: 1032.5,
                eloDelta: 32.5,
                rankBefore: 7,
                rankAfter: 8,
                placementBefore: 5,
                placementAfter: 5,
                placementComplete: true,
                placementGamesLeft: 0
            }]
        });
    });

    it('drops a cancelled match or a closed season like a cancelled match always was', async () => {
        for (const code of ['MATCH_CANCELLED', 'SEASON_CLOSED']) {
            await expect(completeMatch(77, RESULT, { fetchImpl: answering(409, { error: 'never rated', code }) }))
                .rejects.toBeInstanceOf(RatedMatchStateError);
        }
    });

    it('sends the result again for a busy engine, an unknown answer, a network error or a missing secret', async () => {
        const cases = [
            answering(503, { error: 'busy', code: 'ENGINE_BUSY' }),
            answering(503, { error: 'db', code: 'DB_UNAVAILABLE' }),
            answering(404, { error: 'Not found.', code: 'NOT_FOUND' }),
            answering(502, undefined),
            jest.fn(async () => {
                throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
            })
        ];
        for (const fetchImpl of cases) {
            const error = await completeMatch(77, RESULT, { fetchImpl }).catch(caught => caught);
            expect(error).toBeInstanceOf(CompetitiveEngineUnavailableError);
            expect(isTransientDbError(error)).toBe(true);
        }
        delete process.env.COMPETITIVE_INTERNAL_SECRET;
        const fetchImpl = answering(200, {});
        await expect(completeMatch(77, RESULT, { fetchImpl })).rejects.toBeInstanceOf(CompetitiveEngineUnavailableError);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('marks a request that may have been carried out (a timeout) as an unknown outcome, not one that was refused', async () => {
        const timeout = await completeMatch(77, RESULT, {
            fetchImpl: jest.fn(async () => {
                throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
            })
        }).catch(error => error);
        expect(timeout.outcomeUnknown).toBe(true);
        const refused = await completeMatch(77, RESULT, {
            fetchImpl: jest.fn(async () => {
                throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
            })
        }).catch(error => error);
        expect(refused.outcomeUnknown).toBe(false);
    });

    it('takes a deterministic refusal to the failure path with its message', async () => {
        const error = await completeMatch(77, RESULT, {
            fetchImpl: answering(500, { error: 'The match could not be rated.', code: 'ENGINE_ERROR' })
        }).catch(caught => caught);
        expect(error).toBeInstanceOf(CompetitiveEngineError);
        expect(error.message).toBe('The match could not be rated.');
        expect(isTransientDbError(error)).toBe(false);
    });

    it("answers a rollback in futbot's summary shape, and null for a match that does not exist", async () => {
        await expect(rollbackMatch(
            { gameId: 2, mode: '1v1', matchNumber: 5, reason: 'wrong', rolledBackByDiscordId: '1' },
            { fetchImpl: answering(404, { error: 'No rated match has this number.', code: 'MATCH_NOT_FOUND' }) }
        )).resolves.toBeNull();
        const summary = await rollbackMatch(
            { gameId: 2, mode: '1v1', matchNumber: 5, reason: 'wrong', rolledBackByDiscordId: '1' },
            {
                fetchImpl: answering(200, {
                    status: 'rolled_back',
                    already_rolled_back: false,
                    rollback_id: 31,
                    season_id: 4,
                    game_id: 2,
                    game_code: 'SMS',
                    mode: '1v1',
                    match_id: 900,
                    match_number: 5,
                    thread_id: '15',
                    thread_finalize_status: 'pending',
                    snapshot_count: 6,
                    replayed_match_count: 2,
                    recalculated_change_count: 4,
                    changes: [],
                    current_ratings: [{ player_id: 11, discord_id: '111', player_name: 'A', team_number: 1, current_elo: 990, current_rank_number: 7 }],
                    whr_sync: { sync_status: 'rolled_back', legacy_match_id: 4711, legacy_multi_match_id: null, last_error: null },
                    db_verification: { verified: true, errors: [] }
                })
            }
        );
        expect(summary).toMatchObject({
            rollbackId: 31,
            gameCode: 'SMS',
            matchNumber: 5,
            threadId: '15',
            replayedMatchCount: 2,
            currentRatings: [{ playerId: 11, discordId: '111', playerName: 'A', teamNumber: 1, currentElo: 990, currentRankNumber: 7 }],
            whrSync: { syncStatus: 'rolled_back', legacyMatchId: 4711 },
            dbVerification: { verified: true, errors: [] }
        });
    });
});
