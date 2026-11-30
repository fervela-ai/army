// 帳號：第一次進站自動就有，玩家完全無感。
//
// Lynch 的三條前提（docs/ACCOUNTS.md）：
//   1.「打開就能玩」不能破壞——所以不問任何問題就先給帳號。
//   2. 零個資——不收 email、不收真名。
//   3.「我最怕資安問題」——所以沒有密碼、沒有 OAuth、也沒有 passkey（他明確說不要）。
//
// 換裝置靠「還原碼」：一組抄得下來的短碼，在新裝置貼上就接續同一個帳號。
// **只有在玩家已經有東西可失去的時候才提出**——那時他才有動機去抄。
import { GAME_ENDPOINT } from './config.js?v=254';

const KEY = 'army-online:account';

const load = () => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; }
};
const save = (acc) => {
  try { localStorage.setItem(KEY, JSON.stringify(acc)); } catch { /* 無痕模式就只有這一次 */ }
};

const post = async (path, body, token) => {
  const res = await fetch(GAME_ENDPOINT + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `連線失敗（${res.status}）`), { status: res.status });
  return data;
};

// 取得可用的帳號。沒有就跟伺服器要一個。
// ⚠ 還原碼只有這一次拿得到（伺服器只存雜湊），所以拿到就存進本機，
//   讓玩家之後隨時看得到——不然他永遠不知道自己有這個東西。
export async function ensureAccount() {
  const have = load();
  if (have?.token) return have;
  const data = await post('/auth/anon');
  const acc = { userId: data.userId, token: data.token, recovery: data.recovery };
  save(acc);
  return acc;
}

export const currentAccount = () => load();

// 伺服器不認這個權杖（別台把帳號刪了，或權杖到期）：先用還原碼接回，接不回才換一個全新的匿名帳號。
// 沒有這一段的話，這台會一直拿死權杖去連，而產品沒有登入畫面，永遠連不上。
// 只換帳號那一筆；代稱、戰績、陣型都留著。連不上網路就丟錯、什麼都不動。
async function renewAccount(dead) {
  const now = load();
  if (now?.token && now.token !== dead.token) return now;      // 別的分頁已經換好了
  if (dead.recovery) {
    try { return await redeem(dead.recovery); }
    catch (e) { if (e.status !== 404) throw e; }
  }
  forgetLocalAccount();
  return ensureAccount();
}

// 要帶權杖的請求都走這裡：收到 401 就換帳號，再試一次。
export async function postAuthed(path, makeBody) {
  const acc = await ensureAccount();
  try { return await post(path, makeBody?.(acc), acc.token); }
  catch (e) {
    if (e.status !== 401) throw e;
    const fresh = await renewAccount(acc);
    return post(path, makeBody?.(fresh), fresh.token);
  }
}

// WebSocket 連不上時問一下是不是權杖失效；是的話換好並回傳新帳號，不是就回 null。
export async function accountAfterRefused(acc) {
  try { await post('/auth/check', {}, acc.token); return null; }
  catch (e) { return e.status === 401 ? renewAccount(acc) : null; }
}

// 在新裝置貼上還原碼，接續同一個帳號
export async function redeem(code) {
  const data = await post('/auth/redeem', { code });
  // 記下這組碼：之後在「我的帳號」看得到，刪帳號時也靠它把伺服器上的雜湊一起刪掉。
  const acc = { userId: data.userId, token: data.token, recovery: code };
  save(acc);
  return acc;
}

// 換一組新的還原碼。用途：Lynch 問過「還原碼可以自行更改？」——
// 抄在紙上被別人看到、或想換一組好記的，都需要這個。
export async function rotateRecovery() {
  const acc = load();
  if (!acc?.token) throw new Error('還沒有帳號');
  const data = await postAuthed('/auth/rotate', (a) => ({ old: a.recovery ?? null }));
  save({ ...load(), recovery: data.recovery });
  return data.recovery;
}

// 開一間房，拿到邀請碼
export async function createRoom({ mode = 'four', fill = 'mate', turnSeconds = 60 } = {}) {
  const data = await postAuthed('/room', () => ({ mode, fill, turnSeconds }));
  return data.code;
}

// 這台裝置要不要重來一次（Lynch：「一開始三連敗，我就想刪掉這個帳號重來」）。
// 只清本機——伺服器上的舊帳號還在，還原碼還救得回來，所以這不是不可逆的刪除。
export function forgetLocalAccount() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

// 刪除我的帳號（App Store 規定 App 內要能自己刪）：伺服器刪帳號與還原碼，
// 本機刪掉這個遊戲存的所有東西（帳號、代稱、戰績、陣型、勳章）。不能復原。
// 伺服器失敗就丟錯，本機不動——不然畫面說刪了、伺服器其實還在。
export async function deleteAccount() {
  const acc = load();
  if (acc?.token) await post('/auth/delete', { recovery: acc.recovery ?? null }, acc.token);
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('army-online:') || k.startsWith('ffunnel:army:')) localStorage.removeItem(k);
  } catch { /* 無痕模式 */ }
}
