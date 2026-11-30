// 對局結算文案與棋譜標記共用的純函式。
export function drawReasonText(reason) {
  return {
    noCapture: '連續 60 步沒有吃子，判和',
    noMoves: '場上沒有任何一家能走棋，判和',
    agreed: '雙方同意和局',
  }[reason] ?? null;
}

export function recordMeta({ online, localMode, room, aiVersion, useSearch }) {
  const hasAI = online
    ? Object.values(room?.seats ?? {}).some(seat => seat?.ai)
    : localMode !== 'duelTeam';
  // 連線房間的 mode 是 four/two；雙人合作與敵對由是否有電腦座位區分。
  const mode = online
    ? room?.mode === 'four' ? 'onlineFour'
      : room?.mode === 'two' ? (hasAI ? 'onlineCoop' : 'onlineDuel') : null
    : localMode;
  return { mode, aiVersion: hasAI ? aiVersion : null,
    ai: hasAI ? (online ? 'heuristic' : useSearch ? 'search' : 'heuristic') : null };
}
