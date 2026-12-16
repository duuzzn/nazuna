import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadEconomy, getEcoUser, saveEconomy, loadLevelingSafe, getLevelingUser, saveLevelingSafe, calculateNextLevelXp, getPatent, DEFAULT_PATENTS, addSkillXP, updateChallenge, updatePeriodChallenge, updateQuestProgress, applyShopBonuses, getActivePickaxe, getSkillBonus, PICKAXE_TIER_MULT, SHOP_ITEMS, giveMaterial } from '../../utils/database.js';
import { GRUPOS_DIR } from '../../utils/paths.js';
import { recalcEquipmentBonuses } from '../../utils/equipment.js';

function isRpgGroupActive(groupId) {
  if (typeof groupId !== 'string' || !/^\d+(?:-\d+)?@g\.us$/.test(groupId)) return false;
  try {
    const file = path.join(GRUPOS_DIR, `${groupId}.json`);
    const group = JSON.parse(fs.readFileSync(file, 'utf8'));
    return group.modorpg === true;
  } catch { return false; }
}

const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000;

// Leia as variáveis no momento da operação, não durante o import do módulo.
// Isso evita capturar configuração vazia caso ela seja carregada depois da inicialização.
function getSecret() {
  return String(process.env.NAZUNA_RPG_SECRET || '').trim();
}

function sign(payload) {
  const secret = getSecret();
  if (!secret) throw new Error('NAZUNA_RPG_SECRET não configurado no processo.');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + sig;
}

function verify(token) {
  const secret = getSecret();
  if (!secret || typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data.uid || !data.gid || !Number.isFinite(data.exp) || data.exp < Date.now()) return null;
    if (!isRpgGroupActive(data.gid)) return null;
    return data;
  } catch { return null; }
}

function createLink(userId, groupId) {
  const uid = String(userId || '').trim();
  if (!uid || uid.length > 160 || !uid.includes('@')) throw new Error('Identificador de jogador inválido.');
  if (!isRpgGroupActive(groupId)) throw new Error('Ative o Modo RPG em um grupo e gere o link por lá.');
  const econ = loadEconomy();
  if (!econ.users?.[uid]) {
    getEcoUser(econ, uid);
    if (!saveEconomy(econ)) throw new Error('Não foi possível inicializar seu personagem RPG.');
  }
  const token = sign({ uid, gid: groupId, exp: Date.now() + TOKEN_TTL, nonce: crypto.randomBytes(8).toString('hex') });
  const base = (process.env.NAZUNA_PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, '');
  if (!base) throw new Error('URL pública não configurada. Defina NAZUNA_PUBLIC_URL no Railway.');
  return base + '/rpg/' + token;
}

function getPlayer(token) {
  const access = verify(token);
  if (!access) return null;
  const econ = loadEconomy();
  const user = econ.users?.[access.uid];
  if (!user || typeof user !== 'object') return null;
  return { id: access.uid, groupId: access.gid, user: getEcoUser(econ, access.uid) };
}

function entries(source, valueKey = 'qty') {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
  return Object.entries(source).map(([name, value]) => ({
    name,
    [valueKey]: typeof value === 'number' || typeof value === 'string' ? value : (value?.quantity ?? value?.qty ?? value?.count ?? 1),
    details: value && typeof value === 'object' && !Array.isArray(value) ? {
      type: value.type || null, level: value.level ?? null, slot: value.slot || null,
      equipped: Boolean(value.equipped), durability: value.durability ?? null
    } : null
  })).filter(item => Number(item[valueKey]) > 0 || item.details);
}

const DAILY_QUESTS = [
  { id:'duel_3', name:'⚔️ Duelar 3 vezes', reward:5000, exp:200, progress:0, goal:3, claimed:false },
  { id:'dungeon_2', name:'🗺️ Completar 2 dungeons', reward:8000, exp:300, progress:0, goal:2, claimed:false },
  { id:'gather_10', name:'🌾 Coletar 10 recursos', reward:3000, exp:150, progress:0, goal:10, claimed:false },
  { id:'cook_5', name:'👨‍🍳 Cozinhar 5 receitas', reward:4000, exp:180, progress:0, goal:5, claimed:false },
  { id:'train_pet', name:'🐾 Treinar pet 5 vezes', reward:6000, exp:250, progress:0, goal:5, claimed:false }
];
function freshDailyQuests(userId = '', now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return [...DAILY_QUESTS]
    .map(q => ({q, rank:crypto.createHash('sha256').update(String(userId)+'|'+day+'|'+q.id).digest('hex')}))
    .sort((a,b) => a.rank.localeCompare(b.rank))
    .slice(0, 3).map(item => ({...item.q}));
}
function ensureDailyQuests(user, userId, now = Date.now()) {
  user.quests = user.quests && typeof user.quests === 'object' ? user.quests : {daily:[],lastReset:now};
  if (!Array.isArray(user.quests.daily)) user.quests.daily = [];
  const lastReset = Number(user.quests.lastReset) || now;
  if (now - lastReset > 86400000) {
    user.quests.daily = [];
    user.quests.lastReset = now;
  }
  if (user.quests.daily.length === 0) user.quests.daily = freshDailyQuests(userId, now);
  user.quests.daily.forEach(q => { if (q.claimed === undefined) q.claimed = false; });
  return user.quests.daily;
}

