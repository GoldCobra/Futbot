// The rank roles the website asks for when it rates a Recharged report (CompetitiveRankRoleSync): futbot's tick gives
// each player the role of their best completed 1v1 rank of the season, and deletes each request only as it read it.
const mockDao = {
    getPendingRankRoleSyncs: jest.fn(),
    getBestCompletedOneVOneRank: jest.fn(),
    deleteRankRoleSync: jest.fn(async () => true),
    getAllRankThresholds: jest.fn(async () => [
        { RankNumber: 0, DiscordRoleId: 'role-unranked' },
        { RankNumber: 3, DiscordRoleId: 'role-bronze-3' }
    ])
};

jest.mock('../../src/db/daos/competitiveRatingDao', () => jest.fn().mockImplementation(() => mockDao));
jest.mock('../../src/db/daos/competitiveWhrSyncDao', () => jest.fn().mockImplementation(() => ({})));

const { processRankRoleSyncs } = require('../../src/services/competitiveRating');

function guildWith(member) {
    return { guilds: { fetch: jest.fn(async () => ({ members: { fetch: jest.fn(async () => member) } })) } };
}

describe('processRankRoleSyncs', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('gives an open season\'s players their best rank role and deletes each request by its version', async () => {
        const version = Buffer.from([0, 0, 0, 0, 0, 0, 0, 9]);
        mockDao.getPendingRankRoleSyncs.mockResolvedValueOnce([
            { PlayerId: 5, SeasonId: 4, Version: version, DiscordId: '195905866527014912', SeasonOpen: 1 }
        ]);
        mockDao.getBestCompletedOneVOneRank.mockResolvedValueOnce(3);
        const member = {
            roles: {
                cache: { filter: () => new Map([['role-unranked', { id: 'role-unranked' }]]) },
                remove: jest.fn(async () => {}),
                add: jest.fn(async () => {})
            }
        };

        const summary = await processRankRoleSyncs(guildWith(member), 'guild-1');

        expect(summary).toEqual({ handled: 1, dropped: 0 });
        expect(mockDao.getBestCompletedOneVOneRank).toHaveBeenCalledWith(5, 4);
        expect(member.roles.add).toHaveBeenCalledWith('role-bronze-3');
        expect(mockDao.deleteRankRoleSync).toHaveBeenCalledWith({ playerId: 5, version });
    });

    it('drops a request of a season no longer open, or of a player without a Discord id, without touching roles', async () => {
        mockDao.getPendingRankRoleSyncs.mockResolvedValueOnce([
            { PlayerId: 6, SeasonId: 3, Version: Buffer.alloc(8), DiscordId: '329703291980087296', SeasonOpen: 0 },
            { PlayerId: 7, SeasonId: 4, Version: Buffer.alloc(8), DiscordId: null, SeasonOpen: 1 }
        ]);
        const client = guildWith(null);

        const summary = await processRankRoleSyncs(client, 'guild-1');

        expect(summary).toEqual({ handled: 0, dropped: 2 });
        expect(client.guilds.fetch).not.toHaveBeenCalled();
        expect(mockDao.deleteRankRoleSync).toHaveBeenCalledTimes(2);
    });

    it('does nothing without a client or a guild', async () => {
        expect(await processRankRoleSyncs(null, 'guild-1')).toEqual({ handled: 0, dropped: 0 });
        expect(mockDao.getPendingRankRoleSyncs).not.toHaveBeenCalled();
    });
});
