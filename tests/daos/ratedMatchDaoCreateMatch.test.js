// The match flow activates a match it created; one the season end (or a cancel) closed meanwhile is never revived.
jest.mock('../../src/db/sqlClient', () => {
    const queries = [];
    class Transaction {
        async begin() {}
        async commit() {}
        async rollback() {}
        request() {
            const inputs = {};
            return {
                input(key, value) {
                    inputs[key] = value;
                    return this;
                },
                async query(query) {
                    queries.push({ query, inputs });
                    if (query.includes('THROW 51022') && inputs.matchId === 99) {
                        const error = new Error('RatedMatch is no longer being created; it is not activated.');
                        error.number = 51022;
                        throw error;
                    }
                    if (query.includes('OUTPUT INSERTED.Id')) {
                        return { recordset: [{ Id: 500 + queries.length, PlayerId: inputs.playerId, DiscordId: inputs.discordId, TeamNumber: inputs.teamNumber, IsRepresentative: inputs.isRepresentative }] };
                    }
                    return { recordset: [], rowsAffected: [1] };
                }
            };
        }
    }
    return {
        executeQuery: jest.fn(),
        getPool: jest.fn(async () => ({})),
        sql: { ISOLATION_LEVEL: { READ_COMMITTED: 'READ_COMMITTED', SERIALIZABLE: 'SERIALIZABLE' }, Transaction },
        __queries: queries
    };
});

const RatedMatchDao = require('../../src/db/daos/ratedMatchDao');
const { __queries: queries } = require('../../src/db/sqlClient');

describe('RatedMatchDao.activateMatch', () => {
    beforeEach(() => {
        queries.length = 0;
    });

    const participants = [
        { playerId: 11, discordId: '111', teamNumber: 1, isRepresentative: true },
        { playerId: 22, discordId: '222', teamNumber: 2, isRepresentative: true }
    ];

    it('activates only a match that is still being created and then adds its participants', async () => {
        const inserted = await new RatedMatchDao().activateMatch({ matchId: 7, panelChannelId: 'p', threadId: 't', threadUrl: 'u', participants });
        const activation = queries[0].query;
        expect(activation).toContain("Status = 'active'");
        expect(activation).toContain("AND Status = 'creating'");
        expect(activation).toContain('IF @@ROWCOUNT = 0');
        expect(inserted).toHaveLength(2);
    });

    it('throws for a match that is no longer being created, before any participant row', async () => {
        await expect(new RatedMatchDao().activateMatch({ matchId: 99, panelChannelId: 'p', threadId: 't', threadUrl: 'u', participants }))
            .rejects.toMatchObject({ number: 51022 });
        expect(queries.filter(entry => entry.query.includes('RatedMatchParticipant'))).toHaveLength(0);
    });
});
