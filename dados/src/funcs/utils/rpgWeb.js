import crypto from 'node:crypto';
import { loadEconomy, getEcoUser } from '../../utils/database.js';

const TOKEN_TTL = 7 * 24 * 60 * 60 * 1000;
const secret = process.env.NAZUNA_RPG_SECRET || process.env.NAZUNA_PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN;
if (!secret) console.warn('[RPG WEB] Defina NAZUNA_RPG_SECRET para assinar links do portal.');

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const key = secret || 'nazuna-rpg-temporary-' + process.pid;
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!secret || typeof token !== 'string' || token.length > 2048) return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data.uid || !data.exp || data.exp < Date.now()) return null;
    return data;
  } catch { return null; }
}
function createLink(userId) {
  const uid = String(userId || '').trim();
  if (!uid || uid.length > 160 || !uid.includes('@')) throw new Error('Identificador de jogador inválido.');
  const token = sign({ uid, exp: Date.now() + TOKEN_TTL, nonce: crypto.randomBytes(8).toString('hex') });
  const base = (process.env.NAZUNA_PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, '');
  if (!base) throw new Error('URL pública não configurada. Defina NAZUNA_PUBLIC_URL no Railway.');
  return base + '/rpg/' + token;
}
function getPlayer(token) {
  const access = verify(token);
  if (!access) return null;
  const econ = loadEconomy();
  const user = getEcoUser(econ, access.uid);
  return { id: access.uid, user };
}
function publicState(token) {
  const player = getPlayer(token);
  if (!player) return null;
  const u = player.user;
  const inventory = Object.entries(u.inventory || {}).filter(([,qty]) => Number(qty) > 0).map(([name,qty]) => ({ name, qty }));
  const materials = Object.entries(u.materials || {}).filter(([,qty]) => Number(qty) > 0).map(([name,qty]) => ({ name, qty }));
  return {
    profile: {
      level: Number(u.level) || 1, exp: Number(u.exp) || 0, prestige: Number(u.prestige) || 0,
      className: u.classe || 'Aventureiro', clan: u.clan || null, house: u.house || null,
      hp: Number(u.hp) || 0, maxHp: Number(u.maxHp) || 100, mana: Number(u.mana) || 0,
      maxMana: Number(u.maxMana) || 50, stamina: Number(u.stamina) || 0,
      maxStamina: Number(u.maxStamina) || 100, power: Number(u.power) || 0
    },
    economy: { wallet: Number(u.wallet) || 0, bank: Number(u.bank) || 0 },
    inventory, materials,
    skills: Object.entries(u.skills || {}).map(([name,skill]) => ({ name, level: Number(skill?.level) || 0 })),
    pets: (u.pets || []).map(p => ({ name: p.name || p.type || 'Companheiro', level: Number(p.level) || 1 })).slice(0, 12),
    stats: { battlesWon: Number(u.battlesWon) || 0, battlesLost: Number(u.battlesLost) || 0, totalMine: Number(u.totalMine) || 0, totalFish: Number(u.totalFish) || 0, totalExplore: Number(u.totalExplore) || 0 }
  };
}
export { createLink, publicState };
export default { createLink, publicState };
