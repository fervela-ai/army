// 房號可從鍵盤、貼上或邀請網址進來；先轉半形，再只保留英數字。
export function normalizeRoomCode(raw) {
  return String(raw ?? '').normalize('NFKC').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

export function checkRoomCode(raw) {
  const code = normalizeRoomCode(raw);
  if (!code) return { code, error: '房號只能是數字或英文字母' };
  if (!/^[A-Z0-9]{6}$/.test(code)) return { code, error: '房號是六位數字，再確認一下。' };
  return { code, error: '' };
}
