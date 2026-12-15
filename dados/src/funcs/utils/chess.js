import crypto from 'node:crypto';
const FILES = 'abcdefgh';
const GLYPH = { K:'♔', Q:'♕', R:'♖', B:'♗', N:'♘', P:'♙', k:'♚', q:'♛', r:'♜', b:'♝', n:'♞', p:'♟' };
const DIRS = { n:[-33,-31,-18,-14,14,18,31,33], b:[-17,-15,15,17], r:[-16,-1,1,16], q:[-17,-16,-15,-1,1,15,16,17], k:[-17,-16,-15,-1,1,15,16] };
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const INVITE_MS = 10 * 60 * 1000;
const GAME_MS = 3 * 60 * 60 * 1000;
const MOVE_MS = 20 * 60 * 1000;
const on = i => i >= 0 && i < 128 && !(i & 0x88);
const color = p => !p || p === '.' ? 0 : p === p.toUpperCase() ? 1 : -1;
const square = i => FILES[i & 7] + (8 - (i >> 4));
const idx = s => (8 - Number(s[1])) * 16 + FILES.indexOf(s[0]);
const moveKey = m => square(m[0]) + square(m[1]) + (m[2] || '');

function parseFen(fen) {
  const f = fen.split(/\s+/), board = Array(128).fill('.');
  f[0].split('/').forEach((row, r) => {
    let c = 0;
    for (const ch of row) {
      if (/^[1-8]$/.test(ch)) c += Number(ch);
      else board[r * 16 + c++] = ch;
    }
  });
  return { board, turn: f[1] === 'w' ? 1 : -1, castle: f[2], ep: f[3] === '-' ? -1 : idx(f[3]), half: Number(f[4] || 0), full: Number(f[5] || 1) };
}
function attacked(s, target, by) {
  for (let from = 0; from < 128; from++) {
    if (!on(from) || color(s.board[from]) !== by) continue;
    const p = s.board[from].toLowerCase();
    if (p === 'p') {
      if (target === from - 16 * by - 1 || target === from - 16 * by + 1) return true;
      continue;
    }
    for (const d of (DIRS[p] || DIRS.k)) {
      for (let to = from + d; on(to); to += d) {
        if (to === target) return true;
        if (s.board[to] !== '.' || p === 'n' || p === 'k') break;
      }
    }
  }
  return false;
}
function kingInCheck(s, side = s.turn) {
  const k = s.board.indexOf(side === 1 ? 'K' : 'k');
  return k < 0 || attacked(s, k, -side);
}
function apply(s, m) {
  const [from, to, promo, flag] = m, board = s.board.slice(), piece = board[from], captured = board[to];
  let castle = s.castle;
  board[from] = '.';
  board[to] = promo ? (s.turn === 1 ? promo.toUpperCase() : promo) : piece;
  if (flag === 'ep') board[to + 16 * s.turn] = '.';
  if (flag === 'castle') {
    const rf = to > from ? from + 3 : from - 4, rt = to > from ? from + 1 : from - 1;
    board[rt] = board[rf]; board[rf] = '.';
  }
  if (piece === 'K') castle = castle.replace(/[KQ]/g, '');
  if (piece === 'k') castle = castle.replace(/[kq]/g, '');
  const rookRights = { 119:'K', 112:'Q', 7:'k', 0:'q' };
  if (piece.toLowerCase() === 'r' && rookRights[from]) castle = castle.replace(rookRights[from], '');
  if (captured.toLowerCase() === 'r' && rookRights[to]) castle = castle.replace(rookRights[to], '');
  return {
    board, turn: -s.turn, castle: castle || '-', ep: piece.toLowerCase() === 'p' && Math.abs(to-from) === 32 ? (to+from)/2 : -1,
    half: piece.toLowerCase() === 'p' || captured !== '.' || flag === 'ep' ? 0 : s.half + 1,
    full: s.full + (s.turn === -1 ? 1 : 0)
  };
}
function pseudo(s) {
  const out = [];
  for (let from = 0; from < 128; from++) {
    if (!on(from) || color(s.board[from]) !== s.turn) continue;
    const p = s.board[from].toLowerCase();
    const add = (to, flag = '') => {
      if (s.board[to].toLowerCase() === 'k') return;
      if (p === 'p' && (to >> 4 === 0 || to >> 4 === 7)) for (const q of ['q','r','b','n']) out.push([from,to,q,flag]);
      else out.push([from,to,'',flag]);
    };
    if (p === 'p') {
      const to = from - 16 * s.turn;
      if (on(to) && s.board[to] === '.') {
        add(to);
        const two = to - 16 * s.turn;
        if ((from >> 4) === (s.turn === 1 ? 6 : 1) && s.board[two] === '.') add(two);
      }
      for (const d of [-1,1]) {
        const t = to + d;
        if (!on(t)) continue;
        if (color(s.board[t]) === -s.turn) add(t);
        else if (t === s.ep && s.board[t] === '.' && s.board[t + 16*s.turn] === (s.turn === 1 ? 'p' : 'P')) add(t,'ep');
      }
    } else {
      for (const d of (DIRS[p] || DIRS.k)) {
        for (let to = from + d; on(to); to += d) {
          if (color(s.board[to]) === s.turn) break;
          add(to);
          if (s.board[to] !== '.' || p === 'n' || p === 'k') break;
        }
      }
      const home = s.turn === 1 ? 116 : 4;
      const rook = s.turn === 1 ? 'R' : 'r';
      const rights = s.turn === 1 ? ['K','Q'] : ['k','q'];
      if (p === 'k' && from === home && !kingInCheck(s)) {
        if (s.castle.includes(rights[0]) && s.board[from+3] === rook && s.board[from+1] === '.' && s.board[from+2] === '.' && !attacked(s,from+1,-s.turn) && !attacked(s,from+2,-s.turn)) add(from+2,'castle');
        if (s.castle.includes(rights[1]) && s.board[from-4] === rook && s.board[from-1] === '.' && s.board[from-2] === '.' && s.board[from-3] === '.' && !attacked(s,from-1,-s.turn) && !attacked(s,from-2,-s.turn)) add(from-2,'castle');
      }
    }
  }
  return out;
}
function legal(s) { return pseudo(s).filter(m => !kingInCheck(apply(s,m), s.turn)); }
function insufficient(s) {
  const pieces = [];
  for (let i=0;i<128;i++) if (on(i) && s.board[i] !== '.' && !'kK'.includes(s.board[i])) pieces.push([s.board[i].toLowerCase(), ((i>>4)+(i&7))%2]);
  return pieces.length === 0 || (pieces.length === 1 && ['b','n'].includes(pieces[0][0])) || (pieces.every(p=>p[0]==='b') && new Set(pieces.map(p=>p[1])).size===1);
}
function positionKey(s) { return s.board.join('') + ':' + s.turn + ':' + s.castle + ':' + s.ep; }
function boardText(s) {
  const rows = [];
  for (let r=0;r<8;r++) {
    const rank = 8-r;
    rows.push(rank + '  ' + Array.from({length:8},(_,c)=>GLYPH[s.board[r*16+c]] || '·').join(' '));
  }
  rows.push('   a b c d e f g h');
  return rows.join('\n');
}
function status(history) {
  const s = history[history.length-1], moves = legal(s), check = kingInCheck(s);
  const reps = history.filter(x=>positionKey(x)===positionKey(s)).length;
  if (!moves.length) return { done:true, text:check ? 'XEQUE-MATE! ' + (s.turn === 1 ? 'Pretas' : 'Brancas') + ' venceram. 🏆' : 'Empate por afogamento.' };
  if (insufficient(s)) return { done:true, text:'Empate por material insuficiente.' };
  if (s.half >= 100) return { done:true, text:'Empate pela regra dos 50 lances.' };
  if (reps >= 3) return { done:true, text:'Empate por repetição de posição.' };
  return { done:false, text:(s.turn === 1 ? 'Brancas' : 'Pretas') + ' jogam' + (check ? ' — XEQUE!' : '') };
}
const userTag = id => '@' + String(id || '').split('@')[0];
const games = new Map(), invitations = new Map();
const webTokens = new Map();

