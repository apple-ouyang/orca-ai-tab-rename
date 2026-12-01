export const SUPPORTED_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko']

export function resolveLocale(preferred, hostLocale = 'en') {
  if (preferred && preferred !== 'auto' && SUPPORTED_LOCALES.includes(preferred)) {
    return preferred
  }
  const raw = String(hostLocale || 'en').trim().toLowerCase()
  if (raw.startsWith('zh')) {
    if (raw.includes('tw') || raw.includes('hk') || raw.includes('mo') || raw.includes('hant')) {
      return 'zh-TW'
    }
    return 'zh-CN'
  }
  if (raw.startsWith('ja')) {
    return 'ja'
  }
  if (raw.startsWith('ko')) {
    return 'ko'
  }
  return 'en'
}

export const MESSAGES = {
  en: {
    statusBarTitle: 'AI Title',
    statusBarBusy: 'AI Naming({count})',
    statusBarBusyTooltip: 'Generating concise tab title with {model}…',
    statusBarTooltip: 'Click to rename active tab (Model: {model}; First-message auto-title: {auto})',
    on: 'ON',
    off: 'OFF',
    untitled: '(Untitled)',
    notifyRenamedTitle: 'AI Title Updated',
    notifyRenameFailedTitle: 'AI Rename Failed',
    notifyNoActiveSession: 'No open chat tab found in the active workspace.',
    notifyBatchTitle: 'Batch AI Rename Complete',
    notifyBatchEmpty: 'No tabs to rename.',
    notifyBatchSummary: 'Renamed {renamed} tab(s){failedSuffix}.',
    notifyBatchFailedSuffix: ', {failed} failed',
    notifyAutoTitle: 'AI Tab Rename',
    notifyAutoEnabled: 'First-message auto-title enabled.',
    notifyAutoDisabled: 'First-message auto-title disabled (manual only).',
    notifyUndoTitle: 'Title Restored',
    notifyUndoFailedTitle: 'Undo Failed',
    errNoMessages: 'No messages available to summarize in this chat.',
    errNoUndoRecord: 'No rename history available to undo.',
    errEmptyOldTitle: 'Cannot undo because the previous title was empty.',
    errSessionClosed: 'Tab not found (it may have been closed): {id}',
    errNeedApiKey: 'Configure an API key in API Settings (or use a local OpenAI-compatible server like Ollama).'
  },
  'zh-CN': {
    statusBarTitle: 'AI 标题',
    statusBarBusy: 'AI 命名中({count})',
    statusBarBusyTooltip: '正在使用 {model} 生成标题…',
    statusBarTooltip: '点击手动重写当前工作区活跃标签标题（模型：{model}；首次自动命名：{auto}）',
    on: '开',
    off: '关',
    untitled: '(未命名)',
    notifyRenamedTitle: 'AI 标题已更新',
    notifyRenameFailedTitle: 'AI 重命名失败',
    notifyNoActiveSession: '当前工作区没有可重命名的对话标签。',
    notifyBatchTitle: '批量 AI 标题完成',
    notifyBatchEmpty: '没有需要重命名的标签。',
    notifyBatchSummary: '已重命名 {renamed} 个{failedSuffix}。',
    notifyBatchFailedSuffix: '，失败 {failed} 个',
    notifyAutoTitle: 'AI 标题',
    notifyAutoEnabled: '已开启首次对话自动命名。',
    notifyAutoDisabled: '已关闭首次对话自动命名（仅手动触发）。',
    notifyUndoTitle: '已撤回标题',
    notifyUndoFailedTitle: '撤回标题失败',
    errNoMessages: '该对话暂无可总结的消息。',
    errNoUndoRecord: '没有可撤回的重命名记录。',
    errEmptyOldTitle: '该记录原标题为空，无法撤回。',
    errSessionClosed: '找不到对应标签（可能已关闭）：{id}',
    errNeedApiKey: '请先在「API 设置」填写 API Key，或改用本机免鉴权服务（如 Ollama / LM Studio）。'
  },
  'zh-TW': {
    statusBarTitle: 'AI 標題',
    statusBarBusy: 'AI 命名中({count})',
    statusBarBusyTooltip: '正在使用 {model} 產生標題…',
    statusBarTooltip: '點擊手動重寫目前工作區分頁標題（模型：{model}；首次自動命名：{auto}）',
    on: '開',
    off: '關',
    untitled: '(未命名)',
    notifyRenamedTitle: 'AI 標題已更新',
    notifyRenameFailedTitle: 'AI 重新命名失敗',
    notifyNoActiveSession: '目前工作區沒有可重新命名的對話分頁。',
    notifyBatchTitle: '批次 AI 標題完成',
    notifyBatchEmpty: '沒有需要重新命名的分頁。',
    notifyBatchSummary: '已重新命名 {renamed} 個{failedSuffix}。',
    notifyBatchFailedSuffix: '，失敗 {failed} 個',
    notifyAutoTitle: 'AI 標題',
    notifyAutoEnabled: '已開啟首次對話自動命名。',
    notifyAutoDisabled: '已關閉首次對話自動命名（僅手動觸發）。',
    notifyUndoTitle: '已還原標題',
    notifyUndoFailedTitle: '還原標題失敗',
    errNoMessages: '此對話尚無可摘要的訊息。',
    errNoUndoRecord: '沒有可復原的重新命名紀錄。',
    errEmptyOldTitle: '該紀錄原標題為空，無法復原。',
    errSessionClosed: '找不到對應分頁（可能已關閉）：{id}',
    errNeedApiKey: '請先在「API 設定」填入 API Key，或改用本機服務（如 Ollama / LM Studio）。'
  },
  ja: {
    statusBarTitle: 'AI タイトル',
    statusBarBusy: 'AI 命名中({count})',
    statusBarBusyTooltip: '{model} でタイトルを生成中…',
    statusBarTooltip: 'クリックしてアクティブなタブをリネーム（モデル: {model} / 初回自動命名: {auto}）',
    on: 'オン',
    off: 'オフ',
    untitled: '(無題)',
    notifyRenamedTitle: 'AI タイトルを更新しました',
    notifyRenameFailedTitle: 'AI リネームに失敗しました',
    notifyNoActiveSession: '現在のワークスペースにリネーム可能なタブがありません。',
    notifyBatchTitle: '一括 AI リネーム完了',
    notifyBatchEmpty: '対象となるタブがありません。',
    notifyBatchSummary: '{renamed} 件リネームしました{failedSuffix}。',
    notifyBatchFailedSuffix: '（失敗 {failed} 件）',
    notifyAutoTitle: 'AI タイトル',
    notifyAutoEnabled: '初回メッセージ時の自動命名を有効にしました。',
    notifyAutoDisabled: '初回メッセージ時の自動命名を無効にしました（手動のみ）。',
    notifyUndoTitle: 'タイトルを元に戻しました',
    notifyUndoFailedTitle: '元に戻せませんでした',
    errNoMessages: '要約できるメッセージがありません。',
    errNoUndoRecord: '元に戻せるリネーム履歴がありません。',
    errEmptyOldTitle: '元のタイトルが空のため復元できません。',
    errSessionClosed: 'タブが見つかりません（閉じられた可能性があります）: {id}',
    errNeedApiKey: 'API 設定で API Key を入力するか、Ollama などのローカルサーバーを指定してください。'
  },
  ko: {
    statusBarTitle: 'AI 제목',
    statusBarBusy: 'AI 생성 중({count})',
    statusBarBusyTooltip: '{model} 모델로 제목을 생성하는 중…',
    statusBarTooltip: '클릭하여 현재 탭 제목 다시 쓰기 (모델: {model}, 첫 메시지 자동 제목: {auto})',
    on: '켜짐',
    off: '꺼짐',
    untitled: '(제목 없음)',
    notifyRenamedTitle: 'AI 제목 업데이트됨',
    notifyRenameFailedTitle: 'AI 제목 변경 실패',
    notifyNoActiveSession: '현재 워크스페이스에 이름을 변경할 탭이 없습니다.',
    notifyBatchTitle: '일괄 AI 제목 변경 완료',
    notifyBatchEmpty: '변경할 탭이 없습니다.',
    notifyBatchSummary: '{renamed}개 변경 완료{failedSuffix}.',
    notifyBatchFailedSuffix: ', {failed}개 실패',
    notifyAutoTitle: 'AI 제목',
    notifyAutoEnabled: '첫 메시지 자동 제목 생성을 켰습니다.',
    notifyAutoDisabled: '첫 메시지 자동 제목 생성을 껐습니다(수동 전용).',
    notifyUndoTitle: '제목 되돌림',
    notifyUndoFailedTitle: '되돌리기 실패',
    errNoMessages: '요약할 대화 메시지가 없습니다.',
    errNoUndoRecord: '되돌릴 이름 변경 기록이 없습니다.',
    errEmptyOldTitle: '이전 제목이 비어 있어 되돌릴 수 없습니다.',
    errSessionClosed: '해당 탭을 찾을 수 없습니다(닫혔을 수 있음): {id}',
    errNeedApiKey: 'API 설정에서 API 키를 입력하거나 Ollama 같은 로컬 OpenAI 호환 서버를 지정하세요.'
  }
}

export function t(locale, key, vars = {}) {
  const dict = MESSAGES[locale] || MESSAGES.en
  const template = dict[key] ?? MESSAGES.en[key] ?? key
  return String(template).replace(/\{(\w+)\}/g, (_, name) =>
    vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : ''
  )
}
