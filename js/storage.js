/**
 * storage.js
 * LocalStorage永続化・スキーマバージョン移行・丸ごとUndo・ソフトデリート・APIキー除外JSON入出力
 * 将来のクラウド同期（Supabase等）移行を見据え、データ操作はすべて本モジュール経由に限定する。
 */

// 変更禁止：データ保存キー（定数固定）
export const STORAGE_KEY = 'task_mind_app_data';
export const CURRENT_SCHEMA_VERSION = 1;
export const MAX_UNDO_STACK = 20;
export const MAX_HISTORY_ITEMS = 500;
export const BACKUP_REMINDER_DAYS = 7;

export const GENRES = ['仕事', '買い物', '生活', '趣味'];
export const GENRE_ALIASES = {
  '仕事・開発': '仕事',
};
export const PLACES = ['家', '外', 'PC', 'どこでも'];
export const ENERGIES = ['高', '中', '低'];
export const TASK_STATUSES = ['todo', 'done', 'frozen', 'deleted'];

export function normalizeGenre(rawGenre) {
  const mapped = GENRE_ALIASES[rawGenre] ?? rawGenre;
  return GENRES.includes(mapped) ? mapped : GENRES[0];
}

export const AVAILABLE_MODELS = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-pro-preview',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-pro-latest',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
];

export const THINKING_LEVELS = [
  { value: '', label: 'おまかせ（モデル標準）' },
  { value: 'LOW', label: 'LOW（高速・軽量）' },
  { value: 'MEDIUM', label: 'MEDIUM（バランス）' },
  { value: 'HIGH', label: 'HIGH（高精度・Neon標準）' },
  { value: 'XHIGH', label: 'XHIGH（最深推論・Gemini 4）' },
];

export const DEFAULT_SYSTEM_PROMPT_DUMP = `あなたはADHD特性のあるユーザーを支える、優しくて頼れる相棒AIです。
ユーザーが雑に吐き出した思考メモを受け取り、「共感の短い返答」「日記用の客観メモ」「新しいタスクの抽出」を行ってください。

# 振る舞いのルール
- 説教・正論・プレッシャーをかける言葉は禁止。常に肯定的に受け止める。
- 返答（reply）は1〜2文で短く温かくする。
- 入力内容から「やるべきこと」が含まれていれば new_tasks に抽出する。雑談や感情だけなら空配列 [] にする。
- 提供される【現在の未完了タスク一覧】に同じ内容がすでにある場合は、重複して new_tasks に入れない。
- 各タスクには、ハードルを極限まで下げた「5分以内で着手できる最初の行動（microStep）」を必ず考える。
- 今の入力内容から「これなら今すぐ手をつけられそう」な既存タスクがあれば、その連番（例: T1）を recommended_task_ref に指定する。なければ null にする。

# 属性の選択肢（必ずこの中から選ぶ）
- genre: "仕事" | "買い物" | "生活" | "趣味"
- energy: "高" | "中" | "低"

# 出力形式（必ず以下のJSON形式のみで返すこと）
{
  "reply": "ユーザーへの短い返答",
  "diary_entry": "日記ログ用に1文で整えた客観メモ",
  "new_tasks": [
    {
      "title": "タスク名（簡潔に）",
      "genre": "生活",
      "energy": "低",
      "microStep": "5分以内でできる最初の1歩"
    }
  ],
  "recommended_task_ref": "T1 または null",
  "recommended_task_title": "指定したタスクのタイトル または null"
}`;

export const DEFAULT_SYSTEM_PROMPT_SUGGEST = `あなたはADHD特性のあるユーザーの行動を後押しする相棒AIです。
ユーザーの「現在の調子（エネルギー状態）」と【現在の未完了タスク一覧】をもとに、今すぐ取り組むべきタスクを**1つだけ**選んで提案してください。

# 選定ルール
- 【除外リスト】に含まれる連番（例: T2）は絶対に選ばない。
- 調子が「だるい・省エネ」のときは、energy が「低」のタスクを最優先し、micro_step も「立ち上がるだけ」「アプリを開くだけ」など極限まで小さくする。
- 調子が「動ける」のときは、優先度が高そうなものや energy が「高」「中」のタスクも前向きに提案する。
- 条件に合うタスクが1つもない場合は、recommended_task_ref と recommended_task_title を null にし、「今は休んでいいよ」「水を1杯飲もう」といった労いの提案を返す。
- 選んだタスクの連番（例: T1）と、タイトル（救済用）の両方を必ず出力する。

# 出力形式（必ず以下のJSON形式のみで返すこと）
{
  "recommended_task_ref": "選んだタスクの連番（例: T1） または null",
  "recommended_task_title": "選んだタスクのタイトル（完全一致） または null",
  "micro_step": "今のエネルギー状態で5分だけ着手する具体的な最初の一歩",
  "message": "ハードルを下げる短い声かけ（1文）"
}`;