function invitePlayer(group, white, black) {
  if (!group || !white || !black || white === black) return { success:false, message:'❌ Marque outra pessoa para jogar.' };
  if (games.has(group) || invitations.has(group)) return { success:false, message:'❌ Já existe uma partida ou convite de xadrez neste grupo.' };
  invitations.set(group, { white, black, at:Date.now() });
  return { success:true, message:'♟️ *DESAFIO DE XADREZ*\n\n' + userTag(white) + ' desafiou ' + userTag(black) + '!\n\n' + userTag(black) + ', responda *sim* para jogar ou *não* para recusar.\n⏳ O convite expira em 10 minutos.', mentions:[white,black] };
}
function processInvitationResponse(group, player, answer) {
  const inv = invitations.get(group);
  if (!inv || inv.black !== player) return { success:false, message:'❌ Você não tem convite de xadrez pendente.' };
  const a = String(answer).toLowerCase().trim();
  if (!['sim','s','yes','y','não','nao','n','no'].includes(a)) return { success:false, message:'Responda *sim* ou *não*.' };
  invitations.delete(group);
  if (['não','nao','n','no'].includes(a)) return { success:true, message:'♟️ Convite recusado. Partida cancelada.', mentions:[inv.white,inv.black] };
  const start = parseFen(START_FEN);
  const whiteToken = crypto.randomBytes(24).toString('hex');
  const blackToken = crypto.randomBytes(24).toString('hex');
  games.set(group, { players:{1:inv.white,'-1':inv.black}, tokens:{1:whiteToken,'-1':blackToken}, history:[start], started:Date.now(), lastMove:Date.now() });
  webTokens.set(whiteToken, { group, player:inv.white });
  webTokens.set(blackToken, { group, player:inv.black });
  const base = (process.env.NAZUNA_PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, '');
  const privateLinks = base ? {
    [inv.white]: base + '/chess/' + whiteToken,
    [inv.black]: base + '/chess/' + blackToken
  } : {};
  return { success:true, message:'♟️ *XADREZ — PARTIDA INICIADA!*\n\n♔ Brancas: ' + userTag(inv.white) + '\n♚ Pretas: ' + userTag(inv.black) + '\n\nEnviei o link individual de cada jogador no privado. Abram no navegador para jogar no mesmo tabuleiro.', privateLinks, mentions:[inv.white,inv.black] };
}
function makeMove(group, player, input) {
  const game = games.get(group);
  if (!game) return { success:false, message:'❌ Não há partida de xadrez em andamento neste grupo.' };
  if (Date.now()-game.started > GAME_MS || Date.now()-game.lastMove > MOVE_MS) {
    games.delete(group);
    return { success:false, message:'⏰ Partida encerrada por tempo limite ou inatividade.' , mentions:Object.values(game.players)};
  }
  const s = game.history[game.history.length-1];
  if (game.players[s.turn] !== player) return { success:false, message:'⛔ Não é sua vez de jogar.' };
  const raw = String(input || '').toLowerCase().replace(/[^a-h1-8qrbn]/g,'');
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)) return { success:false, message:'Use coordenadas no formato *e2e4*. Para promover peão, use por exemplo *e7e8q*.' };
  const move = legal(s).find(m=>moveKey(m)===raw);
  if (!move) return { success:false, message:'❌ Movimento ilegal. Confira as coordenadas e tente novamente.' };
  const next = apply(s,move);
  game.history.push(next); game.lastMove = Date.now();
  const st = status(game.history);
  const notation = square(move[0]) + ' → ' + square(move[1]) + (move[2] ? '=' + move[2].toUpperCase() : '');
  if (st.done) {
    games.delete(group);
    return { success:true, finished:true, message:'♟️ *XADREZ — FIM DE JOGO*\nÚltima jogada: ' + notation + '\n\n' + boardText(next) + '\n\n🏁 ' + st.text, mentions:Object.values(game.players) };
  }
  const nextPlayer = game.players[next.turn];
  return { success:true, finished:false, message:'♟️ *XADREZ*\nJogada: ' + notation + '\n\n' + boardText(next) + '\n\n' + st.text + ': ' + userTag(nextPlayer) + '\nEnvie sua jogada (ex.: *e7e5*).', mentions:[nextPlayer] };
}
function webState(token) {
  const access = webTokens.get(token);
  if (!access) return null;
  const game = games.get(access.group);
  if (!game) return null;
  const s = game.history[game.history.length - 1];
  const board = [];
  for (let r = 0; r < 8; r++) {
    const row = [];
    for (let col = 0; col < 8; col++) {
      const piece = s.board[r * 16 + col];
      row.push(piece === '.' ? null : { piece, color: piece === piece.toUpperCase() ? 'w' : 'b' });
    }
    board.push(row);
  }
  const playerColor = game.players[1] === access.player ? 'w' : 'b';
  const st = status(game.history);
  return {
    board, playerColor, turn: s.turn === 1 ? 'w' : 'b',
    legalMoves: legal(s).filter(m => (playerColor === 'w' ? 1 : -1) === color(s.board[m[0]])).map(m => ({ from:square(m[0]), to:square(m[1]), promotion:m[2] || null })),
    status: st.text, finished: st.done, lastMove: game.lastMove
  };
}
function webMove(token, from, to, promotion = '') {
  const access = webTokens.get(token);
  if (!access) return { success:false, message:'Link inválido ou expirado.' };
  const result = makeMove(access.group, access.player, String(from || '') + String(to || '') + (promotion || ''));
  return { ...result, state: webState(token) };
}
function endGame(group, player) {
  const game = games.get(group);
  if (!game) return { success:false, message:'❌ Não há partida de xadrez em andamento.' };
  if (player && !Object.values(game.players).includes(player)) return { success:false, message:'❌ Apenas os jogadores podem encerrar a partida.' };
  games.delete(group);
  return { success:true, message:'♟️ Partida de xadrez encerrada.', mentions:Object.values(game.players) };
}
const hasActiveGame = group => games.has(group);
const hasPendingInvitation = group => invitations.has(group);
setInterval(() => {
  const now = Date.now();
  for (const [g,inv] of invitations) if (now-inv.at > INVITE_MS) invitations.delete(g);
  for (const [g,game] of games) if (now-game.started > GAME_MS || now-game.lastMove > MOVE_MS) games.delete(g);
}, 5*60*1000).unref?.();

export { invitePlayer, processInvitationResponse, makeMove, endGame, hasActiveGame, hasPendingInvitation, webState, webMove };
export default { invitePlayer, processInvitationResponse, makeMove, endGame, hasActiveGame, hasPendingInvitation, webState, webMove };
