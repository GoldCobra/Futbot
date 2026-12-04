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

const { processRankRoleSyncs, __private } = require('../../src/services/competitiveRating');

function guildWith(member) {
    return { guilds: { fetch: jest.fn(async () => ({ members: { fetch: jest.fn(async () => member) } })) } };
}

function memberHolding(roleIds, { failAdd = false } = {}) {
    return {
        roles: {
            cache: { filter: predicate => new Map(roleIds.map(id => ({ id })).filter(predicate).map(role => [role.id, role])) },
            remove: jest.fn(async () => {}),
            add: jest.fn(async () => {
                if (failAdd) throw new Error('Service Unavailable');
            })
        }
    };
}

function request(playerId, extra = {}) {
    return { PlayerId: playerId, SeasonId: 4, Version: Buffer.alloc(8, playerId), DiscordId: `19590586652701${playerId}`, SeasonOpen: 1, ...extra };
}

describe('processRankRoleSyncs', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        __private.resetRankRoleRetries();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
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

        expect(summary).toEqual({ handled: 1, dropped: 0, failed: 0 });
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

        expect(summary).toEqual({ handled: 0, dropped: 2, failed: 0 });
        expect(client.guilds.fetch).not.toHaveBeenCalled();
        expect(mockDao.deleteRankRoleSync).toHaveBeenCalledTimes(2);
    });

    it('does nothing without a client or a guild', async () => {
        expect(await processRankRoleSyncs(null, 'guild-1')).toEqual({ handled: 0, dropped: 0, failed: 0 });
        expect(mockDao.getPendingRankRoleSyncs).not.toHaveBeenCalled();
    });

    it('keeps a request whose role change failed and tries it again after a minute, then deletes it', async () => {
        let clock = 1_000_000;
        const now = () => clock;
        mockDao.getPendingRankRoleSyncs.mockResolvedValue([request(5)]);
        mockDao.getBestCompletedOneVOneRank.mockResolvedValue(3);

        const failing = await processRankRoleSyncs(guildWith(memberHolding([], { failAdd: true })), 'guild-1', { now });
        expect(failing).toEqual({ handled: 0, dropped: 0, failed: 1 });
        expect(mockDao.deleteRankRoleSync).not.toHaveBeenCalled();

        const member = memberHolding([]);
        clock += 59_000;
        expect(await processRankRoleSyncs(guildWith(member), 'guild-1', { now })).toEqual({ handled: 0, dropped: 0, failed: 0 });
        expect(member.roles.add).not.toHaveBeenCalled();

        clock += 1_000;
        expect(await processRankRoleSyncs(guildWith(member), 'guild-1', { now })).toEqual({ handled: 1, dropped: 0, failed: 0 });
        expect(member.roles.add).toHaveBeenCalledWith('role-bronze-3');
        expect(mockDao.deleteRankRoleSync).toHaveBeenCalledWith({ playerId: 5, version: request(5).Version });
    });

    it('waits longer after each failure in a row: 1, 5, 15 minutes, then hourly', async () => {
        let clock = 0;
        const now = () => clock;
        mockDao.getPendingRankRoleSyncs.mockResolvedValue([request(5)]);
        mockDao.getBestCompletedOneVOneRank.mockResolvedValue(3);
        const client = guildWith(memberHolding([], { failAdd: true }));
        const tried = async () => (await processRankRoleSyncs(client, 'guild-1', { now })).failed === 1;

        expect(await tried()).toBe(true);
        for (const pause of [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 60 * 60_000]) {
            clock += pause - 1;
            expect(await tried()).toBe(false);
            clock += 1;
            expect(await tried()).toBe(true);
        }
    });

    it('ends a run after three failures in a row, and starts no request after 30 seconds', async () => {
        mockDao.getPendingRankRoleSyncs.mockResolvedValueOnce([request(1), request(2), request(3), request(4)]);
        mockDao.getBestCompletedOneVOneRank.mockResolvedValue(3);
        const down = guildWith(memberHolding([], { failAdd: true }));
        expect(await processRankRoleSyncs(down, 'guild-1')).toEqual({ handled: 0, dropped: 0, failed: 3 });
        expect(mockDao.getBestCompletedOneVOneRank).toHaveBeenCalledTimes(3);

        let clock = 0;
        mockDao.getPendingRankRoleSyncs.mockResolvedValueOnce([request(6), request(7)]);
        mockDao.getBestCompletedOneVOneRank.mockImplementation(async () => {
            clock += 30_000;
            return 3;
        });
        const summary = await processRankRoleSyncs(guildWith(memberHolding([])), 'guild-1', { now: () => clock });
        expect(summary).toEqual({ handled: 1, dropped: 0, failed: 0 });
        expect(mockDao.deleteRankRoleSync).toHaveBeenCalledTimes(1);
    });
});
