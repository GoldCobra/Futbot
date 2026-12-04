// /report1v1 and /report2v2 on the website's rating engine (its ADR 0020): futbot checks the input, sends the report once
// and gives the 1v1 players their rank roles; the engine stores the legacy row, the rated match and its rating in one
// transaction.
describe('manual report service', () => {
    let manualReport;
    let mockReportMatch;
    let mockUpdateRoles;
    let EngineUnavailable;

    beforeEach(() => {
        jest.resetModules();
        EngineUnavailable = class extends Error {
            constructor(message, { outcomeUnknown = false } = {}) {
                super(message);
                this.code = 'EENGINE';
                this.outcomeUnknown = outcomeUnknown;
            }
        };
        mockReportMatch = jest.fn(async report => ({
            seasonId: 4,
            seasonName: 'Chill Season 2026',
            match: {
                id: 67890,
                gameCode: 'MSBL',
                mode: report.mode,
                matchNumber: report.mode === '2v2' ? 8 : 7,
                seasonMatchNumber: 3,
                legacyMatchId: report.mode === '1v1' ? 12345 : null,
                legacyMultiMatchId: report.mode === '2v2' ? 22345 : null
            },
            changes: [{ playerId: 11, discordId: '111111111111111111', outcome: 'win' }]
        }));
        mockUpdateRoles = jest.fn(async () => undefined);
        jest.doMock('../../src/services/competitiveEngine', () => ({
            reportMatch: (...args) => mockReportMatch(...args),
            CompetitiveEngineUnavailableError: EngineUnavailable
        }));
        jest.doMock('../../src/services/competitiveRating', () => ({
            updateOneVOneRankRoles: (...args) => mockUpdateRoles(...args)
        }));
        manualReport = require('../../src/services/manualReport');
    });

    afterEach(() => {
        jest.dontMock('../../src/services/competitiveEngine');
        jest.dontMock('../../src/services/competitiveRating');
    });

    const interaction = {
        guildId: 'guild-1',
        channelId: 'channel-1',
        channel: { id: 'channel-1', name: 'manual-reports' },
        client: { id: 'client-1' }
    };
    const user = (id, username) => ({ id, username });

    it('sends a 1v1 report once with what ReportScore needs, and gives both players their rank roles', async () => {
        const result = await manualReport.recordManualReport1v1({
            interaction,
            p1: user('111111111111111111', 'Alpha'),
            p2: user('222222222222222222', 'Beta'),
            p1Wins: 2,
            p2Wins: 1,
            gametype: 'msbl',
            guildid: 'guild-1',
            tournament: 'Hot Friday #2',
            stage: 'Final',
            setUri: 'https://start.gg/set/1'
        });
        expect(mockReportMatch).toHaveBeenCalledTimes(1);
        expect(mockReportMatch).toHaveBeenCalledWith({
            game_id: 3,
            mode: '1v1',
            team1: [{ discord_id: '111111111111111111', name: 'Alpha' }],
            team2: [{ discord_id: '222222222222222222', name: 'Beta' }],
            team1_score: 2,
            team2_score: 1,
            channel_name: 'manual-reports',
            channel_id: 'channel-1',
            guild_id: 'guild-1',
            tournament: 'Hot Friday #2',
            stage: 'Final',
            set_uri: 'https://start.gg/set/1'
        });
        expect(mockUpdateRoles).toHaveBeenCalledWith(
            [{ playerId: 11, discordId: '111111111111111111', outcome: 'win' }],
            4,
            interaction.client,
            'guild-1'
        );
        expect(result).toMatchObject({ legacyMatchId: 12345, ratedMatchId: 67890, matchNumber: 7, gameType: 'MSBL', mode: '1v1' });
        expect(manualReport.buildReportReply(result)).toBe(
            'Thanks for playing!\n\nResult recorded. Competitive ELO updated.\nRecorded as: MSBL 1v1 #7\nCompetitive Match Id: 67890\nRollback: match number 7'
        );
    });

    it('sends a 2v2 report with both teams in order; no rank roles for 2v2', async () => {
        const result = await manualReport.recordManualReport2v2({
            interaction,
            team1p1: user('100000000000000001', 'a'),
            team1p2: user('100000000000000002', 'b'),
            team2p1: user('100000000000000003', 'c'),
            team2p2: user('100000000000000004', 'd'),
            team1Wins: 3,
            team2Wins: 0,
            gametype: 'sms',
            guildid: 'guild-1'
        });
        const report = mockReportMatch.mock.calls[0][0];
        expect(report.game_id).toBe(2);
        expect(report.team1.map(player => player.discord_id)).toEqual(['100000000000000001', '100000000000000002']);
        expect(report.team2.map(player => player.discord_id)).toEqual(['100000000000000003', '100000000000000004']);
        expect(mockUpdateRoles).not.toHaveBeenCalled();
        expect(result).toMatchObject({ legacyMatchId: 22345, legacyMultiMatchId: 22345, matchNumber: 8, mode: '2v2' });
    });

    it('refuses draws, bad wins and repeated players before anything is sent', async () => {
        const base = { interaction, p1: user('111111111111111111', 'A'), p2: user('222222222222222222', 'B'), gametype: 'msc', guildid: 'g' };
        await expect(manualReport.recordManualReport1v1({ ...base, p1Wins: 1, p2Wins: 1 })).rejects.toThrow('Draw reports are not supported for Competitive ELO.');
        await expect(manualReport.recordManualReport1v1({ ...base, p1Wins: -1, p2Wins: 1 })).rejects.toThrow('p1wins must be a non-negative integer.');
        await expect(manualReport.recordManualReport1v1({ ...base, p2: base.p1, p1Wins: 2, p2Wins: 1 })).rejects.toThrow('Every reported player must be a distinct Discord user.');
        expect(mockReportMatch).not.toHaveBeenCalled();
    });

    it('never sends a report twice: an unanswered request says the outcome is unknown, an unreachable engine that nothing was stored', async () => {
        const base = { interaction, p1: user('111111111111111111', 'A'), p2: user('222222222222222222', 'B'), p1Wins: 2, p2Wins: 0, gametype: 'msc', guildid: 'g' };
        mockReportMatch.mockRejectedValueOnce(new EngineUnavailable('timeout', { outcomeUnknown: true }));
        await expect(manualReport.recordManualReport1v1(base)).rejects.toThrow('may or may not be recorded');
        mockReportMatch.mockRejectedValueOnce(new EngineUnavailable('refused', { outcomeUnknown: false }));
        await expect(manualReport.recordManualReport1v1(base)).rejects.toThrow('nothing was recorded');
        expect(mockReportMatch).toHaveBeenCalledTimes(2);
    });

    it("passes the engine's refusal text through for the command's reply", async () => {
        mockReportMatch.mockRejectedValueOnce(new Error('No active Competitive season is available for report ELO updates.'));
        await expect(manualReport.recordManualReport1v1({
            interaction,
            p1: user('111111111111111111', 'A'),
            p2: user('222222222222222222', 'B'),
            p1Wins: 2,
            p2Wins: 0,
            gametype: 'msc',
            guildid: 'g'
        })).rejects.toThrow('No active Competitive season is available for report ELO updates.');
    });
});
