import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('portal binds one player to an active group and persists RPG actions', async () => {
  const databasePath = await fs.mkdtemp(path.join(os.tmpdir(), 'nazuna-rpg-test-'));
  process.env.DATABASE_PATH = databasePath;
  process.env.NAZUNA_RPG_SECRET = 'test-only-secret-that-is-not-used-in-production';
  process.env.NAZUNA_PUBLIC_URL = 'https://portal.example.test';

  const groupId = '12345-67890@g.us';
  const userId = '5511999999999@s.whatsapp.net';
  const groupsPath = path.join(databasePath, 'grupos');
  await fs.mkdir(groupsPath, { recursive: true });
  const groupFile = path.join(groupsPath, groupId + '.json');
  await fs.writeFile(groupFile, JSON.stringify({ modorpg: true }));

  const db = await import('../../utils/database.js');
  const portal = await import('./rpgWeb.js');

  const economy = db.loadEconomy();
  const player = db.getEcoUser(economy, userId);
  player.wallet = 100000;
  player.cooldowns = {};
  player.streak = { current: 0, rewards: [] };
  db.saveEconomy(economy);

  const link = portal.createLink(userId, groupId);
  const token = new URL(link).pathname.split('/').pop();
  assert.ok(token);
  assert.equal(portal.publicState(token).profile.globalLevel, 1);
  assert.equal(portal.publicState(token + 'tampered'), null);

  const beforeWork = portal.publicState(token).economy.wallet;
  const work = portal.performAction(token, 'work', '');
  assert.equal(work.success, true);
  const afterWork = portal.publicState(token).economy.wallet;
  assert.ok(afterWork > beforeWork);
  const cooldown = portal.performAction(token, 'work', '');
  assert.equal(cooldown.success, false);

  const latestEconomy = db.loadEconomy();
  const latestPlayer = db.getEcoUser(latestEconomy, userId);
  latestPlayer.quests = {
    lastReset: Date.now(),
    daily: [{ id: 'duel_3', name: 'Duelar 3 vezes', reward: 5000, exp: 200, progress: 3, goal: 3, claimed: false }]
  };
  latestPlayer.streak = { current: 7, rewards: [] };
  db.saveEconomy(latestEconomy);

  const leveling = db.loadLevelingSafe();
  const levelUser = db.getLevelingUser(leveling, userId);
  levelUser.level = 1;
  levelUser.xp = 0;
  db.saveLevelingSafe(leveling);

  const claim = portal.performAction(token, 'claim_quests', '');
  assert.equal(claim.success, true);
  assert.match(claim.message, /5\.000 moedas de missões/);
  const claimedEconomy = db.loadEconomy();
  assert.equal(db.getEcoUser(claimedEconomy, userId).quests.daily[0].claimed, true);
  const claimedLeveling = db.getLevelingUser(db.loadLevelingSafe(), userId);
  assert.equal(claimedLeveling.level, 2);
  assert.equal(claimedLeveling.xp, 100);

  await fs.writeFile(groupFile, JSON.stringify({ modorpg: false }));
  assert.equal(portal.publicState(token), null);
  await fs.rm(databasePath, { recursive: true, force: true });
});
