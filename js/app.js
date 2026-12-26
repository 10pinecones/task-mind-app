/**
 * app.js
 * 全体初期化・各モジュールの結合（MVP完成：storage.js + ui.js + effects.js + aiService.js）
 */

import { storage } from './storage.js';
import { ui } from './ui.js';
import { calculateCompletionReward, effects } from './effects.js';
import { analyzeThoughtDump, fetchAvailableModels, suggestTaskForSituation } from './aiService.js';

const SITUATION_META = {
  active: {
    label: '⚡ 動ける',
    aiLabel: '動ける（元気・やる気あり）',
    energyPriority: ['高', '中', '低'],
    fallbackMessage: '今の元気を活かして、これだけサクッと進めてみる？',
  },
  tired: {
    label: '🛋️ だるい',
    aiLabel: 'だるい・省エネ（エネルギー低のタスク優先）',
    energyPriority: ['低', '中', '高'],
    fallbackMessage: 'だるいよね。まずは5分だけ、軽めの最初の一歩だけやってみる？',
  },
};

const appState = {
  activeSituationKey: null,
  excludedTaskIds: new Set(),
  currentSuggestedTaskId: null,
  suggestionRequestSeq: 0,
  processingLogIds: new Set(),
};

function renderAll(state = storage.getState()) {
  ui.render(state, {
    undoCount: storage.getUndoCount(),
    needsBackup: storage.needsBackupReminder(),
    processingLogIds: appState.processingLogIds,
  });
}

function hasApiKey() {
  return Boolean(String(storage.getState().settings?.apiKey ?? '').trim());
}

/**
 * ローカル候補選定（APIキー未設定・オフライン・AIエラー時の安全フォールバック）
 */
function pickLocalSuggestion(situationKey) {
  const meta = SITUATION_META[situationKey];
  if (!meta) return null;

  const activeTasks = storage
    .getActiveTasks()
    .filter((t) => !appState.excludedTaskIds.has(t.id));

  const sorted = [...activeTasks].sort((a, b) => {
    const energyA = meta.energyPriority.indexOf(a.energy);
    const energyB = meta.energyPriority.indexOf(b.energy);
    return energyA - energyB;
  });

  return sorted[0] || null;
}

function showLocalSituationSuggestion(situationKey, { isFallback = false } = {}) {
  const meta = SITUATION_META[situationKey];
  if (!meta) return;

  const task = pickLocalSuggestion(situationKey);
  const modeLabel = isFallback ? 'ローカル提案（AI通信不可）' : 'ローカル提案';

  if (!task) {
    appState.currentSuggestedTaskId = null;
    const hadExcluded = appState.excludedTaskIds.size > 0;
    ui.showSuggestionCard({
      situationKey,
      badgeText: `${meta.label} ・ ${modeLabel}`,
      message: hadExcluded
        ? 'この状況の候補は一通り見たよ。今は水を1杯飲んでひと休みしてもOK！'
        : 'この状況に合う未完了タスクはまだないよ。今はゆっくり休んでいいよ ☕',
      taskId: null,
      taskTitle: null,
      microStep: '',
      hasNext: false,
    });
    return;
  }

  appState.currentSuggestedTaskId = task.id;
  ui.showSuggestionCard({
    situationKey,
    badgeText: `${meta.label} ・ ${modeLabel}`,
    message: meta.fallbackMessage,
    taskId: task.id,
    taskTitle: task.title,
    microStep: task.microStep || 'まずはタスクを眺めて30秒だけ準備してみる',
    hasNext: true,
  });
}

/**
 * モードB：状況4ボタンからの1点提案（APIキー設定時はGemini AI、未設定/失敗時はローカルへ自動フォールバック）
 */
