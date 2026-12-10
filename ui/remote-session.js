// 連線版的對局：跟 localSession 長得一模一樣，所以 app.js 一行都不用改。
//
// 這條界線是當初就鋪好的（CLAUDE.md「架構決定：AI 跑在伺服器」）：
// 畫面只跟這一層要「我看得到的東西」，不碰房間、不碰別人的棋子身分。
//
// 兩邊真正的差別只有一個：**權威在誰身上**。
//   localSession：房間就在瀏覽器裡，說了算。
//   remoteSession：伺服器說了算，這裡只是把動作送出去、把推回來的狀態存起來。
// 所以這裡不做任何「先假裝走了」的樂觀更新——暗棋一旦前後端狀態不一致，
// 玩家會看到自己的棋子跳回去，比慢半秒難受得多。
import { SEATS } from '../engine/src/board.mjs?v=256';
import { legalMoves as calcLegalMoves, validateSetup, movePath } from '../engine/src/rules.mjs?v=256';
import { GAME_WS } from './config.js?v=256';
import { ensureAccount, accountAfterRefused } from './account.js?v=256';
import { gameStats } from '../engine/src/game-tally.mjs?v=256';
import { randomLayout } from '../engine/src/random-layout.mjs?v=256';

// 權杖與代稱放 WebSocket 子協定，不放網址（資安複審 12/10）；子協定只能用安全字元，代稱另外編碼
const encodeProtocolValue = (value) => encodeURIComponent(value).replace(/[!'()*]/g,
  ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

export const socketHandshake = (base, code, nickname, token) => ({
  url: `${base}/room/${encodeURIComponent(code)}/ws`,
  protocols: ['army-auth', `auth.${token}`, `nick.${encodeProtocolValue(nickname ?? '')}`],
});

// 伺服器沒告訴我這一手的結果時，從前後盤面推回來：
// 終點現在是我的棋＝走過去了（原本有敵人就是吃掉了）、空的＝同歸於盡、還是敵人＝我死了。
function outcomeFromBoards(before, after, seat, to) {
  const had = before?.at?.[to];
  const now = after?.board?.at?.[to];
  if (now && now.seat === seat) return had ? 'defenderDead' : 'moved';
  if (!now) return 'bothDead';
  return 'attackerDead';
}

export async function remoteSession({ code, nickname, onState, onError, onHistory, onGameEnd } = {}) {
  const acc = await ensureAccount();
  let state = null;                  // 伺服器推來的最新狀態
  let prev = null;                   // 上一則狀態（播動畫時畫的是這一個）
  let events = [];                   // 最近一手的事件（給動畫）
  let draft = {};                    // 佈陣階段自己那幾家的暫存陣型
  const waiters = [];                // 等下一則狀態的人
  let ws = null, reconnectTimer = null, reconnectAttempts = 0, connecting = false, closed = false;
  let token = acc.token;

  const connect = (authToken) => new Promise((resolve, reject) => {
    const { url, protocols } = socketHandshake(GAME_WS, code, nickname, authToken);
    const sock = new WebSocket(url, protocols);
    // 訊息要在 open 之前就接好：伺服器一接上就會送第一份狀態
    sock.addEventListener('message', onMessage);
    let opened = false;
    sock.addEventListener('open', () => { opened = true; resolve(sock); }, { once: true });
    sock.addEventListener('error', () => {
      if (!opened) reject(new Error('連不上伺服器'));
    });
    sock.addEventListener('close', () => {
      if (!opened) reject(new Error('連不上伺服器'));
      else if (!closed && sock === ws) {
        onError?.('與伺服器的連線中斷，正在重連');
        scheduleReconnect();
      }
    });
  });

  const nextState = () => new Promise((resolve) => waiters.push(resolve));

  function onMessage(ev) {
    let msg = null;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'error') { onError?.(msg.message); return; }
    if (msg.type !== 'state') return;
    // 剛連上時伺服器會多送一份公開版棋譜（只有座位、起訖、結果，沒有身分），
    // 讓斷線重連的人把戰報接回來。
    if (msg.history) onHistory?.(msg.history);
    prev = state;
    state = msg.state;
    events = msg.events ?? [];
    // 別人可能在本機動畫播完前就按重開；收到局終封包時先交給畫面保存棋譜。
    if (state.status === 'ended' && (prev?.status !== 'ended' || prev?.round !== state.round))
      onGameEnd?.(state);
    if (prev?.round !== state.round) draft = {}; // 新局不能沿用上一局未送出的佈陣草稿
    // 佈陣階段：第一次拿到自己的陣型就存成草稿，之後以本機的草稿為準
    // （玩家正在拖曳，不能被伺服器推來的預設陣型蓋掉）。
    for (const [seat, layout] of Object.entries(state.yourLayouts ?? {}))
      draft[seat] ??= { ...layout };
    // ⚠ 伺服器沒給我的陣型時，自己先生一份——不然佈陣畫面上一顆棋子都沒有，
    //    玩家完全動不了（實際踩過：Worker 版本較舊，yourLayouts 是空的）。
    //    這不是猜伺服器的狀態：按下「確定佈陣」時送出去的本來就是這份草稿，送出即為準。
    if (state.status === 'setup')
      for (const seat of state.you?.seats ?? []) draft[seat] ??= randomLayout(seat);
    while (waiters.length) waiters.shift()(state);
    // 把「上一則狀態」一起交出去：要播別人那一手的動畫，畫面得先退回他動之前。
    onState?.({ state, prev, events });
  }

  try { ws = await connect(token); }
  catch (e) {
    const fresh = await accountAfterRefused(acc);       // 帳號在別台刪掉了：換好再連一次
    if (!fresh) throw e;
    token = fresh.token;
    ws = await connect(token);
  }

  async function reconnect() {
    if (closed || connecting || ws?.readyState === WebSocket.OPEN) return;
    connecting = true;
    try {
      const sock = await connect(token);
      if (closed) { sock.close(); return; }
      ws = sock;
      reconnectAttempts = 0;
      onError?.('已回到同一局');
    } catch {
      reconnectAttempts++;
      const fresh = await accountAfterRefused({ token }).catch(() => null);
      if (fresh?.token && fresh.token !== token) token = fresh.token;
      scheduleReconnect();
    } finally { connecting = false; }
  }

  function scheduleReconnect(immediate = false) {
    if (closed || ws?.readyState === WebSocket.OPEN) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    const delay = immediate ? 0 : Math.min(2000, 500 * 2 ** reconnectAttempts);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; reconnect(); }, delay);
  }

  const onOnline = () => scheduleReconnect(true);
  const onVisible = () => { if (document.visibilityState === 'visible') scheduleReconnect(true); };
  globalThis.addEventListener?.('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);

  const send = (action) => {
    if (ws?.readyState !== WebSocket.OPEN) {
      scheduleReconnect(true);
      onError?.('連線中斷，正在重連，請稍後再試');
      return false;
    }
    ws.send(JSON.stringify(action));
    return true;
  };
  const mySeats = () => state?.you?.seats ?? [];
  const seatSet = (arr) => new Set(arr ?? []);

  // 走法在本機算得出來——自己棋子的身分本來就在手上，位置又是公開的。
  // 這不是信任前端：伺服器收到走子時會**再驗一次**，前端算錯或造假都過不了。
  const gameLike = () => {
    if (!state?.board) return null;
    const at = new Map(Object.entries(state.board.at));
    return { at, turn: state.board.turn, revealedFlags: new Set(state.board.revealedFlags ?? []) };
  };

  return {
    // 連線版沒有「本機的 AI」——電腦在伺服器上跑
    isAI: () => false,
    ownerOf: (seat) => (mySeats().includes(seat) ? 'me' : 'other'),
    seatsOwnedBy: () => mySeats(),
    get controllers() { return SEATS.map(s => (mySeats().includes(s) ? 'me' : 'other')); },

    // 座位上顯示的名字：連線版要顯示真人的暱稱，而不是「你／對家」這種固定字串。
    // ⚠ 還要標出「相對於我」的方位：三家電腦全叫「電腦」的話，戰報上三行
    //    「電腦：移動」根本分不出是誰（GPT 實測回饋，Lynch 同意要修）。
    //    方位是相對的——行棋順序逆時針，我的下一家是右家、對面是對家（隊友）、再來是左家。
    seatNames: () => {
      const me = mySeats()[0] ?? 0;
      const where = (s) => ['', '右家', '對家・隊友', '左家'][(s - me + 4) % 4];
      return SEATS.map(s => {
        const info = state?.seats?.[s];
        if (!info) return `P${s}`;
        if (mySeats().includes(s)) return `${info.nickname}（你）`;
        const tag = where(s);
        const off = !info.ai && !info.connected ? '・離線' : '';
        return `${info.nickname}（${tag}${off}）`;
      });
    },

    // 房間資訊（大廳畫面要用）
    roomInfo: () => (state ? {
      code: state.code, mode: state.mode, fill: state.fill, turnSeconds: state.turnSeconds,
      round: state.round, status: state.status, isPublic: !!state.isPublic,
      seats: state.seats, you: state.you, isHost: !!state.you?.isHost,
      rematch: state.rematch ?? null,
      entrustedSeats: state.entrustedSeats ?? [],
      lobby: state.lobby ?? null,          // 配對大廳的公開桌才有：誰準備好了、誰何時可以被請離
    } : null),

    snapshot: async () => ({
      status: state?.status ?? 'lobby',
      round: state?.round ?? 1,
      turn: state?.board?.turn ?? null,
      plies: state?.plies ?? 0,
      setupDeadline: state?.setupDeadline ?? null,
      turnDeadline: state?.turnDeadline ?? null,
      entrustedSeats: seatSet(state?.entrustedSeats),
      pliesSinceCapture: state?.pliesSinceCapture ?? 0,
      liveSeats: 4 - (state?.eliminated?.length ?? 0),
      readySeats: seatSet(state?.readySeats),
      board: state?.board ?? null,
      result: state?.result ?? null,
      eliminated: seatSet(state?.eliminated),
      revealedFlags: seatSet(state?.board?.revealedFlags),
    }),

    layout: async (seat) => ({ ...(draft[seat] ?? {}) }),

    legalMoves: async (seat, from) => {
      const g = gameLike();
      if (!g || state.status !== 'playing') return [];
      if (g.at.get(from)?.seat !== seat) return [];
      try { return calcLegalMoves(g, from); } catch { return []; }
    },

    setLayout: async (seat, layout) => {
      const v = validateSetup(seat, layout);
      if (!v.ok) return { ok: false, error: v.errors[0] };
      draft[seat] = { ...layout };
      return { ok: true };
    },

    swap: async (seat, a, b) => {
      const layout = { ...(draft[seat] ?? {}) };
      [layout[a], layout[b]] = [layout[b], layout[a]];
      const v = validateSetup(seat, layout);
      if (!v.ok) return { ok: false, error: v.errors[0] };
      draft[seat] = layout;
      return { ok: true };
    },

    confirmSetup: async () => {
      if (!send({ type: 'layout', layouts: draft })) return { started: false };
      const s = await nextState();
      return { started: s.status === 'playing' };
    },

    // 倒數由伺服器的鬧鐘處理，前端不需要推它——但介面要留著，app.js 會叫。
    tick: async () => ({ started: state?.status === 'playing' }),

    move: async (seat, from, to) => {
      const g = gameLike();
      const before = g ? { at: Object.fromEntries(g.at), turn: g.turn } : null;
      const beforePly = state?.plies;
      const piece = g?.at.get(from)?.piece ?? null;
      let path = [from, to];
      try { if (g) path = movePath(g, from, to); } catch { /* 伺服器會再算一次 */ }
      if (!send({ type: 'move', from, to })) throw new Error('連線中斷，正在重連');
      await nextState();
      if (state?.plies === beforePly) throw new Error('這手沒有走成，請依最新盤面再試');
      // ⚠ 一定要挑出**自己這一手**。舊版伺服器把三家電腦一口氣走完才推一次狀態，
      //    events 裡是最後那家電腦的走法——拿它來播自己的動畫，就會沿著別人的路線、
      //    用別人的勝負結果演一遍（Lynch：「我看不到自己移動的動畫」）。
      const mine = events.find(e => e.type === 'move' && e.seat === seat);
      const mv = mine ?? { type: 'move', seat, from, to, path,
        outcome: outcomeFromBoards(before, state, seat, to) };
      return { events: mine ? events : [mv], move: { ...mv, piece, path: mv.path ?? path }, before };
    },

    // 電腦在伺服器上自己走，前端不必問
    aiMove: async () => null,

    offerDraw: async () => {
      send({ type: 'offerDraw' });
      await nextState();
      return { accepted: state?.result?.type === 'draw' };
    },

    resign: async () => {
      send({ type: 'resign' });
      await nextState();
      return state?.result ?? null;
    },

    // 統計要看全場真實身分。伺服器在**局終**才把全盤與棋譜送過來
    // （見 engine/src/room.mjs 與 server/room-server.mjs 的 ended 分支），
    // 所以這裡跟本機版走同一支 gameStats——結算畫面、頭銜、成就全部一致。
    // 局中拿不到，回 null，app.js 就不畫統計那一段。
    stats: async (seat) => {
      const moves = state?.record?.moves;
      if (!moves || !state?.board) return null;
      return gameStats({
        pieces: Object.values(state.board.at ?? {}),
        moves, seat: seat ?? mySeats()[0] ?? 0, plies: state.plies ?? 0,
        outAt: state.record.outAt ?? {},
      });
    },
    record: async () => (state?.record ?? null),
    revealAll: async () => null,           // 連線版永遠不給：那是單機除錯用的

    setupBoard: async (seat) => {
      const at = {};
      for (const [s, layout] of Object.entries(draft))
        for (const [id, piece] of Object.entries(layout))
          at[id] = Number(s) === seat ? { seat: Number(s), piece } : { seat: Number(s) };
      return { at, turn: seat, revealedFlags: [] };
    },

    // 大廳階段的動作（入座、開始）沒有回傳值，直接送出去等伺服器推新狀態。
    // 不做成一個個方法是因為那只是轉發，包起來反而多一層要維護。
    send: (action) => send(action),

    cancelEntrust: () => send({ type: 'cancelEntrust' }),

    close: () => {
      closed = true;
      clearTimeout(reconnectTimer);
      globalThis.removeEventListener?.('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      ws?.close();
      while (waiters.length) waiters.shift()(state);
    },
  };
}
