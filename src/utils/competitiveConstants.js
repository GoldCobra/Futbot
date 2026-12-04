// The competitive rating rules (K bands, placement, the floor, the soft reset) are the website's rating engine's alone
// (its modules/competitive/rating.ts, ADR 0020). futbot keeps what its Discord side shows and the season code it still
// runs: the placement count, the schema, the MSC/Recharged cut-off for the season awards, rank names and emojis.
const PLACEMENT_GAMES_REQUIRED = 5;
const COMPETITIVE_DB_SCHEMA = process.env.COMPETITIVE_DB_SCHEMA ?? 'rocci121_toby';
const MSC_GAME_ID = 1;
// Chill Season 2026, the first season whose MSC 1v1 matches are Recharged RANKED matches (best of 1, with goals).
const RECHARGED_FIRST_SEASON_ID = 4;

function quoteSqlIdentifier(identifier) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
        throw new Error(`Invalid SQL identifier: ${identifier}`);
    }
    return `[${identifier}]`;
}

function competitiveTable(tableName) {
    return `${quoteSqlIdentifier(COMPETITIVE_DB_SCHEMA)}.${quoteSqlIdentifier(tableName)}`;
}

// Rank names indexed by rank number (0 = Unranked, 1–19 = Bronze I → Strikers Titan)
const COMP_RANK_NAMES = [
    'Unranked',
    'Bronze I',
    'Bronze II',
    'Bronze III',
    'Silver I',
    'Silver II',
    'Silver III',
    'Gold I',
    'Gold II',
    'Gold III',
    'Platinum I',
    'Platinum II',
    'Platinum III',
    'Diamond I',
    'Diamond II',
    'Diamond III',
    'Master I',
    'Master II',
    'Master III',
    'Strikers Titan',
];

// Discord emoji strings indexed by rank number (0 = Unranked, 1–19 = Bronze I → Strikers Titan)
const COMP_RANK_EMOJIS = [
    '<:cr_unranked:1504559021670137906>',
    '<:cr_bronze1:1504559196924809226>',
    '<:cr_bronze2:1504559233792737340>',
    '<:cr_bronze3:1504559271222968541>',
    '<:cr_silver1:1504559351166271498>',
    '<:cr_silver2:1504559430534959385>',
    '<:cr_silver3:1504559473690415335>',
    '<:cr_gold1:1504559576660312105>',
    '<:cr_gold2:1504559632369057903>',
    '<:cr_gold3:1504559690506305598>',
    '<:cr_platinum1:1504559901232599120>',
    '<:cr_platinum2:1504559991229775914>',
    '<:cr_platinum3:1504560138659430532>',
    '<:cr_diamond1:1504588753816125591>',
    '<:cr_diamond2:1504588839250038846>',
    '<:cr_diamond3:1504588890789384353>',
    '<:cr_master1:1504588965624283447>',
    '<:cr_master2:1504589018451677204>',
    '<:cr_master3:1504589078031765645>',
    '<:cr_titan:1504589218251407522>',
];

module.exports = {
    PLACEMENT_GAMES_REQUIRED,
    COMPETITIVE_DB_SCHEMA,
    competitiveTable,
    MSC_GAME_ID,
    RECHARGED_FIRST_SEASON_ID,
    COMP_RANK_EMOJIS,
    COMP_RANK_NAMES
};