async function requestSituationSuggestion(situationKey) {
  const meta = SITUATION_META[situationKey];
  if (!meta) return;

  const seq = ++appState.suggestionRequestSeq;

  if (!hasApiKey()) {
    showLocalSituationSuggestion(situationKey, { isFallback: false });
    return;
  }

  // 非ブロッキングのローディング表示
  ui.showSuggestionCard({
    situationKey,
    badgeText: `${meta.label} ・ AI提案`,
    message: '✨ 相棒AIが今の1手を選んでいます…',
    isLoading: true,
  });

  try {
    const activeTasks = storage.getActiveTasks();
    const result = await suggestTaskForSituation({
      situationLabel: meta.aiLabel,
      activeTasks,
      excludedTaskIds: Array.from(appState.excludedTaskIds),
      settings: storage.getState().settings,
    });

    // 別の状況ボタンや閉じる操作が先に行われていれば破棄
    if (seq !== appState.suggestionRequestSeq) return;

    appState.currentSuggestedTaskId = result.matchedTask?.id || null;

    const remainingCount = activeTasks.filter(
      (t) => !appState.excludedTaskIds.has(t.id) && t.id !== appState.currentSuggestedTaskId
    ).length;

    const unlinkedHint =
      !result.matchedTask && result.fallbackTitle ? '（単発提案）' : '';

    ui.showSuggestionCard({
      situationKey,
      badgeText: `${meta.label} ・ AI提案${unlinkedHint}`,
      message: result.message,
      taskId: result.matchedTask?.id || null,
      taskTitle: result.matchedTask?.title || result.fallbackTitle || null,
      microStep: result.microStep,
      hasNext: remainingCount > 0,
      isLoading: false,
    });

    ui.setCompanionMessage(result.message, '✨');
  } catch (err) {
    if (seq !== appState.suggestionRequestSeq) return;
    console.warn('[aiService] 状況別提案エラーのためローカル提案へフォールバック:', err);
    showLocalSituationSuggestion(situationKey, { isFallback: true });
    ui.showToast(`${err.message || 'AI通信に失敗'}（ローカル提案を表示しました）`, {
      isError: true,
    });
  }
}

/**
 * モードA：思考ダンプのAI自動整理（送信済みの生メモに対して非同期で実行・再試行可能）
 */
async function syncLogWithAI(logId, { isRetry = false } = {}) {
  if (appState.processingLogIds.has(logId)) return;

  const log = storage.getLogById(logId);
  if (!log) return;

  if (!hasApiKey()) {
    if (isRetry) {
      ui.showToast('右上の⚙️設定から Gemini APIキーを入力するとAI整理を実行できます');
    }
    return;
  }

  appState.processingLogIds.add(logId);
  if (log.syncStatus === 'failed') {
    storage.updateLog(logId, { syncStatus: 'pending' });
  } else {
    renderAll();
  }

  try {
    const activeTasks = storage.getActiveTasks();
    const result = await analyzeThoughtDump({
      userInput: log.userInput,
      activeTasks,
      settings: storage.getState().settings,
    });

    const applied = storage.applyDumpAIResult(logId, {
      aiReply: result.reply,
      diarySummary: result.diaryEntry,
      newTasks: result.newTasks,
    });

    const addedTasks = applied?.addedTasks || [];
    const addedCount = addedTasks.length;
    ui.setCompanionMessage(result.reply, '🌱');

    if (addedCount > 0) {
      ui.markRecentlyAddedTasks(addedTasks);
      const first = addedTasks[0];
      const uniqueGenres = [...new Set(addedTasks.map((t) => t.genre))];
      const toastMsg =
        addedCount === 1
          ? `「${first.genre}」に追加：${first.title}`
          : `「${uniqueGenres.join('・')}」に計${addedCount}件追加しました`;

      ui.showToast(toastMsg, {
        undoable: true,
        duration: 6000,
        actionLabel: '見に行く →',
        onAction: () => ui.jumpToTask(first.id, first.genre),
      });
    } else {
      ui.showToast('AI整理が完了しました（新規タスクなし）', { undoable: false });
    }

    // AIが既存タスク（または単発提案）をおすすめしてきた場合は提案カードにそっと表示
    if (result.recommendedTask) {
      appState.activeSituationKey = null;
      appState.currentSuggestedTaskId = result.recommendedTask.id;
      appState.excludedTaskIds.clear();
      ui.showSuggestionCard({
        situationKey: null,
        badgeText: '💡 思考メモからのおすすめ',
        message: result.reply,
        taskId: result.recommendedTask.id,
        taskTitle: result.recommendedTask.title,
        microStep:
          result.recommendedTask.microStep || 'まずは最初の1歩だけ5分やってみよう',
        hasNext: false,
      });
    } else if (result.recommendedFallbackTitle) {
      // 実装の鉄則3：IDもタイトルも一致しなかった場合はエラーにせず単発提案として表示
      appState.activeSituationKey = null;
      appState.currentSuggestedTaskId = null;
      ui.showSuggestionCard({
        situationKey: null,
        badgeText: '💡 思考メモからの単発提案',
        message: result.reply,
        taskId: null,
        taskTitle: result.recommendedFallbackTitle,
        microStep: 'できる範囲で5分だけ触ってみよう',
        hasNext: false,
      });
    }
  } catch (err) {
    console.warn('[aiService] 思考ダンプ整理エラー:', err);
    // 実装の鉄則1：生メモは絶対に消さず failed に更新して再試行ボタンを出す
    storage.updateLog(logId, { syncStatus: 'failed' });
    ui.setCompanionMessage(
      'AI通信に失敗しちゃったけど、メモはちゃんと保存したよ！あとで再試行できるよ。',
      '📝'
    );
    ui.showToast(`${err.message || 'AI整理に失敗しました'}（メモは保存済）`, {
      isError: true,
      duration: 5000,
    });
  } finally {
    appState.processingLogIds.delete(logId);
    renderAll();
  }
}

