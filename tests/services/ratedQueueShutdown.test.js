// MSC rated moved to Recharged WFC (owner, 2026-12-02): futbot runs no MSC rated queue any more.
// The old #msc-rated-matches channel and its two log threads must not be touched, so the owner can
// archive the channel and delete the threads without the bot running into errors.

const MSC_PANEL_CHANNEL = '1501486517464600657';
const MSC_LOG_THREADS = ['1503758199638196255', '1503758261008994427'];
const SMS_PANEL_CHANNEL = '1504056016629927966';
const MSBL_PANEL_CHANNEL = '1502350088431992852';

function loadWith(disabledGameTypes) {
    const previous = process.env.RATED_QUEUE_DISABLED_GAME_TYPES;
    if (disabledGameTypes === undefined) {
        delete process.env.RATED_QUEUE_DISABLED_GAME_TYPES;
    } else {
        process.env.RATED_QUEUE_DISABLED_GAME_TYPES = disabledGameTypes;
    }
    let modules = null;
    try {
        jest.isolateModules(() => {
            modules = {
                constants: require('../../src/utils/constants'),
                ratedConstants: require('../../src/services/competitiveRatedQueue/constants'),
                panel: require('../../src/services/competitiveRatedQueue/panel'),
                logger: require('../../src/services/competitiveRatedQueue/runtimeLogger'),
                matchmaking: require('../../src/services/competitiveRatedQueue/matchmaking')
            };
        });
    } finally {
        if (previous === undefined) {
            delete process.env.RATED_QUEUE_DISABLED_GAME_TYPES;
        } else {
            process.env.RATED_QUEUE_DISABLED_GAME_TYPES = previous;
        }
    }
    return modules;
}

function allLogThreadIds(ratedConstants) {
    return Object.values(ratedConstants.RATED_RUNTIME_LOG_THREADS).flatMap(byMode => Object.values(byMode));
}

describe('rated queue shutdown', () => {
    it('shuts MSC down by default: no MSC panel and no MSC log threads', () => {
        const { constants, ratedConstants } = loadWith(undefined);

        expect(constants.COMPETITIVE_RATED_QUEUE.DISABLED_GAME_TYPES).toEqual(['MSC']);
        expect(constants.COMPETITIVE_RATED_QUEUE.PANEL_CHANNELS.map(panel => panel.channelId))
            .toEqual([SMS_PANEL_CHANNEL, MSBL_PANEL_CHANNEL]);
        expect(Object.keys(ratedConstants.RATED_RUNTIME_LOG_THREADS)).toEqual(['SMS', 'MSBL']);
        for (const threadId of MSC_LOG_THREADS) {
            expect(allLogThreadIds(ratedConstants)).not.toContain(threadId);
        }
    });

    it('no longer manages the old MSC panel channel', () => {
        const { panel } = loadWith('MSC');

        expect(panel.getPanelConfigByChannelId(MSC_PANEL_CHANNEL)).toBeNull();
        expect(panel.getPanelConfigByGameType('MSC')).toBeNull();
        expect(panel.isManagedPanelChannel(MSC_PANEL_CHANNEL)).toBe(false);
        expect(panel.getPanelConfigByGameType('SMS')).toEqual(expect.objectContaining({ channelId: SMS_PANEL_CHANNEL }));
        expect(panel.getPanelConfigByGameType('MSBL')).toEqual(expect.objectContaining({ channelId: MSBL_PANEL_CHANNEL }));
    });

    it('sends no rated log line to the old MSC threads, also not for logs meant for every game', () => {
        const { logger } = loadWith('MSC');

        expect(logger.resolveLogRoutes({ gameType: 'MSC' })).toEqual([]);
        expect(logger.resolveLogRoutes({ gameType: 'MSC', mode: '1v1' })).toEqual([]);
        const everyGame = logger.resolveLogRoutes({ all: true });
        expect(everyGame.map(route => route.gameType)).toEqual(['SMS', 'SMS', 'MSBL', 'MSBL']);
        for (const threadId of MSC_LOG_THREADS) {
            expect(everyGame.map(route => route.threadId)).not.toContain(threadId);
        }
    });

    it('answers a Join click on the old MSC panel without joining a pool', async () => {
        const { matchmaking } = loadWith('MSC');
        const interaction = {
            customId: `rated:competitive:join:${MSC_PANEL_CHANNEL}:1v1`,
            user: { id: '12345' },
            replied: false,
            deferred: false,
            reply: jest.fn(async () => {}),
            editReply: jest.fn(async () => {}),
            followUp: jest.fn(async () => {})
        };

        await expect(matchmaking.handleJoinButton(interaction)).resolves.toBe(true);

        expect(interaction.reply).toHaveBeenCalledTimes(1);
        expect(interaction.reply.mock.calls[0][0]).toEqual(expect.objectContaining({ content: 'This control expired.' }));
        expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('keeps MSC in the tests, which use it as their sample game', () => {
        const { constants, ratedConstants } = loadWith('');

        expect(constants.COMPETITIVE_RATED_QUEUE.PANEL_CHANNELS.map(panel => panel.gameType)).toEqual(['MSC', 'SMS', 'MSBL']);
        expect(ratedConstants.RATED_RUNTIME_LOG_THREADS.MSC).toEqual({ '1v1': MSC_LOG_THREADS[0], '2v2': MSC_LOG_THREADS[1] });
    });
});
