// /report1v1 and /report2v2: a tournament result, stored and rated by the website's rating engine in ONE transaction
// (its ADR 0020): the legacy row through dbo.ReportScore/ReportScore2, the completed rated match manual:<1|2>:<legacy
// id>, its rating and the link between them. futbot checks the input, sends it once and gives the 1v1 players their
// rank roles. A report is never sent again on its own: when the engine does not answer in time, the reply says the
// outcome is unknown, so nobody reports twice.
const engine = require('./competitiveEngine');
const { CompetitiveEngineUnavailableError } = engine;
const competitiveRating = require('./competitiveRating');
const CONSTANTS = require('../utils/constants');

function normalizeGameType(gameType) {
    const normalized = String(gameType ?? '').trim().toUpperCase();
    if (!CONSTANTS.SQL_GAME_TYPE_TO_NUMBER[normalized]) {
        throw new Error(`Unsupported game type: ${gameType}`);
    }
    return normalized;
}

function toReportWins(value, label) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0) {
        throw new Error(`${label} must be a non-negative integer.`);
    }
    return number;
}

function assertNonDraw(team1Score, team2Score) {
    if (team1Score === team2Score) {
        throw new Error('Draw reports are not supported for Competitive ELO.');
    }
}

function assertDistinctUsers(users) {
    const ids = users.map(user => user?.id).filter(Boolean);
    if (ids.length !== users.length || new Set(ids).size !== ids.length) {
        throw new Error('Every reported player must be a distinct Discord user.');
    }
}

// The name ReportScore writes after the mention ("<@!id>name"), as futbot always passed it.
function toReportPlayer(user) {
    return { discord_id: user.id, name: String(user.username ?? user.globalName ?? user.id) };
}

function buildReportReply({ legacyMatchId, ratedMatchId, gameType, mode, matchNumber }) {
    const competitiveMatchLine = gameType && mode && matchNumber
        ? `\nRecorded as: ${gameType} ${mode} #${matchNumber}`
        : '';
    const ratedMatchIdLine = ratedMatchId ? `\nCompetitive Match Id: ${ratedMatchId}` : '';
    const rollbackLine = matchNumber ? `\nRollback: match number ${matchNumber}` : '';
    return `Thanks for playing!\n\nResult recorded. Competitive ELO updated.${competitiveMatchLine}${ratedMatchIdLine}${rollbackLine}`;
}

// The engine stores the report whole or not at all; only an answer that never came leaves the outcome open.
async function submitReport(report) {
    try {
        return await engine.reportMatch(report);
    } catch (error) {
        if (error instanceof CompetitiveEngineUnavailableError) {
            throw new Error(error.outcomeUnknown
                ? 'The rating service did not answer in time, so the result may or may not be recorded. Check the match list before reporting it again.'
                : 'The rating service is not reachable right now; nothing was recorded. Please try again in a moment.', { cause: error });
        }
        throw error;
    }
}

async function recordReport({ interaction, gameType, mode, team1, team2, team1Score, team2Score, guildid, tournament = '', stage = '', setUri = '' }) {
    const answer = await submitReport({
        game_id: CONSTANTS.SQL_GAME_TYPE_TO_NUMBER[gameType],
        mode,
        team1: team1.map(toReportPlayer),
        team2: team2.map(toReportPlayer),
        team1_score: team1Score,
        team2_score: team2Score,
        channel_name: interaction.channel?.name ?? 'slash-report',
        channel_id: interaction.channelId ?? interaction.channel?.id ?? null,
        guild_id: guildid ?? null,
        tournament: tournament ?? '',
        stage: stage ?? '',
        set_uri: setUri ?? ''
    });
    if (mode === '1v1') {
        competitiveRating.updateOneVOneRankRoles(answer.changes, answer.seasonId, interaction.client, guildid)
            .catch(error => console.warn(`[ManualReport] Rank role update failed: ${error.message}`));
    }
    return {
        legacyMatchId: answer.match.legacyMatchId ?? answer.match.legacyMultiMatchId,
        legacyMultiMatchId: answer.match.legacyMultiMatchId,
        ratedMatchId: answer.match.id,
        matchNumber: answer.match.matchNumber,
        seasonMatchNumber: answer.match.seasonMatchNumber,
        gameType,
        mode,
        competitiveResult: { seasonName: answer.seasonName, seasonId: answer.seasonId, changes: answer.changes }
    };
}

async function recordManualReport1v1({ interaction, p1, p2, p1Wins, p2Wins, gametype, guildid, tournament = '', stage = '', setUri = '' }) {
    const gameType = normalizeGameType(gametype);
    const team1Score = toReportWins(p1Wins, 'p1wins');
    const team2Score = toReportWins(p2Wins, 'p2wins');
    assertNonDraw(team1Score, team2Score);
    assertDistinctUsers([p1, p2]);
    return recordReport({ interaction, gameType, mode: '1v1', team1: [p1], team2: [p2], team1Score, team2Score, guildid, tournament, stage, setUri });
}

async function recordManualReport2v2({ interaction, team1p1, team1p2, team2p1, team2p2, team1Wins, team2Wins, gametype, guildid }) {
    const gameType = normalizeGameType(gametype);
    const team1Score = toReportWins(team1Wins, 'team1wins');
    const team2Score = toReportWins(team2Wins, 'team2wins');
    assertNonDraw(team1Score, team2Score);
    assertDistinctUsers([team1p1, team1p2, team2p1, team2p2]);
    return recordReport({
        interaction,
        gameType,
        mode: '2v2',
        team1: [team1p1, team1p2],
        team2: [team2p1, team2p2],
        team1Score,
        team2Score,
        guildid
    });
}

module.exports = {
    buildReportReply,
    recordManualReport1v1,
    recordManualReport2v2,
    _private: {
        normalizeGameType
    }
};