function triggerDownload(filename, content) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function initApp() {
  const initResult = storage.init();

  ui.init({
    onUndo() {
      ui.clearAllTaskStamps();
      const res = storage.undo();
      if (res.ok) {
        ui.setCompanionMessage(`「${res.label}」を元に戻したよ。焦らずいこう。`, '↩️');
        ui.showToast(`元に戻しました（${res.label}）`, { undoable: false });
      }
    },

    onQuickAddTask({ title, genre, fromLogsTab = false }) {
      const created = storage.addTask(
        {
          title,
          genre,
          energy: '中',
          microStep: '',
        },
        'user'
      );
      const settings = storage.getState().settings;
      ui.setCompanionMessage(`「${created.title}」を「${created.genre}」にピン留めしたよ！`, '📌');

      if (fromLogsTab) {
        effects.triggerTaskAdd({ settings });
        ui.markRecentlyAddedTasks([created]);
        ui.showToast(`「${created.genre}」に追加：${created.title}`, {
          undoable: true,
          duration: 5000,
          actionLabel: '見に行く →',
          onAction: () => ui.jumpToTask(created.id, created.genre),
        });
      } else {
        effects.playTaskAddSound({ soundEnabled: settings.soundEnabled });
        effects.vibrate(12, { vibrationEnabled: settings.vibrationEnabled });
        ui.playTaskPinIn(created.id, {
          onPinLand: ({ x, y }) => effects.spawnPinSparkle({ x, y }),
        });
        ui.showToast(`「${created.genre}」に追加：${created.title}`, { undoable: true });
      }
    },

    onDumpSubmit(text) {
      // 実装の鉄則1：AI通信を待たずにまず生メモ（pending）として即座にLocalStorageへ保存
      const log = storage.addLog({
        userInput: text,
        syncStatus: 'pending',
        type: 'dump',
      });
      if (!log) return;

      effects.playSoftPop({ soundEnabled: storage.getState().settings.soundEnabled });

      if (hasApiKey()) {
        ui.setCompanionMessage('メモを保存したよ！いま裏側でAIが整理してるね…', '⏳');
        syncLogWithAI(log.id, { isRetry: false });
      } else {
        ui.setCompanionMessage(
          '思考メモを保存したよ！⚙️設定でGemini APIキーを入れると自動でタスク仕分けもできるよ。',
          '📝'
        );
        ui.showToast('思考メモを保存しました（APIキー未設定のためローカル保存のみ）', {
          undoable: true,
        });
      }
    },

    onRetryLogSync(logId) {
      syncLogWithAI(logId, { isRetry: true });
    },

    onSaveTask(payload) {
      if (payload.id) {
        const updated = storage.updateTask(payload.id, payload, 'user');
        if (updated) {
          ui.setCompanionMessage(`「${updated.title}」を更新したよ。`, '✏️');
          ui.showToast(`「${updated.title}」を更新しました`, { undoable: true });
        }
      } else {
        const created = storage.addTask(payload, 'user');
        const settings = storage.getState().settings;
        effects.playTaskAddSound({ soundEnabled: settings.soundEnabled });
        effects.vibrate(12, { vibrationEnabled: settings.vibrationEnabled });
        ui.playTaskPinIn(created.id, {
          onPinLand: ({ x, y }) => effects.spawnPinSparkle({ x, y }),
        });
        ui.setCompanionMessage(`「${created.title}」を掲示板にピン留めしたよ！`, '📌');
        ui.showToast(`「${created.title}」を追加しました`, { undoable: true });
      }
    },

    onToggleTaskComplete({ taskId, clientX, clientY, fromSuggestion = false }) {
      const res = storage.toggleTaskComplete(taskId, 'user', {
        computeGameStats: calculateCompletionReward,
      });
      if (!res) return;

      if (res.completed) {
        const reward = res.reward;
        const settings = storage.getState().settings;

        // タスクカード上に「CLEAR!」ハンコを押印 → 最大明度で発光 → 端部から光の粒子に崩れる演出
        ui.playTaskStamp(taskId, {
          onCrumbleStart: (rect) => {
            effects.spawnLuminousCrumble(rect, { soundEnabled: settings.soundEnabled });
          },
        });
        if (fromSuggestion) {
          effects.spawnStampOverlay({ x: clientX, y: clientY });
        }

        effects.triggerTaskComplete({
          x: clientX,
          y: clientY,
          reward,
          settings,
        });

        if (reward?.leveledUp) {
          ui.setCompanionMessage(
            `レベルアップ！Lv.${reward.nextLevel} になったよ！「${res.task.title}」もおつかれさま✨`,
            '🌟'
          );
        } else if (reward && reward.comboCount >= 2) {
          ui.setCompanionMessage(
            `${reward.comboCount} COMBO! いいテンポだね！「${res.task.title}」完了 (+${reward.xpGained}XP)🔥`,
            '🔥'
          );
        } else {
          ui.setCompanionMessage(
            `「${res.task.title}」完了おつかれさま！+${reward?.xpGained ?? 20} XP 🎉`,
            '🎉'
          );
        }

        ui.showToast(`「${res.task.title}」を完了しました`, { undoable: true });
        if (fromSuggestion || appState.currentSuggestedTaskId === taskId) {
          ui.clearSuggestionCard();
          appState.suggestionRequestSeq++;
          appState.activeSituationKey = null;
          appState.currentSuggestedTaskId = null;
          appState.excludedTaskIds.clear();
        }
      } else {
        ui.clearTaskStamp(taskId);
        ui.setCompanionMessage(`「${res.task.title}」を未完了に戻したよ。`, '🌱');
        ui.showToast(`「${res.task.title}」を未完了に戻しました`, { undoable: true });
      }
    },

    onFreezeTask(taskId) {
      const task = storage.freezeTask(taskId, 'user');
      if (!task) return;
      ui.setCompanionMessage(`「${task.title}」を冷凍庫へ一時保留したよ。今は忘れてOK！`, '🧊');
      ui.showToast(`「${task.title}」を冷凍庫へ移動しました`, { undoable: true });
    },

    onDeleteTask(taskId) {
      const task = storage.softDeleteTask(taskId, 'user');
      if (!task) return;
      ui.setCompanionMessage(`「${task.title}」をゴミ箱へ移したよ（いつでも復元OK）。`, '🗑️');
      ui.showToast(`「${task.title}」をゴミ箱へ移動しました`, { undoable: true });
    },

    onRestoreTask(taskId) {
      const task = storage.restoreTask(taskId, 'user');
      if (!task) return;
      ui.setCompanionMessage(`「${task.title}」をタスクリストに戻したよ。`, '↩️');
      ui.showToast(`「${task.title}」を復元しました`, { undoable: true });
    },

    onAddSubtask({ taskId, title }) {
      const res = storage.addSubtask(taskId, title, 'user');
      if (!res) return;
      const settings = storage.getState().settings;
      ui.playSubtaskAdded(res.subtask.id);
      effects.playSubtaskAddSound({ soundEnabled: settings.soundEnabled });
      effects.vibrate(10, { vibrationEnabled: settings.vibrationEnabled });
      ui.setCompanionMessage(`小さく分けてえらい！「${res.subtask.title}」を追加したよ。`, '✦');
    },

    onToggleSubtask({ taskId, subtaskId, clientX, clientY }) {
      const res = storage.toggleSubtask(taskId, subtaskId, 'user');
      if (!res) return;
      const settings = storage.getState().settings;

      if (res.done) {
        effects.spawnParticles({ x: clientX, y: clientY, comboCount: 1 });
        effects.playSoftPop({ soundEnabled: settings.soundEnabled });
        effects.vibrate(15, { vibrationEnabled: settings.vibrationEnabled });

        if (res.doneCount === res.totalCount) {
          ui.setCompanionMessage(
            `子タスク全クリ（${res.doneCount}/${res.totalCount}）！あとは親タスクに CLEAR! を押そう🎉`,
            '🎉'
          );
        } else {
          ui.setCompanionMessage(
            `一歩前進！「${res.subtask.title}」完了（${res.doneCount}/${res.totalCount}）`,
            '✨'
          );
        }
      }
    },

    onDeleteSubtask({ taskId, subtaskId }) {
      const res = storage.deleteSubtask(taskId, subtaskId, 'user');
      if (!res) return;
      ui.showToast(`子タスク「${res.subtask.title}」を削除しました`, { undoable: true });
    },

    onSituationSelect(situationKey) {
      if (appState.activeSituationKey !== situationKey) {
        appState.activeSituationKey = situationKey;
        appState.excludedTaskIds.clear();
      }
      requestSituationSuggestion(situationKey);
    },

    onSituationNext() {
      if (!appState.activeSituationKey) return;
      if (appState.currentSuggestedTaskId) {
        appState.excludedTaskIds.add(appState.currentSuggestedTaskId);
      }
      requestSituationSuggestion(appState.activeSituationKey);
    },

    onSuggestionClose() {
      appState.suggestionRequestSeq++;
      appState.activeSituationKey = null;
      appState.currentSuggestedTaskId = null;
      appState.excludedTaskIds.clear();
    },

    onTestEffects({ clientX, clientY }) {
      const settings = storage.getState().settings;
      effects.spawnStampOverlay({ x: clientX, y: clientY });
      effects.triggerTaskComplete({
        x: clientX,
        y: clientY,
        reward: { xpGained: 25, comboCount: 2, leveledUp: false },
        settings,
      });
    },

    async onFetchModels(inputApiKey = '') {
      const apiKey = inputApiKey || storage.getState().settings.apiKey;
      ui.setFetchModelsLoading(true);
      try {
        const models = await fetchAvailableModels({ apiKey });
        if (models.length === 0) {
          ui.showToast('利用可能なGeminiモデルが見つかりませんでした', { isError: true });
          return;
        }
        ui.setModelOptions(models, storage.getState().settings.model);
        ui.showToast(`最新の利用可能モデルを ${models.length}件 取得しました`);
      } catch (err) {
        ui.showToast(err.message || 'モデル一覧の取得に失敗しました', { isError: true });
      } finally {
        ui.setFetchModelsLoading(false);
      }
    },

    onSaveSettings(patch, toastMsg = null) {
      storage.updateSettings(patch);
      if (toastMsg) {
        ui.showToast(toastMsg);
      }
    },

    onClearApiKey() {
      storage.clearApiKey();
      ui.showToast('APIキーを削除しました');
    },

    onResetPrompts() {
      storage.resetPromptsToDefault();
      ui.openSettingsModal();
      ui.showToast('AI定型文を初期値に戻しました');
    },

    onExportBackup() {
      const { json, filename } = storage.exportBackupJSON();
      triggerDownload(filename, json);
      ui.showToast('バックアップJSONを書き出しました（APIキー除外済）');
    },

    onImportBackup(jsonString) {
      try {
        const result = storage.importBackupJSON(jsonString);
        ui.openSettingsModal();
        const migMsg =
          result.migratedFrom !== null ? `（v${result.migratedFrom}から自動移行）` : '';
        ui.showToast(
          `インポート完了：タスク${result.taskCount}件 / ログ${result.logCount}件${migMsg}`,
          { undoable: true }
        );
      } catch (err) {
        ui.showToast(err.message || 'インポートに失敗しました', { isError: true });
      }
    },
  });

  // 単方向データフロー：storageの状態変化を検知して即座に再描画
  storage.subscribe((state) => {
    renderAll(state);
  });

  // 初回描画
  renderAll(initResult.state);

  if (initResult.recoveredFromCorruption) {
    ui.showToast('破損データを退避し、初期状態で起動しました', { isError: true });
  } else if (initResult.migratedFrom !== null) {
    ui.showToast(`データを v${initResult.migratedFrom} から最新形式へ自動移行しました`);
  }
}

document.addEventListener('DOMContentLoaded', initApp);
