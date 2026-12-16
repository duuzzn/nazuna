import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadEconomy, getEcoUser } from '../../utils/database.js';
import { GRUPOS_DIR } from '../../utils/paths.js';

function isRpgGroupActive(groupId) {
  if (typeof groupId !== 'string' || !/^\d+-\d+@g\.us$/.test(groupId)) return false;
  try {
    const file = path.join(GRUPOS_DIR, `${groupId}.json`);
    const group = JSON.parse(fs.readFileSync(file, 'utf8'));
    return group.modorpg === true;
  } catch { return false; }
}

const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000;
const secret = process.env.NAZUNA_RPG_SECRET;
if (!secret) console.warn('[RPG WEB] Defina NAZUNA_RPG_SECRET para assinar links do portal.');

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  if (!secret) throw new Error('NAZUNA_RPG_SECRET não configurado.');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + sig;
}

function verify(token) {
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
  return { id: access.uid, user: getEcoUser(econ, access.uid) };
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

function publicState(token) {
  const player = getPlayer(token);
  if (!player) return null;
  const u = player.user;
  const econ = loadEconomy();
  const clanName = typeof u.clan === 'string' ? (econ.clans?.[u.clan]?.name || u.clan) : (u.clan?.name || null);
  const houseName = typeof u.house === 'string' ? u.house : (u.house?.name || u.house?.type || null);
  const pets = (Array.isArray(u.pets) ? u.pets : []).filter(Boolean).slice(0, 30).map(p => ({
    name: p.name || 'Pet', emoji: p.emoji || '🐾', type: p.type || 'Pet',
    level: Number(p.level) || 1, exp: Number(p.exp) || 0,
    hp: Number(p.hp) || 0, maxHp: Number(p.maxHp) || 100,
    attack: Number(p.attack) || 0, defense: Number(p.defense) || 0,
    speed: Number(p.speed) || 0, element: p.element || 'normal',
    hunger: Number(p.hunger) || 0, mood: Number(p.mood) || 0,
    wins: Number(p.wins) || 0, losses: Number(p.losses) || 0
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
  const cookedFood = entries(u.cookedFood);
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
  const stats = u.stats && typeof u.stats === 'object' ? u.stats : {};
  const quests = Array.isArray(u.quests?.daily) ? u.quests.daily.slice(0, 20).map(q => ({
    name: q.name || q.id || 'Missão', progress: Number(q.progress) || 0,
    goal: Number(q.goal) || 0, reward: Number(q.reward) || 0,
    exp: Number(q.exp) || 0, claimed: Boolean(q.claimed)
  })) : [];
  return {
    profile: {
      level: Number(u.level) || 1, exp: Number(u.exp) || 0,
      prestige: Number(typeof u.prestige === 'object' ? u.prestige.level : u.prestige) || 0,
      className: u.classe || 'Aventureiro', clan: clanName, house: houseName,
      streak: Number(u.streak?.count) || 0, reputation: Number(u.reputation?.points) || 0,
      achievements: Object.keys(u.achievements || {}).length,
      hp: Number(u.hp) || 0, maxHp: Number(u.maxHp) || 100, mana: Number(u.mana) || 0,
      maxMana: Number(u.maxMana) || 50, stamina: Number(u.stamina) || 0,
      maxStamina: Number(u.maxStamina) || 100, power: Number(u.power) || 0,
      strength: Number(u.strength) || 0, defense: Number(u.defense) || 0,
      agility: Number(u.agility) || 0, intelligence: Number(u.intelligence) || 0,
      luck: Number(u.luck) || 0, job: u.job || null
    },
    economy: { wallet: Number(u.wallet) || 0, bank: Number(u.bank) || 0 },
    inventory: entries(u.inventory), items: entries(u.items),
    materials: entries(u.materials), ingredients: entries(u.ingredients), tools: entries(u.tools),
    skills: Object.entries(u.skills || {}).map(([name, skill]) => ({
      name, level: Number(typeof skill === 'object' ? skill.level : skill) || 0,
      exp: Number(skill?.exp) || 0
    })),
    properties: entries(u.properties, 'level'),
    farm, cookedFood, seeds, cookingRecipes, cooldowns,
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

export { createLink, publicState };
export default { createLink, publicState };