function publicState(token) {
  const player = getPlayer(token);
  if (!player) return null;
  const u = player.user;
  const econ = loadEconomy();
  const levelingUser = getLevelingUser(loadLevelingSafe(), player.id);
  const clanName = typeof u.clan === 'string' ? (econ.clans?.[u.clan]?.name || u.clan) : (u.clan?.name || null);
  const houseName = typeof u.house === 'string' ? u.house : (u.house?.name || u.house?.type || null);
  const pets = (Array.isArray(u.pets) ? u.pets : []).filter(Boolean).slice(0, 30).map(p => ({
    name: p.name || 'Pet', emoji: p.emoji || '🐾', type: p.type || 'Pet',
    level: Number(p.level) || 1, exp: Number(p.exp) || 0,
    hp: Number(p.hp) || 0, maxHp: Number(p.maxHp) || 100,
    attack: Number(p.attack) || 0, defense: Number(p.defense) || 0,
    speed: Number(p.speed) || 0, element: p.element || 'normal',
    hunger: Number(p.hunger) || 0, mood: Number(p.mood) || 0,
    wins: Number(p.wins) || 0, losses: Number(p.losses) || 0,
    evolutions: Number(p.evolutions) || 0, lastTrain: Number(p.lastTrain) || 0,
    equipment: Object.entries(p.equipment || {}).map(([slot, itemId]) => ({
      slot, key: itemId, name: String(SHOP_ITEMS[itemId]?.name || econ.shop?.[itemId]?.name || itemId),
      stats: {
        attack: Number(SHOP_ITEMS[itemId]?.stats?.attack) || 0,
        defense: Number(SHOP_ITEMS[itemId]?.stats?.defense) || 0,
        speed: Number(SHOP_ITEMS[itemId]?.stats?.speed) || 0,
        critBonus: Number(SHOP_ITEMS[itemId]?.stats?.critBonus) || 0
      },
      advantage: SHOP_ITEMS[itemId]?.advantage || econ.shop?.[itemId]?.advantage || null
    }))
  }));
  const farmData = u.farm && typeof u.farm === 'object' ? u.farm : {};
  const farm = {
    maxPlots: Math.max(0, Number(farmData.maxPlots) || 4),
    plots: (Array.isArray(farmData.plots) ? farmData.plots : []).slice(0, 20).map(plot => ({
      seed: String(plot?.seed || 'semente').slice(0, 60),
      plantedAt: Number(plot?.plantedAt) || 0,
      readyAt: Number(plot?.readyAt) || 0,
      ready: Number(plot?.readyAt) > 0 && Number(plot.readyAt) <= Date.now()
    }))
  };
  const cookedFood = entries(u.cookedFood).map(item => ({ ...item, key: item.name }));
  const seeds = Object.entries(econ.seeds || {}).map(([key, seed]) => ({
    key, name: String(seed?.name || key).slice(0, 80), cost: Number(seed?.cost) || 0,
    growTime: Number(seed?.growTime) || 0,
    yield: Object.entries(seed?.yield || {}).map(([item, qty]) => ({ name: String(item).slice(0, 50), qty: Number(qty) || 0 }))
  }));
  const cookingRecipes = Object.entries(econ.cookingRecipes || {}).map(([key, recipe]) => ({
    key, name: String(recipe?.name || key).slice(0, 80), gold: Number(recipe?.gold) || 0,
    energy: Number(recipe?.energy) || 0, sellPrice: Number(recipe?.sellPrice) || 0,
    requires: Object.entries(recipe?.requires || {}).map(([item, qty]) => ({ name: String(item).slice(0, 50), qty: Number(qty) || 0 }))
  }));
  const cooldowns = Object.entries(u.cooldowns || {}).map(([name, until]) => ({
    name: String(name).slice(0, 40),
    until: Number(until) || 0,
    remainingMs: Math.max(0, (Number(until) || 0) - Date.now())
  })).filter(item => item.remainingMs > 0).slice(0, 30);
  for (const [name, timestamp, duration] of [
    ['Masmorra solo', u.lastDungeon, 2 * 60 * 60 * 1000],
    ['Chefe', u.lastBoss, 4 * 60 * 60 * 1000],
    ['Arena', u.lastArena, 30 * 60 * 1000]
  ]) {
    const until = (Number(timestamp) || 0) + duration;
    if (until > Date.now()) cooldowns.push({ name, until, remainingMs: until - Date.now() });
  }
  const stats = u.stats && typeof u.stats === 'object' ? u.stats : {};
  const visibleQuests = Array.isArray(u.quests?.daily) && u.quests.daily.length ? u.quests.daily : freshDailyQuests(player.id);
  const quests = visibleQuests.slice(0, 20).map(q => ({
    name: q.name || q.id || 'Missão', progress: Number(q.progress) || 0,
    goal: Number(q.goal) || 0, reward: Number(q.reward) || 0,
    exp: Number(q.exp) || 0, claimed: Boolean(q.claimed)
  }));
  return {
    classCatalog: Object.entries(RPG_CLASSES).map(([id,meta]) => ({
      id, name:meta.name, emoji:meta.emoji, bonus:meta.bonus, skill:meta.skill, skillDesc:meta.skillDesc,
      selected: u.classe === id
    })),
    profile: {
      level: Number(u.level) || 1, exp: Number(u.exp) || 0,
      globalLevel: Number(levelingUser.level) || 1, globalXp: Number(levelingUser.xp) || 0,
      globalNextLevelXp: calculateNextLevelXp(Number(levelingUser.level) || 1), patent: String(levelingUser.patent || 'Iniciante'),
      prestige: Number(typeof u.prestige === 'object' ? u.prestige.level : u.prestige) || 0,
      className: u.classe || 'Aventureiro',
      classBonuses: RPG_CLASSES[u.classe]?.bonus || {},
      clan: clanName, house: houseName,
      streak: Number(u.streak?.count) || 0,
      streakDays: Number(u.streak?.current) || 0,
      streakRewardsAvailable: [7,15,30,60].some(days => (Number(u.streak?.current) || 0) >= days && !(Array.isArray(u.streak?.rewards) && u.streak.rewards.includes(days))),
      reputation: Number(u.reputation?.points) || 0,
      achievements: Object.keys(u.achievements || {}).length,
      hp: Number(u.hp) || 0, maxHp: Number(u.maxHp) || 100, mana: Number(u.mana) || 0,
      maxMana: Number(u.maxMana) || 50, stamina: Number(u.stamina) || 0,
      maxStamina: Number(u.maxStamina) || 100, power: Number(u.power) || 0,
      strength: Number(u.strength) || 0, defense: Number(u.defense) || 0,
      attackBonus: Number(u.attackBonus) || 0, defenseBonus: Number(u.defenseBonus) || 0,
      agility: Number(u.agility) || 0, intelligence: Number(u.intelligence) || 0,
      luck: Number(u.luck) || 0, job: u.job || null
    },
    economy: { wallet: Number(u.wallet) || 0, bank: Number(u.bank) || 0 },
    inventory: entries(u.inventory), items: entries(u.items),
    equipment: Object.entries(u.equipment || {}).map(([slot,key]) => ({
      slot, key: key || null, name: key ? (econ.shop?.[key]?.name || key) : null, enchantLevel: slot === 'weapon' ? (Number(u.enchantments?.[key]) || 0) : 0
    })),
    pickaxe: u.tools?.pickaxe ? {
      tier: String(u.tools.pickaxe.tier || ''), durability: Number(u.tools.pickaxe.dur) || 0,
      max: Number(u.tools.pickaxe.max) || 0, key: String(u.tools.pickaxe.key || '')
    } : null,
    materials: entries(u.materials), ingredients: entries(u.ingredients), tools: entries(u.tools),
    skills: Object.entries(u.skills || {}).map(([name, skill]) => ({
      name, level: Number(typeof skill === 'object' ? skill.level : skill) || 0,
      exp: Number(skill?.exp) || 0
    })),
    properties: Object.entries(econ.propertiesCatalog || {}).map(([key, meta]) => ({
      key, name: String(meta?.name || key), price: Math.max(0, Number(meta?.price) || 0),
      upkeepPerDay: Math.max(0, Number(meta?.upkeepPerDay) || 0),
      incomeGoldPerDay: Math.max(0, Number(meta?.incomeGoldPerDay) || 0),
      incomeMaterialsPerDay: meta?.incomeMaterialsPerDay && typeof meta.incomeMaterialsPerDay === 'object' ? meta.incomeMaterialsPerDay : {},
      owned: Boolean(u.properties?.[key]?.owned), lastCollect: Number(u.properties?.[key]?.lastCollect) || 0
    })),
    farm, cookedFood, seeds, cookingRecipes,
    shop: Object.entries(econ.shop || {}).map(([key,item]) => ({
      key, name: String(item?.name || key).slice(0,80), price: Number(item?.price)||0,
      type: String(item?.type || (SHOP_ITEMS[key] && !SHOP_ITEMS[key].consumable && SHOP_ITEMS[key].type !== 'evolution' ? 'pet_equipment' : (item?.toolType ? 'tool' : 'item'))).slice(0,30),
      slot: item?.slot || null
    })).filter(item => item.price > 0).slice(0,100),
    craftingRecipes: Object.entries(econ.recipes || {}).filter(([key]) => econ.shop?.[key]).map(([key,recipe]) => ({
      key, name: String(econ.shop[key]?.name || key).slice(0,80), gold: Number(recipe?.gold)||0,
      requires: Object.entries(recipe?.requires || {}).map(([name,qty]) => ({name,qty:Number(qty)||0}))
    })).slice(0,100),
    cooldowns,
    clanInfo: (() => {
      const clan = u.clan ? econ.clans?.[u.clan] : null;
      if (!clan) return null;
      return {
        id: String(clan.id || u.clan), name: String(clan.name || 'Clã'),
        leader: String(clan.leader || ''), isLeader: clan.leader === player.id,
        members: (Array.isArray(clan.members) ? clan.members : []).length,
        pendingInvites: (Array.isArray(clan.pendingInvites) ? clan.pendingInvites : []).length,
        createdAt: Number(clan.createdAt) || 0
      };
    })(),
    clanInvites: Object.values(econ.clans || {}).filter(clan => Array.isArray(clan.pendingInvites) && clan.pendingInvites.includes(player.id))
      .slice(0,20).map(clan => ({ id:String(clan.id), name:String(clan.name || clan.id), members:(clan.members || []).length })),
    groupDungeons: {
      catalog: Object.entries(GROUP_DUNGEONS).map(([id,dungeon]) => ({
        id, name:dungeon.name, emoji:dungeon.emoji, level:dungeon.level,
        players:dungeon.players, reward:dungeon.reward, xp:dungeon.xp, boss:dungeon.boss,
        unlocked:(Number(u.level)||1)>=dungeon.level
      })),
      parties: Object.entries(econ.dungeonParties || {}).filter(([,party]) => party?.groupId === player.groupId && party.status === 'waiting')
        .slice(0,30).map(([id,party]) => ({
          id: id.slice(-8), type:party.type, name:GROUP_DUNGEONS[party.type]?.name || party.type,
          emoji:GROUP_DUNGEONS[party.type]?.emoji || '🏰', members:Number(party.members?.length)||0,
          maxMembers:Number(party.maxMembers)||2, isLeader:party.leader === player.id,
          mine:(party.members || []).includes(player.id), leader:party.leader === player.id
        }))
    },
    adventures: {
      dungeons: SOLO_DUNGEONS.filter(dungeon => dungeon.diff <= Math.ceil((Number(u.level) || 1) / 5) + 1).map(dungeon => ({
        id: dungeon.id, name: dungeon.name, emoji: dungeon.emoji, difficulty: dungeon.diff,
        rewardMin: dungeon.reward[0], rewardMax: dungeon.reward[1], exp: dungeon.exp
      })),
      arenas: RPG_ARENAS.filter(arena => arena.minLevel <= (Number(u.level) || 1)).map(arena => ({
        id: arena.id, name: arena.name, minLevel: arena.minLevel, enemies: arena.enemies,
        rewardMin: arena.reward[0], rewardMax: arena.reward[1]
      })),
      bosses: RPG_BOSSES.map(boss => ({
        id: boss.id, name: boss.name, emoji: boss.emoji, hp: boss.hp, attack: boss.attack,
        defense: boss.defense, reward: boss.reward, exp: boss.xp
      }))
    },
    challenges: [u.challenge, u.weeklyChallenge, u.monthlyChallenge].filter(Boolean).slice(0, 3).map(challenge => ({
      name: String(challenge.name || challenge.title || challenge.type || 'Desafio').slice(0, 80),
      progress: Number(challenge.progress) || 0,
      goal: Number(challenge.goal ?? challenge.target) || 0,
      completed: Boolean(challenge.completed || challenge.claimed)
    })),
    pets, quests,
    stats: {
      totalWork: Number(stats.totalWork ?? u.totalWork) || 0, totalMine: Number(stats.totalMine ?? u.totalMine) || 0,
      totalFish: Number(stats.totalFish ?? u.totalFish) || 0, totalHunt: Number(stats.totalHunt ?? u.totalHunt) || 0,
      totalExplore: Number(stats.totalExplore ?? u.totalExplore) || 0, totalCrime: Number(stats.totalCrime ?? u.totalCrime ?? stats.totalCrimes) || 0,
      battlesWon: Number(stats.battlesWon ?? u.battlesWon) || 0, battlesLost: Number(stats.battlesLost ?? u.battlesLost) || 0,
      achievements: Object.keys(u.achievements || {}).length, reputation: Number(u.reputation?.points) || 0,
      streak: Number(u.streak?.count) || 0
    }
  };
}



