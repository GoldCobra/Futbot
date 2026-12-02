require('dotenv').config({ quiet: true });

const ROLES = {
    ADMIN: '1070908166725967942',
    MSL_STAFF: '790896138827333652',
    MSL_STAFF_SMS: '1092215890835153026',
    MSL_STAFF_MSC: '790896138827333652',
    MSL_STAFF_MSBL: '1092443988948164638',
    DEVELOPER: '902508392227176489',
    MEGASTRIKER: '862990625540407316',
    LEGEND: '862992675384197120',
    SUPERSTAR: '910803745447747584',
    PROFESSIONAL: '910803654859173898',
    ROOKIE: '910803451678703616',
    SMS_LFG: '781487757176209428',
    SMS_LFG_2: '1390497838508802219',
    MSC_LFG: '680810288605298744',
    MSC_LFG_RANKED: '994241343775842415',
    MSC_FAN: '862237914863239198',
    SMS_FAN: '862237991635124244',
    MODDING: '862238264752996372',
    TOURNAMENT: '862238161395908628',
    MSBL: '944674641446858793',
    MSBL_LFG: '944150830972538923',
    MSBL_RATED_MATCH: '1174886703547289730',
    MSL: '944675093525692496',
    MSBL_SPECTATOR: '944675392839626824',
    MSC_SPECTATOR: '944675434216427601',
    SMS_SPECTATOR: '944675472170713128',
    SERVER_STAFF: '271233314252259330',
    MSBL_VOICE: '1020145196115177492',
    MSC_VOICE: '1020145464751960155',
    SMS_VOICE: '1020145775814135909',
    MSC_STREAM: '1020146143272914974',
    SMS_STREAM: '1020146658954195095',
    TEST_ROBO_CLIENT: '897771235004514304'
}
const LEGACY_RANK_ROLE_IDS = Object.freeze([
    ROLES.MEGASTRIKER,
    ROLES.LEGEND,
    ROLES.SUPERSTAR,
    ROLES.PROFESSIONAL,
    ROLES.ROOKIE
]);
const GUILD_ID = process.env.GUILD_ID ?? '268737069939949569'
const APPROVED_GUILDS = [
    '611726672269541406', // rocci's corner
    '1011717749749321819', // the arcade
    '1009633333090713640', // underground super mario strikers
    '1090741089830436877', // evo
    '925929973901053972', // loud pack
    '1120310638435110942', // sharp corner
    '151565292173131776', // cream
    GUILD_ID
]

const CHANNELS = {
    DEBUG_CHANNEL: '910923586636771409',
    DEBUG_ERRORS: '1174699634891968553',
    COMMAND_SANDBOX_CHANNEL: '897757084299431936',
    RULE_CHANNEL: '894852972117372988',
    SERVER_ROLES_CHANNEL: '896363013811097650',
    MSC_DOMINATION_DRAFT: '710462330369998908',
    GRUDGE_MATCH: '273005041877647371',
    CLUB_TRANSFERS_CHANNEL: '1014137924507406477',
    RANKED_MSC_CHANNEL: '946823869300350986',
    RANKED_SMS_CHANNEL: '946823938112118824', 
    RANKED_SMS2_CHANNEL: '1390491483140001936',
    RANKED_MSBL_CHANNEL: '984493744915087451', 
    RANKED_MSBL_DOUBLES_CHANNEL: '986968470828761098',
    RANKED_SMS_DOUBLES_CHANNEL: '1014709016460546048',
    RANKED_SMS2_DOUBLES_CHANNEL: '1390493712873816214',
    RANKED_MSC_DOUBLES_CHANNEL: '1014863134625898527',
    // BOT TEST 1
    BOT_TEST_1: '902508091680108574'
}

// Rated queues that are shut down. MSC rated moved to Recharged WFC (owner, 2026-12-02): no panel in
// #msc-rated-matches, no pools, matches or rematches, no rated log threads. Tournament reports
// (/report1v1, /report2v2) and WHR do not run through the rated queue and keep working.
// The variable is for the tests, which keep MSC as their sample game (tests/setup/isolate.js).
const RATED_QUEUE_DISABLED_GAME_TYPES = Object.freeze(
    (process.env.RATED_QUEUE_DISABLED_GAME_TYPES ?? 'MSC')
        .split(',')
        .map(gameType => gameType.trim().toUpperCase())
        .filter(Boolean)
);

const COMPETITIVE_RATED_QUEUE = {
    PREFIX: 'rated:competitive',
    STATUS_RECONCILE_INTERVAL_MS: 60000,
    EXPIRING_SOON_MINUTES: 2,
    MATCH_START_TIMEOUT_MINUTES: 5,
    MATCH_GAME_TIMEOUT_MINUTES: 30,
    DISABLED_GAME_TYPES: RATED_QUEUE_DISABLED_GAME_TYPES,
    PANEL_CHANNELS: [
        {
            channelId: '1501486517464600657',
            gameType: 'MSC',
            mode: 'competitive'
        },
        {
            channelId: '1504056016629927966',
            gameType: 'SMS',
            mode: 'competitive'
        },
        {
            channelId: '1502350088431992852',
            gameType: 'MSBL',
            mode: 'competitive'
        }
    ].filter(panel => !RATED_QUEUE_DISABLED_GAME_TYPES.includes(panel.gameType))
}

const MSC_ALL_STADIUMS = ['The Classroom', 'The Sand Tomb', 'The Palace', 'Thunder Island', 'Pipeline Central', 'Konga Coliseum', 'The Underground', 'The Wastelands',
'Crater Field', 'The Dump', 'The Vice', 'Crystal Canyon', 'The Battle Dome', 'The Lava Pit', 'Galactic Stadium', 'Bowser Stadium', 'Stormship Stadium'];
const BL_ALL_STADIUMS = ['Jungle Retreat', 'Spooky Mansion', 'Royal Castle', 'Lava Castle', 'Mushroom Hill', 'Desert Ruin', 'Planetoid', 'Urban Rooftop'];
const SQL_GAME_TYPE_TO_STRING = {
    1 : 'MSC',
    2 : 'SMS',
    3 : 'MSBL'
};
const SQL_GAME_TYPE_TO_NUMBER = {
    'MSC' : 1,
    'SMS' : 2,
    'MSBL': 3
};

module.exports = {
    APPROVED_GUILDS,
    BL_ALL_STADIUMS,
    CHANNELS,
    COMPETITIVE_RATED_QUEUE,
    GUILD_ID,
    LEGACY_RANK_ROLE_IDS,
    MSC_ALL_STADIUMS,
    ROLES,
    SQL_GAME_TYPE_TO_NUMBER,
    SQL_GAME_TYPE_TO_STRING
};
