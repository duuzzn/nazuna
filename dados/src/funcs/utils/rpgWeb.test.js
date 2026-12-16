import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createRpgHttpHandler } from './rpgHttp.js';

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

  // O segredo pode ser carregado após o import do módulo em alguns modos de inicialização.
  const runtimeSecret = process.env.NAZUNA_RPG_SECRET;
  delete process.env.NAZUNA_RPG_SECRET;
  assert.throws(() => portal.createLink(userId, groupId), /NAZUNA_RPG_SECRET/);
  process.env.NAZUNA_RPG_SECRET = runtimeSecret;

  // Garante que nenhum botão visível aponta para uma ação inexistente no backend.
  const pageHtml = await fs.readFile(new URL('../../assets/htmls/rpg.html', import.meta.url), 'utf8');
  const portalSource = await fs.readFile(new URL('./rpgWeb.js', import.meta.url), 'utf8');
  const uiActions = [...pageHtml.matchAll(/data-action=["']([^"']+)["']/g)].map(match => match[1]);
  const backendActions = new Set([...portalSource.matchAll(/action\s*===\s*['"]([^'"]+)['"]/g)].map(match => match[1]));
  assert.ok(uiActions.length > 0, 'A página precisa expor ações jogáveis.');
  for (const action of uiActions) {
    assert.ok(backendActions.has(action), 'Ação da interface sem implementação: ' + action);
  }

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

  // Exercita as rotas HTTP reais em servidor local isolado, sem iniciar o bot/WhatsApp.
  const httpHandler = createRpgHttpHandler({
    rpgWeb: portal,
    rpgPagePath: 'unused-in-test',
    readPage: async () => '<!doctype html><title>Portal RPG Teste</title>'
  });
  const httpServer = createServer(async (req, res) => {
    try {
      if (!(await httpHandler(req, res))) {
        res.writeHead(404);
        res.end();
      }
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpAddress = httpServer.address();
  const httpBase = 'http://127.0.0.1:' + httpAddress.port;
  try {
    const pageResponse = await fetch(httpBase + '/rpg/' + token);
    assert.equal(pageResponse.status, 200);
    assert.match(await pageResponse.text(), /Portal RPG Teste/);
    assert.equal(pageResponse.headers.get('cache-control'), 'no-store');

    const apiResponse = await fetch(httpBase + '/api/rpg/' + token);
    assert.equal(apiResponse.status, 200);
    assert.equal((await apiResponse.json()).profile.globalLevel, 1);

    const invalidTokenResponse = await fetch(httpBase + '/api/rpg/' + token + 'tampered');
    assert.equal(invalidTokenResponse.status, 401);

    const blockedOriginResponse = await fetch(httpBase + '/api/rpg/' + token + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ action: 'explore' })
    });
    assert.equal(blockedOriginResponse.status, 403);

    const blockedFetchSiteResponse = await fetch(httpBase + '/api/rpg/' + token + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ action: 'explore' })
    });
    assert.equal(blockedFetchSiteResponse.status, 403);

    const invalidJsonResponse = await fetch(httpBase + '/api/rpg/' + token + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid'
    });
    assert.equal(invalidJsonResponse.status, 400);

    const largeBodyResponse = await fetch(httpBase + '/api/rpg/' + token + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'explore', key: 'x'.repeat(3000) })
    });
    assert.equal(largeBodyResponse.status, 413);

    const actionResponse = await fetch(httpBase + '/api/rpg/' + token + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: httpBase, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ action: 'explore' })
    });
    assert.equal(actionResponse.status, 200);
    assert.equal((await actionResponse.json()).success, true);
  } finally {
    await new Promise((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
  }

  const beforeWork = portal.publicState(token).economy.wallet;
  const work = portal.performAction(token, 'work', '');
  assert.equal(work.success, true);
  const afterWork = portal.publicState(token).economy.wallet;
  assert.ok(afterWork > beforeWork);
  const cooldown = portal.performAction(token, 'work', '');
  assert.equal(cooldown.success, false);

  // Fabricação de ferramenta, compra e equipamento precisam refletir no estado persistido.
  const craftingEconomy = db.loadEconomy();
  const craftingPlayer = db.getEcoUser(craftingEconomy, userId);
  craftingPlayer.materials = { ...(craftingPlayer.materials || {}), pedra: 10, ferro: 2 };
  db.saveEconomy(craftingEconomy);
  const craftedPickaxe = portal.performAction(token, 'craft', 'pickaxe_bronze');
  assert.equal(craftedPickaxe.success, true);
  const afterCraft = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(afterCraft.tools.pickaxe.key, 'pickaxe_bronze');
  assert.equal(afterCraft.materials.pedra, 0);

  const boughtSword = portal.performAction(token, 'buy', 'espada_ferro', 1);
  assert.equal(boughtSword.success, true);
  const equippedSword = portal.performAction(token, 'equip', 'espada_ferro');
  assert.equal(equippedSword.success, true);
  const equipmentState = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(equipmentState.equipment.weapon, 'espada_ferro');
  assert.equal(equipmentState.inventory.espada_ferro, 0);

  const dismantleEconomy = db.loadEconomy();
  const dismantlePlayer = db.getEcoUser(dismantleEconomy, userId);
  dismantlePlayer.inventory = { ...(dismantlePlayer.inventory || {}), item_teste: 1 };
  dismantlePlayer.materials = {};
  db.saveEconomy(dismantleEconomy);
  const originalDismantleRandom = Math.random;
  let dismantled;
  try {
    Math.random = () => 0;
    dismantled = portal.performAction(token, 'dismantle', 'item_teste');
  } finally {
    Math.random = originalDismantleRandom;
  }
  assert.equal(dismantled.success, true);
  const dismantleResult = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(dismantleResult.inventory.item_teste, 0);
  for (const material of ['ferro','madeira','couro','cristal']) assert.equal(dismantleResult.materials[material], 1);
  assert.equal(portal.performAction(token, 'dismantle', 'item_teste').success, false);

  const petEconomy = db.loadEconomy();
  const petPlayer = db.getEcoUser(petEconomy, userId);
  petPlayer.pets = [{ name: 'Lobo', type: 'lobo', level: 1, attack: 10, defense: 5, speed: 3, hp: 50, maxHp: 50, hunger: 100, equipment: {} }];
  petPlayer.inventory.pet_sword = 1;
  db.saveEconomy(petEconomy);
  const equipPet = portal.performAction(token, 'equip_pet', '1:pet_sword');
  assert.equal(equipPet.success, true);
  const equippedPet = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(equippedPet.pets[0].equipment.weapon, 'pet_sword');
  assert.equal(equippedPet.inventory.pet_sword, 0);
  const removePetGear = portal.performAction(token, 'unequip_pet', '1:weapon');
  assert.equal(removePetGear.success, true);
  const unequippedPet = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(unequippedPet.pets[0].equipment.weapon, undefined);
  assert.equal(unequippedPet.inventory.pet_sword, 1);

  const enchantEconomy = db.loadEconomy();
  const enchantPlayer = db.getEcoUser(enchantEconomy, userId);
  const weaponEntry = Object.entries(enchantEconomy.shop || {}).find(([, item]) => item?.type === 'equipment' && item?.slot === 'weapon');
  assert.ok(weaponEntry, 'Fixture precisa ter uma arma equipável.');
  const [weaponKey] = weaponEntry;
  enchantPlayer.wallet = 100000;
  enchantPlayer.materials = { ...(enchantPlayer.materials || {}), cristal: 100 };
  enchantPlayer.equipment = { ...(enchantPlayer.equipment || {}), weapon: weaponKey };
  enchantPlayer.enchantments = {};
  db.saveEconomy(enchantEconomy);
  const beforeAttackBonus = Number(enchantPlayer.attackBonus) || 0;
  const originalEnchantRandom = Math.random;
  let enchanted;
  try {
    Math.random = () => 0;
    enchanted = portal.performAction(token, 'enchant');
  } finally {
    Math.random = originalEnchantRandom;
  }
  assert.equal(enchanted.success, true);
  const enchantedPlayer = db.getEcoUser(db.loadEconomy(), userId);
  assert.equal(enchantedPlayer.enchantments[weaponKey], 1);
  assert.equal(enchantedPlayer.wallet, 95000);
  assert.equal(enchantedPlayer.materials.cristal, 97);
  assert.equal(enchantedPlayer.attackBonus, beforeAttackBonus + 5);
  assert.equal(portal.publicState(token).equipment.find(x => x.slot === 'weapon').enchantLevel, 1);

  const beforeProperty = portal.publicState(token).economy.wallet;
  const buyProperty = portal.performAction(token, 'buy_property', 'casa');
  assert.equal(buyProperty.success, true);
  const afterPropertyPurchase = portal.publicState(token).economy.wallet;
  assert.equal(afterPropertyPurchase, beforeProperty - 5000);
  const collectProperty = portal.performAction(token, 'collect_property', '');
  assert.equal(collectProperty.success, true);
  assert.equal(portal.publicState(token).economy.wallet, afterPropertyPurchase + 30);
  assert.equal(portal.publicState(token).properties.find(x => x.key === 'casa').owned, true);

  const soloDungeon = portal.performAction(token, 'dungeon_solo', 'aranhas');
  assert.equal(soloDungeon.success, true);
  assert.match(soloDungeon.message, /Caverna das Aranhas/);
  const dungeonCooldown = portal.performAction(token, 'dungeon_solo', 'aranhas');
  assert.equal(dungeonCooldown.success, false);

  const bossFight = portal.performAction(token, 'boss_fight', 'dragao_anciao');
  assert.equal(bossFight.success, true);
  assert.match(bossFight.message, /Dragão Ancião/);
  const bossCooldown = portal.performAction(token, 'boss_fight', 'dragao_anciao');
  assert.equal(bossCooldown.success, false);

  const arenaFight = portal.performAction(token, 'arena_fight', 'bronze');
  assert.equal(arenaFight.success, true);
  assert.match(arenaFight.message, /Arena Bronze/);
  const arenaCooldown = portal.performAction(token, 'arena_fight', 'bronze');
  assert.equal(arenaCooldown.success, false);
  assert.equal(portal.publicState(token).adventures.arenas.some(x => x.id === 'bronze'), true);

  const secondUserId = '5511888888888@s.whatsapp.net';
  const groupEconomy = db.loadEconomy();
  const secondPlayer = db.getEcoUser(groupEconomy, secondUserId);
  secondPlayer.level = 1;
  secondPlayer.power = 100;
  db.saveEconomy(groupEconomy);
  const secondLink = portal.createLink(secondUserId, groupId);
  const secondToken = new URL(secondLink).pathname.split('/').pop();
  const createParty = portal.performAction(token, 'party_create', 'floresta');
  assert.equal(createParty.success, true);
  assert.match(createParty.message, /Party criada/);
  const visibleParty = portal.publicState(secondToken).groupDungeons.parties[0];
  assert.ok(visibleParty);
  assert.equal(visibleParty.members, 1);
  const joinParty = portal.performAction(secondToken, 'party_join', visibleParty.id);
  assert.equal(joinParty.success, true);
  assert.equal(portal.publicState(token).groupDungeons.parties[0].members, 2);
  const startParty = portal.performAction(token, 'party_start', '');
  assert.equal(startParty.success, true);
  assert.equal(portal.publicState(token).groupDungeons.parties.length, 0);

  // Alguns ambientes do WhatsApp entregam o ID do grupo sem o sufixo numérico após o hífen.
  const alternateGroupId = '123456789012345@g.us';
  await fs.writeFile(path.join(groupsPath, alternateGroupId + '.json'), JSON.stringify({ modorpg: true }));
  const alternateGroupLink = portal.createLink('5511666666666@s.whatsapp.net', alternateGroupId);
  const alternateGroupToken = new URL(alternateGroupLink).pathname.split('/').pop();
  assert.ok(alternateGroupToken);
  assert.equal(portal.publicState(alternateGroupToken).profile.globalLevel, 1);
  await fs.writeFile(path.join(groupsPath, alternateGroupId + '.json'), JSON.stringify({ modorpg: false }));
  assert.equal(portal.publicState(alternateGroupToken), null);

  const otherGroupId = '98765-43210@g.us';
  await fs.writeFile(path.join(groupsPath, otherGroupId + '.json'), JSON.stringify({ modorpg: true }));
  const thirdUserId = '5511777777777@s.whatsapp.net';
  const thirdUserLink = portal.createLink(thirdUserId, otherGroupId);
  const thirdToken = new URL(thirdUserLink).pathname.split('/').pop();
  const isolatedParty = portal.performAction(thirdToken, 'party_join', visibleParty.id);
  assert.equal(isolatedParty.success, false);
  assert.equal(portal.publicState(thirdToken).groupDungeons.parties.length, 0);
  assert.equal(portal.publicState(token).adventures.dungeons.length >= 2, true);
  assert.equal(portal.publicState(token).adventures.bosses.length, 5);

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

  // O campo legado "count" não pode liberar recompensas de streak sem current.
  const streakEconomy = db.loadEconomy();
  const streakPlayer = db.getEcoUser(streakEconomy, userId);
  streakPlayer.streak = { count: 60, rewards: [] };
  db.saveEconomy(streakEconomy);
  const walletBeforeLegacyStreak = db.getEcoUser(db.loadEconomy(), userId).wallet;
  const legacyStreakClaim = portal.performAction(token, 'claim_quests', '');
  assert.equal(legacyStreakClaim.success, false);
  const walletAfterLegacyStreak = db.getEcoUser(db.loadEconomy(), userId).wallet;
  assert.equal(walletAfterLegacyStreak, walletBeforeLegacyStreak);

  // Recompensa de sequência pode ser resgatada mesmo sem missão diária pendente.
  const readyStreakEconomy = db.loadEconomy();
  const readyStreakPlayer = db.getEcoUser(readyStreakEconomy, userId);
  readyStreakPlayer.streak = { current: 7, rewards: [] };
  db.saveEconomy(readyStreakEconomy);
  assert.equal(portal.publicState(token).profile.streakRewardsAvailable, true);
  assert.equal(portal.publicState(token).profile.streakDays, 7);
  const streakOnlyClaim = portal.performAction(token, 'claim_quests', '');
  assert.equal(streakOnlyClaim.success, true);
  assert.match(streakOnlyClaim.message, /10\.000 moedas de streak/);
  assert.equal(portal.publicState(token).profile.streakRewardsAvailable, false);

  const clanCreate = portal.performAction(token, 'create_clan', 'Os Guardiões');
  assert.equal(clanCreate.success, true);
  const createdClan = portal.publicState(token).clanInfo;
  assert.equal(createdClan.name, 'Os Guardiões');
  assert.equal(createdClan.isLeader, true);
  const inviteEconomy = db.loadEconomy();
  inviteEconomy.clans[createdClan.id].pendingInvites = [secondUserId];
  db.saveEconomy(inviteEconomy);
  assert.equal(portal.publicState(secondToken).clanInvites.length, 1);
  const acceptClanInvite = portal.performAction(secondToken, 'clan_accept', createdClan.id);
  assert.equal(acceptClanInvite.success, true);
  assert.equal(portal.publicState(secondToken).clanInfo.name, 'Os Guardiões');
  const leaveClan = portal.performAction(secondToken, 'clan_leave', '');
  assert.equal(leaveClan.success, true);
  assert.equal(portal.publicState(secondToken).clanInfo, null);

  // Seleção de classe: primeira escolha grátis, troca custa 50 mil e bônus são expostos.
  const classEconomy = db.loadEconomy();
  const classPlayer = db.getEcoUser(classEconomy, userId);
  classPlayer.classe = null;
  classPlayer.classeBonuses = {};
  classPlayer.wallet = 100000;
  db.saveEconomy(classEconomy);
  const firstClass = portal.performAction(token, 'set_class', 'guerreiro');
  assert.equal(firstClass.success, true);
  assert.equal(db.getEcoUser(db.loadEconomy(), userId).wallet, 100000);
  assert.equal(portal.publicState(token).profile.className, 'guerreiro');
  assert.equal(portal.publicState(token).profile.classBonuses.attack, 20);
  const switchClass = portal.performAction(token, 'set_class', 'paladino');
  assert.equal(switchClass.success, true);
  assert.equal(db.getEcoUser(db.loadEconomy(), userId).wallet, 50000);
  assert.equal(portal.publicState(token).profile.classBonuses.defense, 25);
  assert.equal(portal.publicState(token).classCatalog.find(item => item.id === 'paladino').selected, true);
  const classCatalog = portal.publicState(token).classCatalog;
  assert.deepEqual(classCatalog.map(item => item.name), ['Guerreiro', 'Mago', 'Arqueiro', 'Clérigo', 'Assassino', 'Paladino']);
  const invalidClass = portal.performAction(token, 'set_class', 'rei-demonio');
  assert.equal(invalidClass.success, false);
  // O Ladino aplica +15% ao lucro de crime; RNG controlado para resultado reproduzível.
  const rogueSetup = db.loadEconomy();
  const roguePlayer = db.getEcoUser(rogueSetup, userId);
  roguePlayer.classe = 'ladino';
  roguePlayer.classeBonuses = { attack:12, luck:20 };
  roguePlayer.wallet = 0;
  roguePlayer.cooldowns = {};
  db.saveEconomy(rogueSetup);
  const originalRandom = Math.random;
  let rogueCrime;
  try {
    Math.random = () => 0;
    rogueCrime = portal.performAction(token, 'crime', '');
  } finally {
    Math.random = originalRandom;
  }
  assert.equal(rogueCrime.success, true);
  assert.match(rogueCrime.message, /46 moedas/);
  assert.equal(db.getEcoUser(db.loadEconomy(), userId).wallet, 46);

  // A coleta de propriedades deve falhar sem cobrar parcialmente quando falta saldo.
  const beforeFailedCollection = db.loadEconomy();
  const failedCollectionPlayer = db.getEcoUser(beforeFailedCollection, userId);
  failedCollectionPlayer.wallet = 0;
  const houseBeforeFailure = { ...failedCollectionPlayer.properties.casa };
  db.saveEconomy(beforeFailedCollection);
  const failedCollection = portal.performAction(token, 'collect_property', '');
  assert.equal(failedCollection.success, false);
  const afterFailedCollection = db.loadEconomy();
  const afterFailedPlayer = db.getEcoUser(afterFailedCollection, userId);
  assert.equal(afterFailedPlayer.wallet, 0);
  assert.equal(afterFailedPlayer.properties.casa.lastCollect, houseBeforeFailure.lastCollect);

  // Ações desconhecidas não podem ser executadas.
  const unknownAction = portal.performAction(token, 'admin', '');
  assert.equal(unknownAction.success, false);

  await fs.writeFile(groupFile, JSON.stringify({ modorpg: false }));
  assert.equal(portal.publicState(token), null);
  const blockedAction = portal.performAction(token, 'work', '');
  assert.equal(blockedAction.success, false);
  await fs.rm(databasePath, { recursive: true, force: true });
});

test('#perfilrpg opens the caller-specific visual portal', async () => {
  const indexSource = await fs.readFile(new URL('../../index.js', import.meta.url), 'utf8');
  assert.match(indexSource, /case 'perfilrpg':\s*case 'rpglink':\s*case 'rpgweb':/);
  assert.doesNotMatch(indexSource, /case 'perfilrpg':\s*case 'carteira':/);
});