const SOLO_DUNGEONS = [
  { id:'aranhas', name:'Caverna das Aranhas', diff:1, reward:[1000,2000], exp:100, emoji:'🕷️' },
  { id:'cripta', name:'Cripta dos Mortos', diff:2, reward:[2000,4000], exp:200, emoji:'🧟' },
  { id:'dragao', name:'Covil do Dragão', diff:3, reward:[5000,10000], exp:500, emoji:'🐉' },
  { id:'demonio', name:'Fortaleza Demoníaca', diff:4, reward:[10000,20000], exp:1000, emoji:'👹' }
];
const GROUP_DUNGEONS = {
  floresta:{ emoji:'🌲', name:'Floresta Sombria', level:1, players:2, reward:5000, xp:200, boss:'🐺 Lobo Alfa' },
  caverna:{ emoji:'🕳️', name:'Caverna Cristalina', level:5, players:3, reward:15000, xp:500, boss:'🦇 Morcego Gigante' },
  ruinas:{ emoji:'🏚️', name:'Ruínas Antigas', level:10, players:3, reward:35000, xp:1000, boss:'💀 Esqueleto Rei' },
  vulcao:{ emoji:'🌋', name:'Vulcão Ardente', level:20, players:4, reward:80000, xp:2500, boss:'🔥 Dragão de Fogo' },
  abismo:{ emoji:'🕳️', name:'Abismo Profundo', level:35, players:4, reward:200000, xp:6000, boss:'👹 Demônio Ancião' }
};
const RPG_CLASSES = {
  guerreiro:{name:'Guerreiro',emoji:'⚔️',bonus:{attack:20,defense:10},skill:'Fúria',skillDesc:'+30% dano em duelos'},
  mago:{name:'Mago',emoji:'🧙',bonus:{attack:15,mana:30},skill:'Arcano',skillDesc:'+25% ganho em mineração mágica'},
  arqueiro:{name:'Arqueiro',emoji:'🏹',bonus:{attack:18,speed:15},skill:'Precisão',skillDesc:'+20% chance de crítico'},
  curandeiro:{name:'Clérigo',emoji:'✨',bonus:{defense:15,healing:25},skill:'Cura',skillDesc:'Cura 20% HP após batalhas'},
  ladino:{name:'Assassino',emoji:'🗡️',bonus:{attack:12,luck:20},skill:'Roubo',skillDesc:'+15% ganho em crimes'},
  paladino:{name:'Paladino',emoji:'🛡️',bonus:{defense:25,attack:10},skill:'Proteção',skillDesc:'-20% dano recebido'}
};

const RPG_ARENAS = [
  { id:'bronze', name:'Bronze', minLevel:1, reward:[1000,3000], enemies:3 },
  { id:'prata', name:'Prata', minLevel:5, reward:[3000,7000], enemies:5 },
  { id:'ouro', name:'Ouro', minLevel:10, reward:[7000,15000], enemies:7 },
  { id:'platina', name:'Platina', minLevel:20, reward:[15000,30000], enemies:10 }
];
const RPG_BOSSES = [
  { id:'dragao_anciao', name:'Dragão Ancião', emoji:'🐉', hp:1000, attack:80, defense:50, reward:15000, xp:500 },
  { id:'golem_pedra', name:'Golem de Pedra', emoji:'🗿', hp:1500, attack:60, defense:80, reward:12000, xp:400 },
  { id:'hidra_venenosa', name:'Hidra Venenosa', emoji:'🐍', hp:800, attack:100, defense:30, reward:18000, xp:600 },
  { id:'fenix_sombria', name:'Fênix Sombria', emoji:'🔥', hp:700, attack:90, defense:40, reward:20000, xp:700 },
  { id:'kraken_abissal', name:'Kraken Abissal', emoji:'🦑', hp:1200, attack:70, defense:60, reward:16000, xp:550 }
];

const DEFAULT_SEEDS = {
  trigo:{name:'🌾 Trigo',cost:20,growTime:5*60*1000,yield:{trigo:3}},
  cenoura:{name:'🥕 Cenoura',cost:15,growTime:4*60*1000,yield:{cenoura:2}},
  batata:{name:'🥔 Batata',cost:15,growTime:4*60*1000,yield:{batata:2}},
  tomate:{name:'🍅 Tomate',cost:18,growTime:6*60*1000,yield:{tomate:3}},
  alface:{name:'🥬 Alface',cost:12,growTime:3*60*1000,yield:{alface:2}},
  milho:{name:'🌽 Milho',cost:25,growTime:7*60*1000,yield:{milho:4}},
  arroz:{name:'🌾 Arroz',cost:22,growTime:8*60*1000,yield:{arroz:4}},
  cana:{name:'🌿 Cana-de-açúcar',cost:30,growTime:10*60*1000,yield:{acucar:5}},
  galinha:{name:'🐔 Galinha',cost:35,growTime:15*60*1000,yield:{ovo:2}},
  vaca:{name:'🐄 Vaca',cost:50,growTime:20*60*1000,yield:{queijo:3}}
};
const DEFAULT_RECIPES = {
  pao:{name:'🍞 Pão',requires:{trigo:3},gold:10,sellPrice:50,energy:10},
  sopa:{name:'🍲 Sopa',requires:{cenoura:2,batata:2},gold:15,sellPrice:80,energy:20},
  salada:{name:'🥗 Salada',requires:{alface:2,tomate:2},gold:12,sellPrice:60,energy:15},
  bolo:{name:'🍰 Bolo',requires:{trigo:5,ovo:3},gold:25,sellPrice:120,energy:30},
  pizza:{name:'🍕 Pizza',requires:{trigo:4,tomate:3,queijo:2},gold:35,sellPrice:150,energy:40},
  hamburguer:{name:'🍔 Hambúrguer',requires:{carne:2,trigo:3,alface:1},gold:40,sellPrice:180,energy:50},
  sushi:{name:'🍣 Sushi',requires:{peixe:4,arroz:3},gold:50,sellPrice:200,energy:45},
  macarrao:{name:'🍝 Macarrão',requires:{trigo:3,tomate:2},gold:20,sellPrice:90,energy:25}
};