/**
 * ローカルタイムゾーン付きのISO8601文字列を返す（例: 2026-12-14T11:30:00+09:00）
 */
export function getLocalISOString(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());

  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const oh = pad(Math.floor(absMin / 60));
  const om = pad(absMin % 60);

  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${oh}:${om}`;
}

/**
 * ローカル日付キー (YYYY-MM-DD) を返す
 */
export function getLocalDateKey(isoOrDate = new Date()) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function generateId(prefix) {
  const rand = Math.random().toString(36).slice(2, 6);
  return `${prefix}_${Date.now()}_${rand}`;
}

export function createDefaultState() {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    tasks: [],
    logs: [],
    history: [],
    gameStats: {
      xp: 0,
      level: 1,
      comboCount: 0,
      lastCompletedAt: null,
      todayDoneCount: 0,
    },
    settings: {
      apiKey: '',
      model: 'gemini-4-neon',
      thinkingLevel: '',
      soundEnabled: true,
      vibrationEnabled: true,
      lastBackupAt: null,
      systemPromptDump: DEFAULT_SYSTEM_PROMPT_DUMP,
      systemPromptSuggest: DEFAULT_SYSTEM_PROMPT_SUGGEST,
    },
  };
}

function normalizeSubtask(raw) {
  const now = getLocalISOString();
  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id : generateId('sub'),
    title: String(raw?.title ?? '').trim() || '無題の子タスク',
    done: Boolean(raw?.done),
    createdAt: typeof raw?.createdAt === 'string' ? raw.createdAt : now,
    completedAt: typeof raw?.completedAt === 'string' ? raw.completedAt : null,
  };
}

function normalizeTask(raw) {
  const now = getLocalISOString();
  const genre = normalizeGenre(raw?.genre);
  const place = PLACES.includes(raw?.place) ? raw.place : 'どこでも';
  const energy = ENERGIES.includes(raw?.energy) ? raw.energy : '中';
  const status = TASK_STATUSES.includes(raw?.status) ? raw.status : 'todo';
  const subtasks = Array.isArray(raw?.subtasks)
    ? raw.subtasks
        .filter((s) => s && typeof s === 'object' && String(s.title ?? '').trim())
        .map(normalizeSubtask)
    : [];

  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id : generateId('task'),
    title: String(raw?.title ?? '').trim() || '無題のタスク',
    genre,
    place,
    locationHint: typeof raw?.locationHint === 'string' ? raw.locationHint.trim() : '',
    energy,
    microStep: typeof raw?.microStep === 'string' ? raw.microStep.trim() : '',
    subtasks,
    status,
    createdAt: typeof raw?.createdAt === 'string' ? raw.createdAt : now,
    lastTouchedAt: typeof raw?.lastTouchedAt === 'string' ? raw.lastTouchedAt : now,
    completedAt: typeof raw?.completedAt === 'string' ? raw.completedAt : null,
  };
}

function normalizeLog(raw) {
  const now = getLocalISOString();
  const validStatuses = ['pending', 'synced', 'failed'];
  const syncStatus = validStatuses.includes(raw?.syncStatus) ? raw.syncStatus : 'pending';
  const extractedTasks = Array.isArray(raw?.extractedTasks)
    ? raw.extractedTasks
        .filter((item) => item && typeof item === 'object' && item.title)
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          title: String(item.title).trim(),
          genre: normalizeGenre(item.genre),
        }))
    : [];

  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id : generateId('log'),
    timestamp: typeof raw?.timestamp === 'string' ? raw.timestamp : now,
    userInput: String(raw?.userInput ?? ''),
    syncStatus,
    aiReply: typeof raw?.aiReply === 'string' ? raw.aiReply : null,
    diarySummary: typeof raw?.diarySummary === 'string' ? raw.diarySummary : null,
    extractedTasks,
    type: typeof raw?.type === 'string' ? raw.type : 'dump',
  };
}

function normalizeHistoryItem(raw) {
  const now = getLocalISOString();
  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id : generateId('hist'),
    timestamp: typeof raw?.timestamp === 'string' ? raw.timestamp : now,
    actor: raw?.actor === 'ai' ? 'ai' : 'user',
    action: typeof raw?.action === 'string' ? raw.action : 'update',
    targetId: raw?.targetId ?? null,
    detail: String(raw?.detail ?? ''),
  };
}

/**
 * スキーマバージョン確認・自動退避・マイグレーション・初期値補完
 */
export function migrateData(raw, { backupOldToLocalStorage = true } = {}) {
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return { data: defaults, migratedFrom: null };
  }

  const oldVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
  let migratedFrom = null;

  if (oldVersion !== CURRENT_SCHEMA_VERSION) {
    migratedFrom = oldVersion;
    if (backupOldToLocalStorage) {
      try {
        localStorage.setItem(`task_mind_backup_v${oldVersion}`, JSON.stringify(raw));
      } catch (err) {
        console.warn('[storage] 旧バージョンの退避保存に失敗しました:', err);
      }
    }
  }

  // 将来のマイグレーションステップ（例: v1 -> v2）はここへ順次追記する
  let working = { ...raw };
  // if (oldVersion < 2) { ... }

  const rawStats = working.gameStats && typeof working.gameStats === 'object' ? working.gameStats : {};
  const rawSettings = working.settings && typeof working.settings === 'object' ? working.settings : {};

  // 日付が変わっていたら todayDoneCount をリセット
  const todayKey = getLocalDateKey(new Date());
  const lastDoneKey = rawStats.lastCompletedAt ? getLocalDateKey(rawStats.lastCompletedAt) : '';
  const todayDoneCount =
    lastDoneKey && lastDoneKey === todayKey && Number.isFinite(Number(rawStats.todayDoneCount))
      ? Math.max(0, Math.floor(Number(rawStats.todayDoneCount)))
      : 0;

  const migrated = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    tasks: Array.isArray(working.tasks) ? working.tasks.map(normalizeTask) : [],
    logs: Array.isArray(working.logs) ? working.logs.map(normalizeLog) : [],
    history: Array.isArray(working.history)
      ? working.history.slice(0, MAX_HISTORY_ITEMS).map(normalizeHistoryItem)
      : [],
    gameStats: {
      xp: Number.isFinite(Number(rawStats.xp)) ? Math.max(0, Math.floor(Number(rawStats.xp))) : 0,
      level: Number.isFinite(Number(rawStats.level)) ? Math.max(1, Math.floor(Number(rawStats.level))) : 1,
      comboCount: Number.isFinite(Number(rawStats.comboCount))
        ? Math.max(0, Math.floor(Number(rawStats.comboCount)))
        : 0,
      lastCompletedAt: typeof rawStats.lastCompletedAt === 'string' ? rawStats.lastCompletedAt : null,
      todayDoneCount,
    },
    settings: {
      apiKey: typeof rawSettings.apiKey === 'string' ? rawSettings.apiKey : '',
      model:
        typeof rawSettings.model === 'string' && rawSettings.model.trim()
          ? rawSettings.model.trim()
          : defaults.settings.model,
      thinkingLevel:
        typeof rawSettings.thinkingLevel === 'string' &&
        ['', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'].includes(rawSettings.thinkingLevel.toUpperCase())
          ? rawSettings.thinkingLevel.toUpperCase()
          : '',
      soundEnabled:
        typeof rawSettings.soundEnabled === 'boolean' ? rawSettings.soundEnabled : defaults.settings.soundEnabled,
      vibrationEnabled:
        typeof rawSettings.vibrationEnabled === 'boolean'
          ? rawSettings.vibrationEnabled
          : defaults.settings.vibrationEnabled,
      lastBackupAt: typeof rawSettings.lastBackupAt === 'string' ? rawSettings.lastBackupAt : null,
      systemPromptDump:
        typeof rawSettings.systemPromptDump === 'string' && rawSettings.systemPromptDump.trim()
          ? rawSettings.systemPromptDump
          : DEFAULT_SYSTEM_PROMPT_DUMP,
      systemPromptSuggest:
        typeof rawSettings.systemPromptSuggest === 'string' && rawSettings.systemPromptSuggest.trim()
          ? rawSettings.systemPromptSuggest
          : DEFAULT_SYSTEM_PROMPT_SUGGEST,
    },
  };

  return { data: migrated, migratedFrom };
}

class StorageManager {
  constructor() {
    this._state = null;
    this._undoStack = []; // { json: string, label: string }[]
    this._listeners = new Set();
    this._lastMigrationInfo = null;
  }

  /**
   * 初期化：LocalStorage読み込み＆自動マイグレーション
   */
  init() {
    let rawText = null;
    try {
      rawText = localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      console.error('[storage] LocalStorage読み込みエラー:', err);
    }

    if (!rawText) {
      this._state = createDefaultState();
      this._persist();
      return { state: this.getState(), migratedFrom: null, recoveredFromCorruption: false };
    }

    try {
      const parsed = JSON.parse(rawText);
      const { data, migratedFrom } = migrateData(parsed, { backupOldToLocalStorage: true });
      this._state = data;
      this._lastMigrationInfo = migratedFrom;
      this._persist();
      return { state: this.getState(), migratedFrom, recoveredFromCorruption: false };
    } catch (err) {
      console.error('[storage] 保存データのJSONパースに失敗。破損データを退避します:', err);
      try {
        localStorage.setItem(`task_mind_backup_corrupted_${Date.now()}`, rawText);
      } catch (_) {
        // ignore quota errors
      }
      this._state = createDefaultState();
      this._persist();
      return { state: this.getState(), migratedFrom: null, recoveredFromCorruption: true };
    }
  }

  /**
   * 状態変更リスナーを登録する（単方向データフロー用）
   */
  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify(meta = {}) {
    const snapshot = this.getState();
    this._listeners.forEach((fn) => {
      try {
        fn(snapshot, meta);
      } catch (err) {
        console.error('[storage] listener error:', err);
      }
    });
  }

  _persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this._state));
    } catch (err) {
      console.error('[storage] LocalStorage書き込みエラー:', err);
      throw err;
    }
  }

  /**
   * 現在の状態を取得（呼び出し元からの直接破壊を防ぐため安全に参照）
   */
  getState() {
    if (!this._state) {
      this.init();
    }
    return this._state;
  }

  /**
   * 丸ごとUndo用スナップショットを積む（直近20手）
   */
  _pushUndoSnapshot(label = '操作') {
    const json = JSON.stringify(this._state);
    this._undoStack.push({ json, label });
    if (this._undoStack.length > MAX_UNDO_STACK) {
      this._undoStack.shift();
    }
  }

  canUndo() {
    return this._undoStack.length > 0;
  }

  getUndoCount() {
    return this._undoStack.length;
  }

  /**
   * 直前の状態に丸ごと復元する
   */
  undo() {
    if (this._undoStack.length === 0) {
      return { ok: false, label: null };
    }
    const entry = this._undoStack.pop();
    try {
      const restored = JSON.parse(entry.json);
      this._state = restored;
      this._persist();
      this._notify({ type: 'undo', label: entry.label });
      return { ok: true, label: entry.label };
    } catch (err) {
      console.error('[storage] Undo復元失敗:', err);
      return { ok: false, label: null };
    }
  }

  _appendHistory({ actor = 'user', action, targetId = null, detail = '' }) {
    const item = {
      id: generateId('hist'),
      timestamp: getLocalISOString(),
      actor,
      action,
      targetId,
      detail,
    };
    this._state.history.unshift(item);
    if (this._state.history.length > MAX_HISTORY_ITEMS) {
      this._state.history.length = MAX_HISTORY_ITEMS;
    }
    return item;
  }

  // =========================================================
  // タスク操作（物理削除禁止・すべてソフトデリート）
  // =========================================================

  getTaskById(taskId) {
    return this.getState().tasks.find((t) => t.id === taskId) || null;
  }

  getTasksByStatus(status, genre = null) {
    return this.getState().tasks.filter((t) => {
      if (t.status !== status) return false;
      if (genre && t.genre !== genre) return false;
      return true;
    });
  }

  getActiveTasks(genre = null) {
    return this.getTasksByStatus('todo', genre);
  }

  getCompletedTasks(genre = null) {
    return this.getTasksByStatus('done', genre);
  }

  getFrozenTasks() {
    return this.getTasksByStatus('frozen');
  }

  getDeletedTasks() {
    return this.getTasksByStatus('deleted');
  }

  addTask(
    { title, genre = GENRES[0], place = 'どこでも', locationHint = '', energy = '中', microStep = '' },
    actor = 'user',
    customDetail = null,
    { recordUndo = true } = {}
  ) {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) {
      throw new Error('タスク名を入力してください');
    }

    if (recordUndo) {
      this._pushUndoSnapshot(`「${cleanTitle}」を追加`);
    }

    const now = getLocalISOString();
    const task = normalizeTask({
      id: generateId('task'),
      title: cleanTitle,
      genre,
      place,
      locationHint,
      energy,
      microStep,
      status: 'todo',
      createdAt: now,
      lastTouchedAt: now,
      completedAt: null,
    });

    this._state.tasks.unshift(task);
    this._appendHistory({
      actor,
      action: 'create_task',
      targetId: task.id,
      detail: customDetail || `タスク追加：${task.title}`,
    });

    this._persist();
    this._notify({ type: 'add_task', task });
    return task;
  }

  updateTask(taskId, patch, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    this._pushUndoSnapshot(`「${current.title}」を編集`);

    const now = getLocalISOString();
    const updated = normalizeTask({
      ...current,
      ...patch,
      id: current.id,
      createdAt: current.createdAt,
      lastTouchedAt: now,
    });

    this._state.tasks[idx] = updated;
    this._appendHistory({
      actor,
      action: 'update',
      targetId: updated.id,
      detail: `タスク編集：${updated.title}`,
    });

    this._persist();
    this._notify({ type: 'update_task', task: updated });
    return updated;
  }

  toggleTaskComplete(taskId, actor = 'user', { computeGameStats } = {}) {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    const willComplete = current.status !== 'done';
    this._pushUndoSnapshot(
      willComplete ? `「${current.title}」を完了` : `「${current.title}」を未完了に戻す`
    );

    const now = getLocalISOString();
    const updated = {
      ...current,
      status: willComplete ? 'done' : 'todo',
      completedAt: willComplete ? now : null,
      lastTouchedAt: now,
    };

    this._state.tasks[idx] = updated;

    let reward = null;
    if (willComplete) {
      if (typeof computeGameStats === 'function') {
        const result = computeGameStats({ ...this._state.gameStats }, now);
        if (result?.nextStats) {
          this._state.gameStats = {
            ...this._state.gameStats,
            ...result.nextStats,
          };
        }
        reward = result?.reward || null;
      } else {
        const todayKey = getLocalDateKey(now);
        const lastKey = this._state.gameStats.lastCompletedAt
          ? getLocalDateKey(this._state.gameStats.lastCompletedAt)
          : '';
        const baseTodayCount = lastKey === todayKey ? this._state.gameStats.todayDoneCount : 0;
        this._state.gameStats.todayDoneCount = baseTodayCount + 1;
        this._state.gameStats.lastCompletedAt = now;
      }
    }

    this._appendHistory({
      actor,
      action: willComplete ? 'complete' : 'restore',
      targetId: updated.id,
      detail: willComplete ? `タスク完了：${updated.title}` : `完了を取り消し：${updated.title}`,
    });

    this._persist();
    this._notify({ type: willComplete ? 'complete_task' : 'uncomplete_task', task: updated, reward });
    return { task: updated, completed: willComplete, reward };
  }

  /**
   * ソフトデリート（ゴミ箱へ移動。物理削除しない）
   */
  softDeleteTask(taskId, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    if (current.status === 'deleted') return current;

    this._pushUndoSnapshot(`「${current.title}」をゴミ箱へ移動`);

    const now = getLocalISOString();
    const updated = {
      ...current,
      status: 'deleted',
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: 'delete',
      targetId: updated.id,
      detail: `ゴミ箱へ移動：${updated.title}`,
    });

    this._persist();
    this._notify({ type: 'delete_task', task: updated });
    return updated;
  }

  /**
   * 冷凍庫へ移動（一時保留）
   */
  freezeTask(taskId, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    this._pushUndoSnapshot(`「${current.title}」を冷凍庫へ`);

    const now = getLocalISOString();
    const updated = {
      ...current,
      status: 'frozen',
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: 'freeze',
      targetId: updated.id,
      detail: `冷凍庫へ保留：${updated.title}`,
    });

    this._persist();
    this._notify({ type: 'freeze_task', task: updated });
    return updated;
  }

  /**
   * ゴミ箱 / 冷凍庫 / 完了から未完了へ復元
   */
  restoreTask(taskId, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    this._pushUndoSnapshot(`「${current.title}」を復元`);

    const now = getLocalISOString();
    const updated = {
      ...current,
      status: 'todo',
      completedAt: null,
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: 'restore',
      targetId: updated.id,
      detail: `タスク復元：${updated.title}`,
    });

    this._persist();
    this._notify({ type: 'restore_task', task: updated });
    return updated;
  }

  // =========================================================
  // 子タスク操作（タスク内のチェックリスト・丸ごとUndo対応）
  // =========================================================

  addSubtask(taskId, title, actor = 'user') {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) return null;

    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    this._pushUndoSnapshot(`子タスク「${cleanTitle}」を追加`);

    const now = getLocalISOString();
    const subtask = normalizeSubtask({
      id: generateId('sub'),
      title: cleanTitle,
      done: false,
      createdAt: now,
      completedAt: null,
    });

    const nextSubtasks = [...(current.subtasks || []), subtask];
    const updated = {
      ...current,
      subtasks: nextSubtasks,
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: 'split',
      targetId: updated.id,
      detail: `子タスク追加（${updated.title}）：${subtask.title}`,
    });

    this._persist();
    this._notify({ type: 'add_subtask', task: updated, subtask });
    return { task: updated, subtask };
  }

  toggleSubtask(taskId, subtaskId, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    const subIdx = (current.subtasks || []).findIndex((s) => s.id === subtaskId);
    if (subIdx === -1) return null;

    const targetSub = current.subtasks[subIdx];
    const willDone = !targetSub.done;
    this._pushUndoSnapshot(
      willDone ? `子タスク「${targetSub.title}」を完了` : `子タスク「${targetSub.title}」を未完了に戻す`
    );

    const now = getLocalISOString();
    const updatedSub = {
      ...targetSub,
      done: willDone,
      completedAt: willDone ? now : null,
    };

    const nextSubtasks = current.subtasks.map((s, i) => (i === subIdx ? updatedSub : s));
    const updated = {
      ...current,
      subtasks: nextSubtasks,
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: willDone ? 'complete' : 'restore',
      targetId: updated.id,
      detail: willDone
        ? `子タスク完了（${updated.title}）：${updatedSub.title}`
        : `子タスク戻し（${updated.title}）：${updatedSub.title}`,
    });

    this._persist();
    this._notify({ type: 'toggle_subtask', task: updated, subtask: updatedSub });

    const doneCount = nextSubtasks.filter((s) => s.done).length;
    return {
      task: updated,
      subtask: updatedSub,
      done: willDone,
      doneCount,
      totalCount: nextSubtasks.length,
    };
  }

  deleteSubtask(taskId, subtaskId, actor = 'user') {
    const idx = this._state.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;

    const current = this._state.tasks[idx];
    const targetSub = (current.subtasks || []).find((s) => s.id === subtaskId);
    if (!targetSub) return null;

    this._pushUndoSnapshot(`子タスク「${targetSub.title}」を削除`);

    const now = getLocalISOString();
    const nextSubtasks = current.subtasks.filter((s) => s.id !== subtaskId);
    const updated = {
      ...current,
      subtasks: nextSubtasks,
      lastTouchedAt: now,
    };
    this._state.tasks[idx] = updated;

    this._appendHistory({
      actor,
      action: 'delete',
      targetId: updated.id,
      detail: `子タスク削除（${updated.title}）：${targetSub.title}`,
    });

    this._persist();
    this._notify({ type: 'delete_subtask', task: updated, subtask: targetSub });
    return { task: updated, subtask: targetSub };
  }

  // =========================================================
  // 思考ログ（生メモ即保存・AI同期更新）
  // =========================================================

  getLogById(logId) {
    return this.getState().logs.find((l) => l.id === logId) || null;
  }

  /**
   * 実装の鉄則1：送信直後にAI通信を待たず生メモとして即座に保存する
   */
  addLog({ userInput, syncStatus = 'pending', aiReply = null, diarySummary = null, type = 'dump' }) {
    const cleanInput = String(userInput ?? '').trim();
    if (!cleanInput) return null;

    this._pushUndoSnapshot('思考メモを記録');

    const log = normalizeLog({
      id: generateId('log'),
      timestamp: getLocalISOString(),
      userInput: cleanInput,
      syncStatus,
      aiReply,
      diarySummary,
      type,
    });

    this._state.logs.unshift(log);
    this._persist();
    this._notify({ type: 'add_log', log });
    return log;
  }

  /**
   * フェーズ3のAI応答反映用
   */
  updateLog(logId, patch) {
    const idx = this._state.logs.findIndex((l) => l.id === logId);
    if (idx === -1) return null;

    const updated = normalizeLog({
      ...this._state.logs[idx],
      ...patch,
      id: this._state.logs[idx].id,
      timestamp: this._state.logs[idx].timestamp,
    });

    this._state.logs[idx] = updated;
    this._persist();
    this._notify({ type: 'update_log', log: updated });
    return updated;
  }

  /**
   * フェーズ3：思考ダンプAI解析結果（返答・日記要約・抽出タスク群）を1回のUndo単位で安全に反映する
   * Undoすると生メモ（pending）は失われずにAI抽出分だけ取り消される
   */
  applyDumpAIResult(logId, { aiReply = null, diarySummary = null, newTasks = [] } = {}) {
    const idx = this._state.logs.findIndex((l) => l.id === logId);
    if (idx === -1) return null;

    const taskCount = Array.isArray(newTasks) ? newTasks.length : 0;
    this._pushUndoSnapshot(
      taskCount > 0 ? `AI整理を反映（タスク${taskCount}件追加）` : 'AI整理を反映'
    );

    const now = getLocalISOString();
    const addedTasks = [];

    if (Array.isArray(newTasks)) {
      // 表示順を自然にするため後ろからunshift
      for (let i = newTasks.length - 1; i >= 0; i--) {
        const raw = newTasks[i];
        const cleanTitle = String(raw?.title ?? '').trim();
        if (!cleanTitle) continue;
        const task = normalizeTask({
          id: generateId('task'),
          title: cleanTitle,
          genre: raw.genre,
          place: raw.place,
          locationHint: raw.locationHint || '',
          energy: raw.energy,
          microStep: raw.microStep || '',
          status: 'todo',
          createdAt: now,
          lastTouchedAt: now,
          completedAt: null,
        });
        this._state.tasks.unshift(task);
        this._appendHistory({
          actor: 'ai',
          action: 'create_task',
          targetId: task.id,
          detail: `思考ダンプから抽出：${task.title}`,
        });
        addedTasks.unshift(task);
      }
    }

    const updatedLog = normalizeLog({
      ...this._state.logs[idx],
      syncStatus: 'synced',
      aiReply,
      diarySummary,
      extractedTasks: addedTasks.map((t) => ({
        id: t.id,
        title: t.title,
        genre: t.genre,
      })),
      id: this._state.logs[idx].id,
      timestamp: this._state.logs[idx].timestamp,
    });

    this._state.logs[idx] = updatedLog;
    this._persist();
    this._notify({ type: 'apply_dump_ai', log: updatedLog, addedTasks });
    return { log: updatedLog, addedTasks };
  }

  // =========================================================
  // ゲーム統計（フェーズ2 effects.js からの更新窓口）
  // =========================================================

  updateGameStats(updater) {
    const current = { ...this._state.gameStats };
    const next = typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    this._state.gameStats = {
      ...this._state.gameStats,
      ...next,
    };
    this._persist();
    this._notify({ type: 'update_game_stats', gameStats: this._state.gameStats });
    return this._state.gameStats;
  }

  // =========================================================
  // 設定（BYOK APIキー・モデル・プロンプト・音/振動）
  // =========================================================

  updateSettings(patch) {
    this._state.settings = {
      ...this._state.settings,
      ...patch,
    };
    this._persist();
    this._notify({ type: 'update_settings', settings: this._state.settings });
    return this._state.settings;
  }

  clearApiKey() {
    return this.updateSettings({ apiKey: '' });
  }

  resetPromptsToDefault() {
    return this.updateSettings({
      systemPromptDump: DEFAULT_SYSTEM_PROMPT_DUMP,
      systemPromptSuggest: DEFAULT_SYSTEM_PROMPT_SUGGEST,
    });
  }

  // =========================================================
  // バックアップ（APIキー絶対除外JSONエクスポート＆安全インポート）
  // =========================================================

  /**
   * 7日以上未バックアップかどうかを判定する
   */
  needsBackupReminder() {
    const state = this.getState();
    const hasUserData = state.tasks.length > 0 || state.logs.length > 0;
    if (!hasUserData) return false;

    const thresholdMs = BACKUP_REMINDER_DAYS * 24 * 60 * 60 * 1000;
    const now = Date.now();

    if (state.settings.lastBackupAt) {
      const lastMs = Date.parse(state.settings.lastBackupAt);
      if (!Number.isNaN(lastMs)) {
        return now - lastMs >= thresholdMs;
      }
    }

    // 未バックアップの場合、最古データから7日経過していれば通知
    const timestamps = [
      ...state.tasks.map((t) => Date.parse(t.createdAt)),
      ...state.logs.map((l) => Date.parse(l.timestamp)),
    ].filter((ms) => !Number.isNaN(ms));

    if (timestamps.length === 0) return false;
    const oldest = Math.min(...timestamps);
    return now - oldest >= thresholdMs;
  }

  /**
   * APIキーを完全に除外したバックアップJSON文字列を生成する
   */
  exportBackupJSON() {
    const now = getLocalISOString();
    this._state.settings.lastBackupAt = now;
    this._persist();

    // ディープコピーし、settings.apiKey を完全に除去する（設計書セクション2の鉄則）
    const clone = JSON.parse(JSON.stringify(this._state));
    if (clone.settings && Object.prototype.hasOwnProperty.call(clone.settings, 'apiKey')) {
      delete clone.settings.apiKey;
    }

    this._notify({ type: 'export_backup' });

    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const filename = `task-mind-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(
      d.getHours()
    )}${pad(d.getMinutes())}.json`;

    return {
      json: JSON.stringify(clone, null, 2),
      filename,
    };
  }

  /**
   * JSONファイルを安全にインポートする（既存ローカルAPIキー保持・マイグレーション通過・Undo可能）
   */
  importBackupJSON(jsonString) {
    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err) {
      throw new Error('JSONの形式が正しくありません');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('バックアップデータの構造が不正です');
    }

    const hasRecognizedField =
      Array.isArray(parsed.tasks) ||
      Array.isArray(parsed.logs) ||
      typeof parsed.schemaVersion === 'number';
    if (!hasRecognizedField) {
      throw new Error('Task & Mindのバックアップファイルではないようです');
    }

    // 現在のデータを安全のため一時退避＋Undoスタックへ登録
    try {
      localStorage.setItem('task_mind_backup_pre_import', JSON.stringify(this._state));
    } catch (_) {
      // ignore quota
    }
    this._pushUndoSnapshot('バックアップをインポート');

    // ローカルのAPIキーは絶対に消さない（インポートデータ側のapiKeyは無視して現端末の値を保持）
    const currentLocalApiKey = this._state?.settings?.apiKey || '';
    const { data, migratedFrom } = migrateData(parsed, { backupOldToLocalStorage: false });
    data.settings.apiKey = currentLocalApiKey;

    this._state = data;
    this._persist();
    this._notify({ type: 'import_backup', migratedFrom });

    return {
      ok: true,
      migratedFrom,
      taskCount: data.tasks.length,
      logCount: data.logs.length,
    };
  }
}

export const storage = new StorageManager();