function performAction(token, action, key, quantity = 1) {
  const access = verify(token);
  if (!access) return { success:false, error:'Link inválido, expirado ou modo RPG desativado.' };
  const econ = loadEconomy();
  const me = getEcoUser(econ, access.uid);
  const now = Date.now();
  const fail = error => ({ success:false, error });
  const ok = message => {
    if (!saveEconomy(econ)) return fail('Não foi possível salvar seu progresso. Tente novamente.');
    return { success:true, message };
  };
  if (!econ.seeds) econ.seeds = { ...DEFAULT_SEEDS };
  if (!econ.cookingRecipes) econ.cookingRecipes = { ...DEFAULT_RECIPES };
  me.wallet = Number(me.wallet) || 0;
  me.ingredients = me.ingredients || {};
  me.cooldowns = me.cooldowns || {};


  const bonuses = applyShopBonuses(me, econ);
  ensureDailyQuests(me, access.uid, now);
  const applyPetDegradation = pets => {
    let changed = false;
    for (const pet of pets) {
      if (!pet.lastUpdate) { pet.lastUpdate = now; changed = true; continue; }
      const hoursPassed = (now - pet.lastUpdate) / 3600000;
      if (hoursPassed < 1) continue;
      const hungerDegrade = Math.floor(hoursPassed * (100 / 24));
      const moodDegrade = Math.floor(hoursPassed * (100 / 48));
      pet.hunger = Math.max(0, (pet.hunger ?? 100) - hungerDegrade);
      pet.mood = Math.max(0, (pet.mood ?? 100) - moodDegrade);
      if (pet.hunger < 30) pet.mood = Math.max(0, pet.mood - Math.floor(hoursPassed * 5));
      if (pet.hunger === 0 && hoursPassed >= 2) {
        const hpLoss = Math.floor(hoursPassed * ((pet.maxHp || 100) * 0.02));
        pet.hp = Math.max(1, (pet.hp || pet.maxHp || 100) - hpLoss);
      }
      pet.lastUpdate = now; changed = true;
    }
    return changed;
  };
  if (action === 'set_class') {
    const selected = RPG_CLASSES[String(key || '').toLowerCase()];
    if (!selected) return fail('Classe inválida.');
    if (me.classe === String(key).toLowerCase()) return fail('Essa classe já está selecionada.');
    const cost = me.classe ? 50000 : 0;
    if (me.wallet < cost) return fail('Você precisa de ' + cost.toLocaleString('pt-BR') + ' moedas para trocar de classe.');
    me.wallet -= cost;
    me.classe = String(key).toLowerCase();
    me.classeBonuses = { ...selected.bonus };
    return ok('Classe alterada para ' + selected.name + (cost ? '. Foram descontadas 50.000 moedas.' : '. Sua primeira classe é grátis.') );
  }
  if (action === 'buy_property') {
    const property = econ.propertiesCatalog?.[key];
    if (!property) return fail('Propriedade não encontrada.');
    if (me.properties?.[key]?.owned) return fail('Você já possui essa propriedade.');
    const price = Math.max(0, Number(property.price) || 0);
    if (me.wallet < price) return fail('Saldo insuficiente para comprar essa propriedade.');
    me.wallet -= price;
    me.properties = me.properties || {};
    me.properties[key] = { owned: true, lastCollect: now };
    return ok('Você comprou ' + (property.name || key) + '!');
  }
  if (action === 'collect_property') {
    const owned = Object.entries(me.properties || {}).filter(([propertyKey, value]) => value?.owned && econ.propertiesCatalog?.[propertyKey]);
    if (!owned.length) return fail('Você não possui propriedades para coletar.');
    const collections = owned.map(([propertyKey, value]) => {
      const property = econ.propertiesCatalog[propertyKey];
      const days = Math.max(1, Math.ceil((now - (Number(value.lastCollect) || now)) / 86400000));
      return { propertyKey, value, property, days, upkeep: Math.max(0, Number(property.upkeepPerDay) || 0) * days };
    });
    const totalUpkeep = collections.reduce((sum, item) => sum + item.upkeep, 0);
    if (me.wallet < totalUpkeep) return fail('Saldo insuficiente para pagar a manutenção das propriedades (' + totalUpkeep.toLocaleString('pt-BR') + ' moedas).');
    let totalGold = 0;
    const materials = {};
    for (const item of collections) {
      totalGold += Math.max(0, Number(item.property.incomeGoldPerDay) || 0) * item.days;
      for (const [material, amount] of Object.entries(item.property.incomeMaterialsPerDay || {})) {
        materials[material] = (materials[material] || 0) + Math.max(0, Number(amount) || 0) * item.days;
      }
      item.value.lastCollect = now;
    }
    me.wallet = me.wallet - totalUpkeep + totalGold;
    for (const [material, amount] of Object.entries(materials)) giveMaterial(me, material, amount);
    const materialText = Object.entries(materials).map(([name, amount]) => name + ' ×' + amount).join(', ');
    return ok('Coleta concluída: +' + totalGold.toLocaleString('pt-BR') + ' moedas, manutenção -' + totalUpkeep.toLocaleString('pt-BR') + ' moedas' + (materialText ? '; materiais: ' + materialText : '') + '.');
  }
  if (action === 'dungeon_solo') {
    const level = Math.max(1, Number(me.level) || 1);
    const cooldown = 2 * 60 * 60 * 1000;
    const elapsed = now - (Number(me.lastDungeon) || 0);
    if (elapsed < cooldown) return fail('Aguarde ' + Math.ceil((cooldown - elapsed) / 60000) + ' minutos para outra masmorra.');
    const available = SOLO_DUNGEONS.filter(dungeon => dungeon.diff <= Math.ceil(level / 5) + 1);
    const dungeon = available.find(item => item.id === key);
    if (!dungeon) return fail('Masmorra inválida ou bloqueada pelo seu nível.');
    const classBonus = RPG_CLASSES[me.classe]?.bonus || {};
    const power = (Number(me.power) || 100) + (Number(me.attackBonus) || 0) + (Number(classBonus.attack) || 0);
    const defense = (Number(me.defense) || 0) + (Number(classBonus.defense) || 0);
    const chance = Math.max(0, Math.min(0.95, 0.7 - dungeon.diff * 0.1 + power / 1000 + defense / 2000));
    const won = Math.random() < chance;
    me.lastDungeon = now;
    if (won) {
      const reward = Math.floor(Math.random() * (dungeon.reward[1] - dungeon.reward[0])) + dungeon.reward[0];
      me.wallet += reward;
      me.exp = (Number(me.exp) || 0) + dungeon.exp;
      let levels = 0;
      while ((Number(me.level) || 1) <= 100) {
        const needed = 100 * Math.pow(1.5, (Number(me.level) || 1) - 1);
        if (me.exp < needed) break;
        me.exp -= needed;
        me.level = (Number(me.level) || 1) + 1;
        levels++;
      }
      updateQuestProgress(me, 'dungeon', 1);
      me.stats = me.stats || {};
      me.stats.dungeonsCompleted = (Number(me.stats.dungeonsCompleted) || 0) + 1;
      return ok('Vitória na ' + dungeon.name + '! +' + reward.toLocaleString('pt-BR') + ' moedas, +' + dungeon.exp + ' EXP.' + (levels ? ' Você subiu ' + levels + ' nível(is)!' : ''));
    }
    return ok('Você foi derrotado na ' + dungeon.name + '. Não recebeu recompensa; a próxima tentativa estará disponível em 2 horas.');
  }
  if (action === 'create_clan') {
    const name = String(key || '').trim();
    if (me.clan) return fail('Você já pertence a um clã.');
    if (name.length < 3 || name.length > 24) return fail('O nome do clã precisa ter entre 3 e 24 caracteres.');
    const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    if (Object.values(econ.clans || {}).some(clan => normalize(clan.name) === normalize(name))) return fail('Já existe um clã com esse nome.');
    const cost = 20000;
    if (me.wallet < cost) return fail('Você precisa de 20.000 moedas para criar um clã.');
    me.wallet -= cost;
    econ.clans = econ.clans || {};
    let nextId = Math.max(1, Number(econ.clanCounter) || 1);
    while (econ.clans['clan_' + nextId]) nextId++;
    econ.clanCounter = nextId + 1;
    const id = 'clan_' + nextId;
    econ.clans[id] = { id, name, leader:access.uid, members:[access.uid], pendingInvites:[], createdAt:now };
    me.clan = id;
    return ok('Clã ' + name + ' criado! Foram descontadas 20.000 moedas.');
  }
  if (action === 'clan_accept' || action === 'clan_decline') {
    const clan = econ.clans?.[key];
    if (!clan || !Array.isArray(clan.pendingInvites) || !clan.pendingInvites.includes(access.uid)) return fail('Convite não encontrado ou expirado.');
    if (action === 'clan_accept') {
      if (me.clan) return fail('Você já pertence a um clã. Saia dele antes de aceitar outro convite.');
      clan.members = Array.isArray(clan.members) ? clan.members : [];
      if (!clan.members.includes(access.uid)) clan.members.push(access.uid);
      me.clan = clan.id;
      clan.pendingInvites = clan.pendingInvites.filter(id => id !== access.uid);
      return ok('Você entrou para o clã ' + clan.name + '!');
    }
    clan.pendingInvites = clan.pendingInvites.filter(id => id !== access.uid);
    return ok('Você recusou o convite do clã ' + clan.name + '.');
  }
  if (action === 'clan_leave') {
    if (!me.clan || !econ.clans?.[me.clan]) {
      me.clan = null;
      return ok('Você não estava em um clã ativo.');
    }
    const clan = econ.clans[me.clan];
    clan.members = Array.isArray(clan.members) ? clan.members : [];
    if (clan.leader === access.uid) {
      const remaining = clan.members.filter(id => id !== access.uid);
      if (remaining.length) {
        clan.leader = remaining[0];
        clan.members = remaining;
        me.clan = null;
        return ok('Você saiu do clã e a liderança foi transferida.');
      }
      for (const member of clan.members) {
        const user = getEcoUser(econ, member);
        if (user.clan === clan.id) user.clan = null;
      }
      delete econ.clans[clan.id];
      me.clan = null;
      return ok('Você saiu e o clã foi dissolvido por não haver outros membros.');
    }
    clan.members = clan.members.filter(id => id !== access.uid);
    me.clan = null;
    for (const other of Object.values(econ.clans || {})) {
      if (Array.isArray(other.pendingInvites)) other.pendingInvites = other.pendingInvites.filter(id => id !== access.uid);
    }
    return ok('Você saiu do clã.');
  }
  if (action === 'party_create') {
    const dungeon = GROUP_DUNGEONS[key];
    if (!dungeon) return fail('Dungeon de grupo inválida.');
    if ((Number(me.level)||1) < dungeon.level) return fail('Você precisa ser nível ' + dungeon.level + '+ para criar essa dungeon.');
    econ.dungeonParties = econ.dungeonParties || {};
    for (const party of Object.values(econ.dungeonParties)) {
      if (party?.groupId === access.gid && (party.members || []).includes(access.uid)) return fail('Você já está em uma party neste grupo.');
    }
    const id = 'party_' + access.gid.replace(/\D/g,'').slice(-6) + '_' + now + '_' + crypto.randomBytes(4).toString('hex');
    econ.dungeonParties[id] = {
      id, type:key, leader:access.uid, members:[access.uid], maxMembers:dungeon.players,
      created:now, status:'waiting', groupId:access.gid
    };
    return ok('Party criada para ' + dungeon.name + '. ID: ' + id.slice(-8) + '. Convide outros jogadores do mesmo grupo para entrar.');
  }
  if (action === 'party_join') {
    econ.dungeonParties = econ.dungeonParties || {};
    const found = Object.entries(econ.dungeonParties).find(([id,party]) => id.endsWith(String(key).slice(-8)) && party?.groupId === access.gid && party.status === 'waiting');
    if (!found) return fail('Party não encontrada neste grupo ou já iniciada.');
    const [id,party] = found;
    const dungeon = GROUP_DUNGEONS[party.type];
    if (!dungeon) return fail('Tipo de dungeon inválido.');
    if ((party.members || []).includes(access.uid)) return fail('Você já está nesta party.');
    if ((party.members || []).length >= party.maxMembers) return fail('Party está cheia.');
    if ((Number(me.level)||1) < dungeon.level) return fail('Você precisa ser nível ' + dungeon.level + '+ para entrar.');
    for (const other of Object.values(econ.dungeonParties)) {
      if (other?.groupId === access.gid && (other.members || []).includes(access.uid)) return fail('Você já está em outra party neste grupo.');
    }
    party.members.push(access.uid);
    return ok('Você entrou na party de ' + dungeon.name + ' (' + party.members.length + '/' + party.maxMembers + ').');
  }
  if (action === 'party_leave') {
    econ.dungeonParties = econ.dungeonParties || {};
    const found = Object.entries(econ.dungeonParties).find(([,party]) => party?.groupId === access.gid && (party.members || []).includes(access.uid) && party.status === 'waiting');
    if (!found) return fail('Você não está em uma party aguardando neste grupo.');
    const [id,party] = found;
    if (party.leader === access.uid) {
      delete econ.dungeonParties[id];
      return ok('Party encerrada pelo líder.');
    }
    party.members = party.members.filter(member => member !== access.uid);
    return ok('Você saiu da party.');
  }
  if (action === 'party_start') {
    econ.dungeonParties = econ.dungeonParties || {};
    const found = Object.entries(econ.dungeonParties).find(([,party]) => party?.groupId === access.gid && party.leader === access.uid && party.status === 'waiting');
    if (!found) return fail('Você não lidera uma party aguardando neste grupo.');
    const [id,party] = found;
    const dungeon = GROUP_DUNGEONS[party.type];
    if (!dungeon || (party.members || []).length < 2) return fail('São necessários pelo menos 2 membros para iniciar.');
    let totalPower = 0;
    for (const member of party.members) {
      const user = getEcoUser(econ, member);
      totalPower += (Number(user.power)||100) + ((Number(user.level)||1)*10);
    }
    const bossPower = dungeon.level * 100 + dungeon.players * 50;
    const chance = Math.min(95, Math.max(20, (totalPower / bossPower) * 50 + 25));
    const victory = Math.random() * 100 < chance;
    let message;
    if (victory) {
      const goldEach = Math.floor(dungeon.reward / party.members.length);
      const xpEach = Math.floor(dungeon.xp / party.members.length);
      for (const member of party.members) {
        const user = getEcoUser(econ, member);
        user.wallet = (Number(user.wallet)||0) + goldEach;
        user.exp = (Number(user.exp)||0) + xpEach;
        updateQuestProgress(user, 'dungeon', 1);
      }
      message = 'Vitória em ' + dungeon.name + '! Cada integrante recebeu ' + goldEach.toLocaleString('pt-BR') + ' moedas e ' + xpEach + ' EXP.';
    } else {
      message = 'Derrota em ' + dungeon.name + '. O grupo não recebeu recompensas desta vez.';
    }
    delete econ.dungeonParties[id];
    return ok(message);
  }
  if (action === 'arena_fight') {
    const cooldown = 30 * 60 * 1000;
    const elapsed = now - (Number(me.lastArena) || 0);
    if (elapsed < cooldown) return fail('Aguarde ' + Math.ceil((cooldown - elapsed) / 60000) + ' minutos para voltar à arena.');
    const level = Math.max(1, Number(me.level) || 1);
    const arena = RPG_ARENAS.filter(item => item.minLevel <= level).find(item => item.id === key);
    if (!arena) return fail('Arena bloqueada ou inválida para seu nível.');
    const wins = Math.floor(Math.random() * (arena.enemies + 1));
    me.lastArena = now;
    me.stats = me.stats || {};
    if (wins >= arena.enemies * 0.7) {
      const reward = Math.floor(Math.random() * (arena.reward[1] - arena.reward[0])) + arena.reward[0];
      const exp = arena.enemies * 50;
      me.wallet += reward;
      me.exp = (Number(me.exp) || 0) + exp;
      me.battlesWon = (Number(me.battlesWon) || 0) + Math.floor(arena.enemies * 0.7);
      me.stats.battlesWon = (Number(me.stats.battlesWon) || 0) + Math.floor(arena.enemies * 0.7);
      return ok('Vitória na Arena ' + arena.name + '! Você derrotou ' + wins + '/' + arena.enemies + ' inimigos. +' + reward.toLocaleString('pt-BR') + ' moedas e +' + exp + ' EXP.');
    }
    const loss = Math.floor(me.wallet * 0.08);
    me.wallet = Math.max(0, me.wallet - loss);
    me.battlesLost = (Number(me.battlesLost) || 0) + 1;
    me.stats.battlesLost = (Number(me.stats.battlesLost) || 0) + 1;
    return ok('Derrota na Arena ' + arena.name + '. Você derrotou ' + wins + '/' + arena.enemies + ' inimigos e perdeu ' + loss.toLocaleString('pt-BR') + ' moedas.');
  }
  if (action === 'boss_fight') {
    const cooldown = 4 * 60 * 60 * 1000;
    const elapsed = now - (Number(me.lastBoss) || 0);
    if (elapsed < cooldown) return fail('Aguarde ' + Math.ceil((cooldown - elapsed) / 60000) + ' minutos para enfrentar outro chefe.');
    const boss = RPG_BOSSES.find(item => item.id === key);
    if (!boss) return fail('Chefe inválido.');
    const classBonus = RPG_CLASSES[me.classe]?.bonus || {};
    const playerPower = (Number(me.power) || 100) + (Number(me.level) || 1) * 10
      + (Number(me.attackBonus) || 0) + (Number(classBonus.attack) || 0);
    const playerDefense = (Number(me.defense) || 0) + (Number(classBonus.defense) || 0);
    let bossHp = boss.hp;
    let playerHp = 100 + (Number(me.level) || 1) * 5 + Math.floor(playerDefense * 0.5);
    let turns = 0;
    while (bossHp > 0 && playerHp > 0 && turns < 15) {
      const critical = me.classe === 'arqueiro' && Math.random() < 0.2;
      let damage = Math.max(10, Math.floor(playerPower * 0.3 + Math.random() * 30 - boss.defense * 0.2));
      if (me.classe === 'guerreiro') damage = Math.floor(damage * 1.3);
      bossHp -= critical ? Math.floor(damage * 1.5) : damage;
      if (bossHp <= 0) break;
      let incoming = Math.max(5, boss.attack - Math.floor(playerPower * 0.1) + Math.floor(Math.random() * 20) - Math.floor(playerDefense * 0.2));
      if (me.classe === 'paladino') incoming = Math.floor(incoming * 0.8);
      playerHp -= Math.max(3, incoming);
      turns++;
    }
    if (me.classe === 'curandeiro') playerHp = Math.min(100 + (Number(me.level) || 1) * 5, playerHp + Math.floor((100 + (Number(me.level) || 1) * 5) * 0.2));
    me.hp = Math.max(0, playerHp);
    me.lastBoss = now;
    me.stats = me.stats || {};
    if (bossHp <= 0) {
      me.wallet += boss.reward;
      me.exp = (Number(me.exp) || 0) + boss.xp;
      me.stats.bossesDefeated = (Number(me.stats.bossesDefeated) || 0) + 1;
      let levels = 0;
      while ((Number(me.level) || 1) <= 100) {
        const needed = 100 * Math.pow(1.5, (Number(me.level) || 1) - 1);
        if (me.exp < needed) break;
        me.exp -= needed;
        me.level = (Number(me.level) || 1) + 1;
        levels++;
      }
      return ok('Vitória! Você derrotou ' + boss.emoji + ' ' + boss.name + '. +' + boss.reward.toLocaleString('pt-BR') + ' moedas e +' + boss.xp + ' EXP.' + (levels ? ' Subiu ' + levels + ' nível(is)!' : ''));
    }
    return ok('Derrota! ' + boss.name + ' venceu desta vez. Você resistiu até ' + Math.max(0, playerHp) + ' HP; tente novamente após o intervalo de 4 horas.');
  }
  if (action === 'claim_quests') {
    const available = me.quests.daily.filter(q => Number(q.progress) >= Number(q.goal) && !q.claimed);
    const total = available.reduce((sum,q) => sum + Math.max(0, Number(q.reward) || 0), 0);
    const expTotal = available.reduce((sum,q) => sum + Math.max(0, Number(q.exp) || 0), 0);
    me.streak = me.streak && typeof me.streak === 'object' ? me.streak : { current: 0, rewards: [] };
    if (!Array.isArray(me.streak.rewards)) me.streak.rewards = [];
    const streakRewards = [{days:7,amount:10000},{days:15,amount:25000},{days:30,amount:100000},{days:60,amount:500000}];
    let streakTotal = 0;
    for (const reward of streakRewards) {
      if ((Number(me.streak.current) || 0) >= reward.days && !me.streak.rewards.includes(reward.days)) {
        me.wallet += reward.amount;
        me.streak.rewards.push(reward.days);
        streakTotal += reward.amount;
      }
    }
    if (!available.length && !streakTotal) return fail('Ainda não há recompensas prontas para resgatar. Suas missões diárias já estão disponíveis.');
    me.wallet += total;
    let levelsGained = 0;
    if (expTotal > 0) {
      const levelingData = loadLevelingSafe();
      const levelingUser = getLevelingUser(levelingData, access.uid);
      levelingUser.level = Math.max(1, Math.floor(Number(levelingUser.level) || 1));
      levelingUser.xp = Math.max(0, Number(levelingUser.xp) || 0) + expTotal;
      while (levelingUser.xp >= calculateNextLevelXp(levelingUser.level)) {
        levelingUser.xp -= calculateNextLevelXp(levelingUser.level);
        levelingUser.level++;
        levelsGained++;
      }
      levelingUser.patent = getPatent(levelingUser.level, levelingData.patents || DEFAULT_PATENTS);
      if (!saveLevelingSafe(levelingData)) return fail('Não foi possível salvar sua experiência. Tente novamente.');
    }
    for (const quest of available) quest.claimed = true;
    const saved = saveEconomy(econ);
    if (!saved) return fail('Não foi possível salvar suas recompensas. Contate um administrador antes de tentar novamente.');
    return {success:true,message:'Recompensas resgatadas: '+total.toLocaleString('pt-BR')+' moedas de missões, '+streakTotal.toLocaleString('pt-BR')+' moedas de streak e '+expTotal+' EXP.'+(levelsGained?' Você subiu '+levelsGained+' nível(is)!':'')};
  }
  if (action === 'feed_pet' || action === 'train_pet') {
    me.pets = Array.isArray(me.pets) ? me.pets : [];
    if (!me.pets.length) return fail('Você ainda não tem pets.');
    const index = Math.floor(Number(key) - 1);
    if (!Number.isInteger(index) || index < 0 || index >= me.pets.length) return fail('Pet inválido.');
    const changed = applyPetDegradation(me.pets);
    const pet = me.pets[index];
    if (action === 'feed_pet') {
      const cost = 100;
      if (me.wallet < cost) { if (changed) saveEconomy(econ); return fail('Você precisa de 100 moedas para comprar comida.'); }
      if ((Number(pet.hunger) || 0) >= 100) { if (changed) saveEconomy(econ); return fail('Esse pet já está satisfeito.'); }
      me.wallet -= cost;
      const hungerGain = 30 + Math.floor(Math.random() * 20);
      pet.hunger = Math.min(100, (Number(pet.hunger) || 0) + hungerGain);
      pet.mood = Math.min(100, (Number(pet.mood) || 0) + 10);
      pet.lastUpdate = now;
      if ((Number(pet.hp) || 0) < (Number(pet.maxHp) || 100)) pet.hp = Math.min(pet.maxHp, (Number(pet.hp) || 0) + Math.floor((Number(pet.maxHp) || 100) * 0.1));
      return ok(pet.name+' foi alimentado. Fome +'+hungerGain+', humor +10.');
    }
    if ((Number(pet.hunger) || 0) < 30) { if (changed) saveEconomy(econ); return fail(pet.name+' está com muita fome. Alimente-o primeiro.'); }
    if (pet.lastTrain && now - pet.lastTrain < 3600000) { if (changed) saveEconomy(econ); return fail('Esse pet está cansado. Aguarde '+Math.ceil((3600000-(now-pet.lastTrain))/60000)+' minutos.'); }
    const expGain = 50 + Math.floor(Math.random() * 30);
    pet.exp = (Number(pet.exp) || 0) + expGain;
    pet.hunger = Math.max(0, (Number(pet.hunger) || 0) - 20);
    pet.lastTrain = now;
    updateQuestProgress(me, 'train_pet', 1);
    let message = pet.name+' treinou e ganhou '+expGain+' EXP.';
    if (pet.exp >= (Number(pet.level) || 1) * 100) {
      const atkGain = 2 + Math.floor(Math.random() * 3);
      const defGain = 1 + Math.floor(Math.random() * 2);
      const hpGain = 10 + Math.floor(Math.random() * 10);
      pet.level = (Number(pet.level) || 1) + 1;
      pet.attack = (Number(pet.attack) || 0) + atkGain;
      pet.defense = (Number(pet.defense) || 0) + defGain;
      pet.maxHp = (Number(pet.maxHp) || 100) + hpGain;
      pet.hp = pet.maxHp; pet.exp = 0;
      message += ' Subiu para o nível '+pet.level+'!';
    }
    return ok(message);
  }
  if (action === 'equip_pet' || action === 'unequip_pet') {
    me.pets = Array.isArray(me.pets) ? me.pets : [];
    const parts = String(key || '').split(':');
    const index = Math.floor(Number(parts[0]) - 1);
    const requested = parts.slice(1).join(':').trim().toLowerCase();
    if (!Number.isInteger(index) || index < 0 || index >= me.pets.length) return fail('Pet inválido.');
    const pet = me.pets[index];
    pet.equipment = pet.equipment && typeof pet.equipment === 'object' ? pet.equipment : {};
    me.inventory = me.inventory && typeof me.inventory === 'object' ? me.inventory : {};
    if (action === 'unequip_pet') {
      const slot = requested || 'accessory';
      const itemId = pet.equipment[slot];
      if (!itemId) return fail('Esse pet não tem equipamento nesse espaço.');
      me.inventory[itemId] = (Number(me.inventory[itemId]) || 0) + 1;
      delete pet.equipment[slot];
      return ok('Equipamento removido de ' + pet.name + ' e devolvido ao inventário.');
    }
    if (!requested) return fail('Escolha um equipamento do inventário.');
    const foundItemId = Object.keys(me.inventory).find(id => id.toLowerCase() === requested && Number(me.inventory[id]) > 0);
    if (!foundItemId) return fail('Você não possui esse item no inventário.');
    const item = econ.shop?.[foundItemId];
    if (!item || !SHOP_ITEMS[foundItemId] || SHOP_ITEMS[foundItemId].consumable || SHOP_ITEMS[foundItemId].type === 'evolution') {
      return fail('Esse item não é um equipamento de pet compatível com as batalhas.');
    }
    let slot = item.slot || 'weapon';
    if (!['weapon','armor','shield','accessory','potion'].includes(slot)) return fail('Espaço de equipamento inválido.');
    const previous = pet.equipment[slot];
    if (previous) me.inventory[previous] = (Number(me.inventory[previous]) || 0) + 1;
    pet.equipment[slot] = foundItemId;
    me.inventory[foundItemId] = Number(me.inventory[foundItemId]) - 1;
    return ok((item.name || foundItemId) + ' equipado em ' + pet.name + ' (' + slot + ').');
  }
  if (action === 'enchant') {
    const weaponKey = me.equipment?.weapon;
    if (!weaponKey) return fail('Você não tem uma arma equipada.');
    const weapon = econ.shop?.[weaponKey];
    if (!weapon || weapon.type !== 'equipment' || weapon.slot !== 'weapon') return fail('A arma equipada não foi encontrada na loja.');
    me.enchantments = me.enchantments && typeof me.enchantments === 'object' ? me.enchantments : {};
    const level = Math.max(0, Number(me.enchantments[weaponKey]) || 0);
    if (level >= 10) return fail('Sua arma já está no encantamento máximo (+10).');
    const cost = (level + 1) * 5000;
    const crystals = (level + 1) * 3;
    if (me.wallet < cost) return fail('Você precisa de ' + cost.toLocaleString('pt-BR') + ' moedas.');
    if ((Number(me.materials?.cristal) || 0) < crystals) return fail('Você precisa de ' + crystals + ' cristais.');
    me.wallet -= cost;
    me.materials.cristal -= crystals;
    const chance = Math.max(30, 90 - level * 6);
    if (Math.random() * 100 < chance) {
      me.enchantments[weaponKey] = level + 1;
      recalcEquipmentBonuses(me, econ.shop);
      return ok('Encantamento realizado! ' + weapon.name + ' +' + (level + 1) + ' • ATK +' + ((level + 1) * 5) + '.');
    }
    if (level >= 5 && Math.random() < 0.3) {
      me.equipment.weapon = null;
      delete me.enchantments[weaponKey];
      recalcEquipmentBonuses(me, econ.shop);
      return ok('Falha crítica! ' + weapon.name + ' foi destruída. Moedas e cristais foram consumidos.');
    }
    return ok('O encantamento falhou. A arma permaneceu intacta; moedas e cristais foram consumidos.');
  }
  if (action === 'dismantle') {
    const itemKey = String(key || '').trim().toLowerCase();
    const foundItem = Object.keys(me.inventory || {}).find(id => id.toLowerCase() === itemKey && Number(me.inventory[id]) > 0);
    if (!foundItem) return fail('Você não possui esse item no inventário.');
    me.inventory[foundItem] = Number(me.inventory[foundItem]) - 1;
    me.materials = me.materials || {};
    const gained = {};
    for (const material of ['ferro','madeira','couro','cristal']) {
      const amount = 1 + Math.floor(Math.random() * 5);
      me.materials[material] = (Number(me.materials[material]) || 0) + amount;
      gained[material] = amount;
    }
    return ok('Item desmontado! Materiais: ' + Object.entries(gained).map(([name,amount]) => name + ' +' + amount).join(', ') + '.');
  }
  if (action === 'craft') {
    const recipe=econ.recipes?.[key];
    if(!recipe)return fail('Receita de fabricação não encontrada.');
    const requirements=recipe.requires||{};
    for(const [material,qty] of Object.entries(requirements)) if((Number(me.materials?.[material])||0)<qty)return fail('Materiais insuficientes: '+material+' ×'+qty+'.');
    const gold=Number(recipe.gold)||0;
    if(me.wallet<gold)return fail('Moedas insuficientes para fabricar.');
    const item=econ.shop?.[key];
    if(!item)return fail('Este item não está disponível na loja para fabricação.');
    me.materials=me.materials||{};
    for(const [material,qty] of Object.entries(requirements))me.materials[material]-=qty;
    me.wallet-=gold;
    if(item.type==='tool' && item.toolType==='pickaxe'){
      me.tools=me.tools||{};
      me.tools.pickaxe={tier:item.tier,dur:item.durability,max:item.durability,key};
    } else {
      me.inventory=me.inventory||{};
      me.inventory[key]=(Number(me.inventory[key])||0)+1;
    }
    addSkillXP(me,'forging',1); updateChallenge(me,'forge',1,true); updatePeriodChallenge(me,'forge',1,true);
    updateQuestProgress(me,'forge',1);
    return ok(item.type==='tool' && item.toolType==='pickaxe' ? 'Picareta fabricada e equipada: '+(item.name||key)+'.' : 'Item fabricado: '+(item.name||key)+'.');
  }
  if (action === 'buy') {
    const item=econ.shop?.[key];
    if(!item)return fail('Item não encontrado na loja.');
    const price=Number(item.price)||0;
    const qty=Math.max(1,Math.min(10,Math.floor(Number(quantity)||1)));
    if(!Number.isFinite(price)||price<=0)return fail('Preço inválido para este item.');
    if(item.type==='tool' && item.toolType==='pickaxe' && qty!==1)return fail('Picaretas são compradas uma por vez e equipadas automaticamente.');
    if(me.wallet<price*qty)return fail('Moedas insuficientes para comprar.');
    me.wallet-=price*qty;
    if(item.type==='tool' && item.toolType==='pickaxe'){
      me.tools=me.tools||{};
      me.tools.pickaxe={tier:item.tier,dur:item.durability,max:item.durability,key};
    } else {
      me.inventory=me.inventory||{};
      me.inventory[key]=(Number(me.inventory[key])||0)+qty;
    }
    return ok(item.type==='tool' && item.toolType==='pickaxe' ? 'Picareta comprada e equipada: '+(item.name||key)+'.' : 'Compra realizada: '+qty+' × '+(item.name||key)+'.');
  }
  if (action === 'equip') {
    const item=econ.shop?.[key];
    if(!item || item.type!=='equipment' || !item.slot)return fail('Esse item não pode ser equipado.');
    me.inventory=me.inventory||{};
    me.equipment=me.equipment||{weapon:null,armor:null,helmet:null,boots:null,shield:null,accessory:null};
    if((Number(me.inventory[key])||0)<1)return fail('Você não possui esse item no inventário.');
    const slot=item.slot;
    const previous=me.equipment[slot];
    if(previous)me.inventory[previous]=(Number(me.inventory[previous])||0)+1;
    me.inventory[key]--;
    me.equipment[slot]=key;
    recalcEquipmentBonuses(me,econ.shop);
    return ok('Equipado: '+(item.name||key)+'.'+(previous?' Item anterior devolvido ao inventário.':''));
  }
  if (action === 'unequip') {
    const aliases={arma:'weapon',weapon:'weapon',armadura:'armor',armor:'armor',elmo:'helmet',helmet:'helmet',botas:'boots',boots:'boots',escudo:'shield',shield:'shield',acessorio:'accessory',anel:'accessory',accessory:'accessory'};
    const slot=aliases[String(key||'').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g,'')];
    if(!slot)return fail('Slot inválido. Use arma, armadura, elmo, botas, escudo ou acessório.');
    me.equipment=me.equipment||{};
    const itemKey=me.equipment[slot];
    if(!itemKey)return fail('Não há equipamento nesse slot.');
    me.inventory=me.inventory||{};
    me.inventory[itemKey]=(Number(me.inventory[itemKey])||0)+1;
    me.equipment[slot]=null;
    recalcEquipmentBonuses(me,econ.shop);
    return ok('Equipamento devolvido ao inventário: '+(econ.shop?.[itemKey]?.name||itemKey)+'.');
  }
  if (action === 'repair') {
    const pk=me.tools?.pickaxe;
    if(!pk)return fail('Você não tem picareta equipada.');
    const kits=Number(me.inventory?.repairkit)||0;
    if(kits<1)return fail('Você não tem Kit de Reparos. Compre na loja.');
    const repair=Number(econ.shop?.repairkit?.effect?.repair)||40;
    const max=Number(pk.max)||(pk.tier==='bronze'?20:pk.tier==='ferro'?60:pk.tier==='diamante'?150:Number(pk.dur)||0);
    if((Number(pk.dur)||0)>=max)return fail('Sua picareta já está com durabilidade máxima.');
    pk.dur=Math.min(max,(Number(pk.dur)||0)+repair);
    pk.max=max; me.inventory.repairkit=kits-1;
    return ok('Picareta reparada: '+pk.dur+'/'+max+'. Kit consumido.');
  }
  if (action === 'fish') {
    const cd = Number(me.cooldowns.fish) || 0;
    if (now < cd) return fail('Aguarde '+Math.ceil((cd-now)/60000)+' min para pescar novamente.');
    const base = 80 + Math.floor(Math.random()*121);
    const bonus = Math.floor(base*((bonuses.fishBonus||0)+getSkillBonus(me,'fishing')));
    const total = base+bonus, fishQty = 2+Math.floor(Math.random()*3);
    me.wallet += total; me.cooldowns.fish = now+12*60*1000;
    me.ingredients.peixe = (Number(me.ingredients.peixe)||0)+fishQty;
    addSkillXP(me,'fishing',1); updateChallenge(me,'fish',1,true); updatePeriodChallenge(me,'fish',1,true);
    me.stats=me.stats||{}; me.stats.totalFish=(me.stats.totalFish||0)+1; me.stats.fishCount=(me.stats.fishCount||0)+1;
    return ok('Você pescou! +'+total+' moedas e +'+fishQty+' peixes.');
  }
  if (action === 'explore') {
    const cd=Number(me.cooldowns.explore)||0;
    if(now<cd) return fail('Aguarde '+Math.ceil((cd-now)/60000)+' min para explorar novamente.');
    const base=100+Math.floor(Math.random()*151);
    const bonus=Math.floor(base*((bonuses.exploreBonus||0)+getSkillBonus(me,'exploring')));
    const total=base+bonus; me.wallet+=total; me.cooldowns.explore=now+15*60*1000;
    addSkillXP(me,'exploring',1); updateChallenge(me,'explore',1,true); updatePeriodChallenge(me,'explore',1,true);
    me.stats=me.stats||{}; me.stats.totalExplore=(me.stats.totalExplore||0)+1; me.stats.exploreCount=(me.stats.exploreCount||0)+1;
    const drops={};
    if(Math.random()<0.6)drops.madeira=1+Math.floor(Math.random()*3);
    if(Math.random()<0.3)drops.corda=1;
    if(Math.random()<0.4)drops.linha=1+Math.floor(Math.random()*2);
    if(Math.random()<0.2)drops.cristal=1;
    for(const [mat,qty] of Object.entries(drops))giveMaterial(me,mat,qty);
    return ok('Você explorou! +'+total+' moedas. Materiais: '+(Object.entries(drops).map(([k,v])=>k+' ×'+v).join(', ')||'nenhum')+'.');
  }
  if (action === 'hunt') {
    const cd=Number(me.cooldowns.hunt)||0;
    if(now<cd) return fail('Aguarde '+Math.ceil((cd-now)/60000)+' min para caçar novamente.');
    const base=22+Math.floor(Math.random()*34);
    const bonus=Math.floor(base*((bonuses.huntBonus||0)+getSkillBonus(me,'hunting'))*0.4);
    const total=base+bonus; me.wallet+=total; me.cooldowns.hunt=now+22*60*1000;
    addSkillXP(me,'hunting',1); updateChallenge(me,'hunt',1,true); updatePeriodChallenge(me,'hunt',1,true);
    me.ingredients.carne=(Number(me.ingredients.carne)||0)+1+(Math.random()<0.25?1:0);
    const drops={}; if(Math.random()<0.5)drops.couro=1+Math.floor(Math.random()*2);
    for(const [mat,qty] of Object.entries(drops))giveMaterial(me,mat,qty);
    return ok('Você caçou! +'+total+' moedas, carne adicionada e materiais: '+(Object.entries(drops).map(([k,v])=>k+' ×'+v).join(', ')||'nenhum')+'.');
  }
  if (action === 'crime') {
    const cd = Number(me.cooldowns.crime) || 0;
    if (now < cd) return fail('Aguarde ' + Math.ceil((cd - now) / 60000) + ' minutos para tentar outro crime.');
    const success = Math.random() < 0.18;
    me.cooldowns.crime = now + 30 * 60 * 1000;
    if (success) {
      const base = 40 + Math.floor(Math.random() * 61);
      const skillBonus = getSkillBonus(me, 'crime');
      const classBonus = me.classe === 'ladino' ? 0.15 : 0;
      const gain = Math.floor(base * (1 + skillBonus * 0.3 + classBonus));
      me.wallet += gain;
      addSkillXP(me, 'crime', 1);
      updateChallenge(me, 'crimeSuccess', 1, true);
      updatePeriodChallenge(me, 'crimeSuccess', 1, true);
      me.stats = me.stats || {};
      me.stats.totalCrimes = (Number(me.stats.totalCrimes) || 0) + 1;
      return ok('Crime bem-sucedido! Você lucrou ' + gain.toLocaleString('pt-BR') + ' moedas.');
    }
    const fine = 200 + Math.floor(Math.random() * 401);
    const paid = Math.min(me.wallet, fine);
    me.wallet -= paid;
    return ok('Você foi pego pela polícia e pagou uma multa de ' + paid.toLocaleString('pt-BR') + ' moedas.');
  }
  if (action === 'work') {
    const cd=Number(me.cooldowns.work)||0;
    if(now<cd) return fail('Aguarde '+Math.ceil((cd-now)/60000)+' min para trabalhar novamente.');
    const base=150+Math.floor(Math.random()*151);
    const bonus=Math.floor(base*((bonuses.workBonus||0)+getSkillBonus(me,'working')));
    const total=base+bonus; me.wallet+=total; me.cooldowns.work=now+15*60*1000;
    addSkillXP(me,'working',1); updateChallenge(me,'work',1,true); updatePeriodChallenge(me,'work',1,true);
    me.stats=me.stats||{}; me.stats.totalWork=(me.stats.totalWork||0)+1; me.stats.workCount=(me.stats.workCount||0)+1;
    return ok('Você trabalhou e recebeu '+total+' moedas.');
  }
  if (action === 'mine') {
    const cd=Number(me.cooldowns.mine)||0;
    if(now<cd) return fail('Aguarde '+Math.ceil((cd-now)/60000)+' min para minerar novamente.');
    const pk=getActivePickaxe(me);
    if(!pk) return fail('Você precisa de uma picareta equipada para minerar.');
    if((Number(pk.dur)||0)<=0) return fail('Sua picareta está quebrada. Repare antes de minerar.');
    const tierMult=PICKAXE_TIER_MULT[pk.tier]||1;
    const base=100+Math.floor(Math.random()*101);
    const bonus=Math.floor(Math.floor(base*tierMult)*((bonuses.mineBonus||0)+getSkillBonus(me,'mining')));
    const classMiningBonus = me.classe === 'mago' ? 0.25 : 0;
    const total=Math.floor(base*tierMult)+bonus+Math.floor(Math.floor(base*tierMult)*classMiningBonus); me.wallet+=total;
    const drops={pedra:2+Math.floor(Math.random()*3)};
    if(pk.tier==='ferro'||pk.tier==='diamante'){
      drops.ferro=(drops.ferro||0)+1+Math.floor(Math.random()*2);
      drops.carvao=(Math.random()<0.4?1:0);
    }
    if(pk.tier==='diamante'){
      drops.ferro=(drops.ferro||0)+(Math.random()<0.7?1:0);
      drops.ouro=(Math.random()<0.3?1:0);
      drops.carvao=(drops.carvao||0)+(Math.random()<0.6?1:0);
      if(Math.random()<0.1)drops.diamante=1;
    }
    for(const [mat,qty] of Object.entries(drops)) if(qty>0) giveMaterial(me,mat,qty);
    const before=pk.dur; pk.dur=Math.max(0,pk.dur-1);
    me.tools=me.tools||{}; me.tools.pickaxe={...pk,max:pk.max??(pk.tier==='bronze'?20:pk.tier==='ferro'?60:pk.tier==='diamante'?150:pk.dur)};
    me.cooldowns.mine=now+10*60*1000;
    addSkillXP(me,'mining',1); updateChallenge(me,'mine',1,true); updatePeriodChallenge(me,'mine',1,true);
    me.stats=me.stats||{}; me.stats.totalMine=(me.stats.totalMine||0)+1; me.stats.mineCount=(me.stats.mineCount||0)+1;
    return ok('Você minerou e ganhou '+total+' moedas. Materiais: '+Object.entries(drops).filter(([,q])=>q>0).map(([k,q])=>k+' ×'+q).join(', ')+'. Picareta: '+pk.dur+'/'+me.tools.pickaxe.max+(pk.dur===0&&before>0?' (quebrou)':''));
  }
  if (action === 'plant') {
    const seed = econ.seeds[key];
    if (!seed) return fail('Semente não encontrada.');
    me.farm = me.farm || { plots:[], maxPlots:4, lastExpansion:0 };
    me.farm.plots = Array.isArray(me.farm.plots) ? me.farm.plots : [];
    if (me.farm.plots.length >= (Number(me.farm.maxPlots) || 4)) return fail('Todos os terrenos estão ocupados.');
    if (me.wallet < seed.cost) return fail('Moedas insuficientes para plantar.');
    me.wallet -= seed.cost;
    me.farm.plots.push({ seed:key, plantedAt:now, readyAt:now + seed.growTime });
    updateChallenge(me,'plant',1,true); updatePeriodChallenge(me,'plant',1,true);
    return ok('Semente plantada. Volte quando estiver pronta para colher.');
  }
  if (action === 'harvest') {
    me.farm = me.farm || { plots:[], maxPlots:4, lastExpansion:0 };
    const plots = Array.isArray(me.farm.plots) ? me.farm.plots : [];
    const ready = plots.filter(plot => Number(plot.readyAt) <= now && econ.seeds?.[plot.seed]);
    if (!ready.length) return fail(plots.length ? 'Ainda não há planta pronta para colher.' : 'Você não tem nada plantado.');
    for (const plot of ready) for (const [item, qty] of Object.entries(econ.seeds[plot.seed].yield || {})) me.ingredients[item] = (Number(me.ingredients[item]) || 0) + Number(qty);
    me.farm.plots = plots.filter(plot => Number(plot.readyAt) > now);
    updateChallenge(me,'harvest',ready.length,true); updatePeriodChallenge(me,'harvest',ready.length,true);
    updateQuestProgress(me,'gather',ready.length);
    return ok(ready.length+' terreno(s) colhido(s). Ingredientes adicionados ao inventário.');
  }
  if (action === 'cook') {
    const recipe = econ.cookingRecipes[key];
    if (!recipe) return fail('Receita não encontrada.');
    if (now < (Number(me.cooldowns.cook) || 0)) return fail('Cozinha em espera. Aguarde o tempo de recarga.');
    if (me.wallet < recipe.gold) return fail('Moedas insuficientes.');
    for (const [item, qty] of Object.entries(recipe.requires || {})) if ((Number(me.ingredients[item]) || 0) < qty) return fail('Ingredientes insuficientes: '+item+' ×'+qty+'.');
    me.wallet -= recipe.gold;
    for (const [item, qty] of Object.entries(recipe.requires || {})) me.ingredients[item] -= qty;
    me.cookedFood = me.cookedFood || {}; me.cookedFood[key] = (Number(me.cookedFood[key]) || 0) + 1;
    updateChallenge(me,'cook',1,true); updatePeriodChallenge(me,'cook',1,true);
    updateQuestProgress(me,'cook',1);
    me.cooldowns.cook = now + 3*60*1000;
    return ok(recipe.name+' preparado com sucesso.');
  }
  if (action === 'eat') {
    const recipe = econ.cookingRecipes?.[key];
    me.cookedFood = me.cookedFood || {};
    if (!recipe || (Number(me.cookedFood[key]) || 0) < 1) return fail('Você não tem essa comida preparada.');
    me.cookedFood[key]--; me.energy = (Number(me.energy) || 0) + (Number(recipe.energy) || 0);
    return ok('Você comeu '+recipe.name+' e recuperou '+recipe.energy+' de energia.');
  }
  if (action === 'sell_food') {
    const recipe = econ.cookingRecipes?.[key];
    const qty = Math.max(1, Math.min(99, Math.floor(Number(quantity) || 1)));
    me.cookedFood = me.cookedFood || {};
    if (!recipe || (Number(me.cookedFood[key]) || 0) < qty) return fail('Quantidade de comida insuficiente.');
    me.cookedFood[key] -= qty; const total = Number(recipe.sellPrice) * qty; me.wallet += total;
    return ok('Venda concluída: '+qty+' × '+recipe.name+' por '+total+' moedas.');
  }
  return fail('Ação não permitida.');
}

export { createLink, publicState, performAction };
export default { createLink, publicState, performAction };
