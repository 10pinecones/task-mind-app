/**
 * ui.js
 * 単純再描画（単方向データフロー）・左右フリックタブ切替・手動タスク操作・トースト/モーダル
 */

import {
  AVAILABLE_MODELS,
  GENRES,
  THINKING_LEVELS,
  getLocalDateKey,
  normalizeGenre,
} from './storage.js';
import { CLEAR_STAMP_SVG, XP_PER_LEVEL, isComboActive } from './effects.js';

export const TABS = [
  { id: 'logs', label: '思考ログ', emoji: '📝', type: 'logs' },
  { id: 'genre_仕事', label: '仕事', emoji: '💻', type: 'genre', genre: '仕事' },
  { id: 'genre_買い物', label: '買い物', emoji: '🛒', type: 'genre', genre: '買い物' },
  { id: 'genre_生活', label: '生活', emoji: '🏠', type: 'genre', genre: '生活' },
  { id: 'genre_趣味', label: '趣味', emoji: '🎨', type: 'genre', genre: '趣味' },
];

const GENRE_EMOJI = {
  仕事: '💻',
  買い物: '🛒',
  生活: '🏠',
  趣味: '🎨',
};

const ACTION_LABELS = {
  create_task: 'タスク追加',
  complete: '完了',
  split: '分解',
  freeze: '冷凍庫へ',
  delete: 'ゴミ箱へ',
  restore: '復元',
  update: '編集',
};

function getParchmentVariant(taskId = '') {
  let hash = 0;
  const s = String(taskId);
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return (hash % 4) + 1;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTimeHHMM(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDateHeading(dateKey) {
  if (!dateKey) return '日付不明';
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const weekdays = ['日', '月', '火', '水', '木', '金', '土'];
  const todayKey = getLocalDateKey(new Date());
  const suffix = dateKey === todayKey ? ' ・ 今日' : '';
  return `${y}/${m}/${d} (${weekdays[dt.getDay()]})${suffix}`;
}

function formatDateTimeShort(isoString) {
  if (!isoString) return '未実施';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '未実施';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

const UI_STATE_KEY = 'task_mind_ui_state';

export class UIManager {
  constructor() {
    this.activeTabIndex = 0;
    this.openSubview = null; // 'trash' | 'frozen' | 'history' | null
    this.handlers = {};
    this._toastTimer = null;
    this._currentSuggestion = null;
    this._activeSituationKey = null;
    this._lastState = null;
    this._processingLogIds = new Set();
    this._recentTaskIds = new Set();
    this._unreadByGenre = new Map();
    this._stampingTasks = new Map(); // taskId -> { startedAt, glowStartedAt, crumbleStartedAt, phase, ... }
    this._pinningTaskIds = new Map(); // taskId -> timeoutId
    this._enteringSubtaskIds = new Map(); // subtaskId -> timeoutId
    this._expandedTaskIds = new Set();
    this._openCompletedGenres = new Set();
    this._lastGenre = GENRES[0];

    // Task modal form selections
    this._selectedGenre = GENRES[0];

    this.el = {};
  }

  init(handlers) {
    this.handlers = handlers;
    this._loadUIState();
    this._cacheElements();
    this._initModelSelect();
    this._initTaskFormPills();
    this._bindEvents();
    this._bindSwipeEvents();
  }

  _loadUIState() {
    try {
      const raw = localStorage.getItem(UI_STATE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;

      if (typeof parsed.activeTabId === 'string') {
        const normalizedTabId =
          parsed.activeTabId === 'genre_仕事・開発' ? 'genre_仕事' : parsed.activeTabId;
        const idx = TABS.findIndex((t) => t.id === normalizedTabId);
        if (idx !== -1) {
          this.activeTabIndex = idx;
          if (TABS[idx].type === 'genre') {
            this._lastGenre = TABS[idx].genre;
          }
        }
      }
      if (typeof parsed.lastGenre === 'string') {
        this._lastGenre = normalizeGenre(parsed.lastGenre);
      }
      if (Array.isArray(parsed.expandedTaskIds)) {
        this._expandedTaskIds = new Set(
          parsed.expandedTaskIds.filter((id) => typeof id === 'string').slice(0, 50)
        );
      }
      if (Array.isArray(parsed.openCompletedGenres)) {
        this._openCompletedGenres = new Set(
          parsed.openCompletedGenres
            .filter((g) => typeof g === 'string')
            .map((g) => normalizeGenre(g))
        );
      }
    } catch (_) {
      // ignore corrupted UI view state
    }
  }

  _saveUIState() {
    try {
      const activeTab = TABS[this.activeTabIndex] || TABS[0];
      const payload = {
        activeTabId: activeTab.id,
        lastGenre: this._lastGenre,
        expandedTaskIds: Array.from(this._expandedTaskIds).slice(-50),
        openCompletedGenres: Array.from(this._openCompletedGenres),
      };
      localStorage.setItem(UI_STATE_KEY, JSON.stringify(payload));
    } catch (_) {
      // ignore storage quota errors
    }
  }

  _cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      backupReminderBtn: $('backup-reminder-btn'),
      headerUndoBtn: $('header-undo-btn'),
      undoCountBadge: $('undo-count-badge'),
      headerMenuBtn: $('header-menu-btn'),
      headerMenuDropdown: $('header-menu-dropdown'),
      menuTrashCount: $('menu-trash-count'),
      menuFrozenCount: $('menu-frozen-count'),
      menuHistoryCount: $('menu-history-count'),
      headerSettingsBtn: $('header-settings-btn'),

      companionAvatar: $('companion-avatar'),
      companionMessage: $('companion-message'),
      levelBadge: $('level-badge'),
      xpBarFill: $('xp-bar-fill'),
      comboBadge: $('combo-badge'),
      todayDoneBadge: $('today-done-badge'),

      situationBtns: Array.from(document.querySelectorAll('.situation-btn')),
      suggestionCard: $('suggestion-card'),
      suggestionBadge: $('suggestion-badge'),
      suggestionCloseBtn: $('suggestion-close-btn'),
      suggestionMessage: $('suggestion-message'),
      suggestionTaskBox: $('suggestion-task-box'),
      suggestionTaskTitle: $('suggestion-task-title'),
      suggestionMicroStep: $('suggestion-micro-step'),
      suggestionDoneBtn: $('suggestion-done-btn'),
      suggestionNextBtn: $('suggestion-next-btn'),

      tabBar: $('tab-bar'),
      tabViewport: $('tab-viewport'),
      tabContent: $('tab-content'),
      toastRegion: $('toast-region'),

      aiWaitingBar: $('ai-waiting-bar'),
      aiWaitingText: $('ai-waiting-text'),
      quickAddBar: $('quick-add-bar'),
      dumpForm: $('dump-form'),
      dumpInput: $('dump-input'),
      dumpSubmitBtn: $('dump-submit-btn'),

      // Task modal
      taskModal: $('task-modal'),
      taskModalTitle: $('task-modal-title'),
      taskForm: $('task-form'),
      taskEditId: $('task-edit-id'),
      taskTitleInput: $('task-title-input'),
      taskGenrePills: $('task-genre-pills'),
      taskMicrostepInput: $('task-microstep-input'),
      taskLocationHintInput: $('task-location-hint-input'),
      taskDeleteInModalBtn: $('task-delete-in-modal-btn'),
      taskSubmitBtn: $('task-submit-btn'),

      // Subview modal
      subviewModal: $('subview-modal'),
      subviewModalTitle: $('subview-modal-title'),
      subviewBody: $('subview-body'),

      // Settings modal
      settingsModal: $('settings-modal'),
      settingsApiKeyInput: $('settings-apikey-input'),
      toggleApiKeyBtn: $('toggle-apikey-visibility-btn'),
      saveApiKeyBtn: $('save-apikey-btn'),
      clearApiKeyBtn: $('clear-apikey-btn'),
      apiKeyStatusBadge: $('apikey-status-badge'),
      settingsModelSelect: $('settings-model-select'),
      settingsThinkingLevelSelect: $('settings-thinking-level-select'),
      fetchModelsBtn: $('fetch-models-btn'),
      settingsCustomModelInput: $('settings-custom-model-input'),
      applyCustomModelBtn: $('apply-custom-model-btn'),
      testEffectsBtn: $('test-effects-btn'),
      settingsSoundToggle: $('settings-sound-toggle'),
      settingsVibrationToggle: $('settings-vibration-toggle'),
      settingsPromptDump: $('settings-prompt-dump'),
      settingsPromptSuggest: $('settings-prompt-suggest'),
      savePromptsBtn: $('save-prompts-btn'),
      resetPromptsBtn: $('reset-prompts-btn'),
      backupStatusText: $('backup-status-text'),
      exportJsonBtn: $('export-json-btn'),
      importJsonInput: $('import-json-input'),
      settingsSchemaVersion: $('settings-schema-version'),
    };
  }

  _initModelSelect(models = null) {
    const items = Array.isArray(models) && models.length > 0
      ? models
      : AVAILABLE_MODELS.map((id) => ({ id, displayName: id }));

    this.el.settingsModelSelect.innerHTML = items
      .map((m) => {
        const label = m.displayName && m.displayName !== m.id ? `${m.id} (${m.displayName})` : m.id;
        return `<option value="${escapeHtml(m.id)}">${escapeHtml(label)}</option>`;
      })
      .join('');

    if (this.el.settingsThinkingLevelSelect && !this.el.settingsThinkingLevelSelect.options.length) {
      this.el.settingsThinkingLevelSelect.innerHTML = THINKING_LEVELS.map(
        (t) => `<option value="${escapeHtml(t.value)}">${escapeHtml(t.label)}</option>`
      ).join('');
    }
  }

  setModelOptions(models, currentModel = null) {
    this._initModelSelect(models);
    const target = currentModel || this._lastState?.settings?.model;
    if (target) {
      this._ensureModelOption(target);
      this.el.settingsModelSelect.value = target;
    }
  }

  _ensureModelOption(modelId) {
    if (!modelId) return;
    const exists = Array.from(this.el.settingsModelSelect.options).some(
      (opt) => opt.value === modelId
    );
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = modelId;
      opt.textContent = `${modelId} (カスタム)`;
      this.el.settingsModelSelect.prepend(opt);
    }
  }

  setFetchModelsLoading(isLoading) {
    this.el.fetchModelsBtn.disabled = isLoading;
    this.el.fetchModelsBtn.textContent = isLoading ? '⏳ 取得中…' : '🔄 APIから最新一覧を取得';
  }

  _initTaskFormPills() {
    this._renderPillGroup(this.el.taskGenrePills, GENRES, this._selectedGenre, (val) => {
      this._selectedGenre = val;
    });
  }

  _renderPillGroup(container, options, selectedValue, onSelect, labelFn = (v) => v) {
    container.innerHTML = options
      .map(
        (opt) => `
          <button
            type="button"
            class="pill-option ${opt === selectedValue ? 'selected' : ''}"
            data-value="${escapeHtml(opt)}"
            role="radio"
            aria-checked="${opt === selectedValue ? 'true' : 'false'}"
          >${escapeHtml(labelFn(opt))}</button>
        `
      )
      .join('');

    container.onclick = (e) => {
      const btn = e.target.closest('.pill-option');
      if (!btn) return;
      const val = btn.dataset.value;
      onSelect(val);
      container.querySelectorAll('.pill-option').forEach((node) => {
        const isSel = node.dataset.value === val;
        node.classList.toggle('selected', isSel);
        node.setAttribute('aria-checked', String(isSel));
      });
    };
  }

  _bindEvents() {
    // Header Undo
    this.el.headerUndoBtn.addEventListener('click', () => {
      this.handlers.onUndo?.();
    });

    // Header Menu Dropdown
    this.el.headerMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = this.el.headerMenuDropdown.classList.contains('hidden');
      this.el.headerMenuDropdown.classList.toggle('hidden', !willOpen);
      this.el.headerMenuBtn.setAttribute('aria-expanded', String(willOpen));
    });

    this.el.headerMenuDropdown.addEventListener('click', (e) => {
      const item = e.target.closest('[data-subview]');
      if (!item) return;
      this._closeDropdown();
      this.openSubviewModal(item.dataset.subview);
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu-wrapper')) {
        this._closeDropdown();
      }
    });

    // Settings & Backup Reminder
    this.el.headerSettingsBtn.addEventListener('click', () => {
      this._closeDropdown();
      this.openSettingsModal();
    });

    this.el.backupReminderBtn.addEventListener('click', () => {
      this.openSettingsModal({ scrollToBackup: true });
    });

    // Situation 4 Buttons
    this.el.situationBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const sitKey = btn.dataset.situation;
        this.handlers.onSituationSelect?.(sitKey);
      });
    });

    this.el.suggestionCloseBtn.addEventListener('click', () => {
      this.clearSuggestionCard();
      this.handlers.onSuggestionClose?.();
    });

    this.el.suggestionDoneBtn.addEventListener('click', (e) => {
      if (!this._currentSuggestion?.taskId) return;
      const rect = this.el.suggestionDoneBtn.getBoundingClientRect();
      this.handlers.onToggleTaskComplete?.({
        taskId: this._currentSuggestion.taskId,
        clientX: e.clientX || rect.left + rect.width / 2,
        clientY: e.clientY || rect.top + rect.height / 2,
        fromSuggestion: true,
      });
    });

    this.el.suggestionNextBtn.addEventListener('click', () => {
      this.handlers.onSituationNext?.();
    });

    // Tab Bar clicks
    this.el.tabBar.addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      const idx = Number(btn.dataset.tabIndex);
      if (!Number.isNaN(idx)) {
        this.switchTab(idx);
      }
    });

    // Tab Content delegated events
    this.el.tabContent.addEventListener('click', (e) => {
      const addBtn = e.target.closest('[data-action="open-add-task"]');
      if (addBtn) {
        this.openTaskModal({ defaultGenre: addBtn.dataset.genre || GENRES[0] });
        return;
      }

      const checkBtn = e.target.closest('[data-action="toggle-complete"]');
      if (checkBtn) {
        const rect = checkBtn.getBoundingClientRect();
        this.handlers.onToggleTaskComplete?.({
          taskId: checkBtn.dataset.taskId,
          clientX: e.clientX || rect.left + rect.width / 2,
          clientY: e.clientY || rect.top + rect.height / 2,
        });
        return;
      }

      const editBtn = e.target.closest('[data-action="edit-task"]');
      if (editBtn) {
        const task = this._lastState?.tasks.find((t) => t.id === editBtn.dataset.taskId);
        if (task) this.openTaskModal({ task });
        return;
      }

      const freezeBtn = e.target.closest('[data-action="freeze-task"]');
      if (freezeBtn) {
        this.handlers.onFreezeTask?.(freezeBtn.dataset.taskId);
        return;
      }

      const deleteBtn = e.target.closest('[data-action="delete-task"]');
      if (deleteBtn) {
        this.handlers.onDeleteTask?.(deleteBtn.dataset.taskId);
        return;
      }

      const retryBtn = e.target.closest('[data-action="retry-log-sync"]');
      if (retryBtn) {
        this.handlers.onRetryLogSync?.(retryBtn.dataset.logId);
        return;
      }

      const jumpBtn = e.target.closest('[data-action="jump-to-task"]');
      if (jumpBtn) {
        this.jumpToTask(jumpBtn.dataset.taskId, jumpBtn.dataset.genre);
        return;
      }

      const subToggleBtn = e.target.closest('[data-action="toggle-subtask"]');
      if (subToggleBtn) {
        const rect = subToggleBtn.getBoundingClientRect();
        this.handlers.onToggleSubtask?.({
          taskId: subToggleBtn.dataset.taskId,
          subtaskId: subToggleBtn.dataset.subtaskId,
          clientX: e.clientX || rect.left + rect.width / 2,
          clientY: e.clientY || rect.top + rect.height / 2,
        });
        return;
      }

      const subDeleteBtn = e.target.closest('[data-action="delete-subtask"]');
      if (subDeleteBtn) {
        this.handlers.onDeleteSubtask?.({
          taskId: subDeleteBtn.dataset.taskId,
          subtaskId: subDeleteBtn.dataset.subtaskId,
        });
        return;
      }

      const subAddBtn = e.target.closest('[data-action="add-subtask"]');
      if (subAddBtn) {
        this._submitInlineSubtask(subAddBtn.dataset.taskId);
        return;
      }

      const toggleExpandTrigger = e.target.closest('[data-action="toggle-parchment"]');
      if (toggleExpandTrigger) {
        const card = toggleExpandTrigger.closest('.task-card');
        if (card) this.toggleTaskExpand(card.dataset.taskId, card);
        return;
      }

      // カードのヘッダー領域タップでも伸縮（ボタン操作は除外）
      const clickedCard = e.target.closest('.task-card');
      if (clickedCard && !e.target.closest('button')) {
        const inHead = e.target.closest('.parchment-head');
        if (inHead) {
          this.toggleTaskExpand(clickedCard.dataset.taskId, clickedCard);
        }
      }
    });

    // 子タスク入力欄での Enter キー即追加（日本語変換中は無視）
    this.el.tabContent.addEventListener('keydown', (e) => {
      const input = e.target.closest('.subtask-add-input');
      if (!input) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this._submitInlineSubtask(input.dataset.taskId, { keepFocus: true });
      }
    });

    // 完了済みアコーディオンの開閉状態を記憶（capture: true で toggle イベントを拾う）
    this.el.tabContent.addEventListener(
      'toggle',
      (e) => {
        const details = e.target;
        if (!(details instanceof HTMLDetailsElement)) return;
        const genre = details.dataset.completedGenre;
        if (!genre) return;
        if (details.open) {
          this._openCompletedGenres.add(genre);
        } else {
          this._openCompletedGenres.delete(genre);
        }
        this._saveUIState();
      },
      true
    );

    // Subview modal delegated events
    this.el.subviewBody.addEventListener('click', (e) => {
      const restoreBtn = e.target.closest('[data-action="restore-task"]');
      if (restoreBtn) {
        this.handlers.onRestoreTask?.(restoreBtn.dataset.taskId);
        return;
      }

      const deleteBtn = e.target.closest('[data-action="delete-task"]');
      if (deleteBtn) {
        this.handlers.onDeleteTask?.(deleteBtn.dataset.taskId);
      }
    });

    // Bottom Quick Task Add Form (auto-expand textarea + instant Enter add)
    this.el.dumpInput.addEventListener('input', () => this._autoResizeTextarea());
    this.el.dumpInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.el.dumpForm.requestSubmit();
      }
    });

    this.el.dumpForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.el.dumpInput.value.trim();
      if (!text) return;
      this.el.dumpInput.value = '';
      this._autoResizeTextarea();
      const activeTab = TABS[this.activeTabIndex] || TABS[0];
      this.handlers.onQuickAddTask?.({
        title: text,
        genre: this.getTargetGenreForQuickAdd(),
        fromLogsTab: activeTab.type === 'logs',
      });
    });

    // Task Add/Edit Form
    this.el.taskForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const title = this.el.taskTitleInput.value.trim();
      if (!title) return;

      const payload = {
        id: this.el.taskEditId.value || null,
        title,
        genre: this._selectedGenre,
        microStep: this.el.taskMicrostepInput.value.trim(),
        locationHint: this.el.taskLocationHintInput.value.trim(),
      };

      this.handlers.onSaveTask?.(payload);
      this.closeModal('task-modal');
    });

    this.el.taskDeleteInModalBtn.addEventListener('click', () => {
      const id = this.el.taskEditId.value;
      if (!id) return;
      this.handlers.onDeleteTask?.(id);
      this.closeModal('task-modal');
    });

    // Settings Modal actions
    this.el.toggleApiKeyBtn.addEventListener('click', () => {
      const isPassword = this.el.settingsApiKeyInput.type === 'password';
      this.el.settingsApiKeyInput.type = isPassword ? 'text' : 'password';
      this.el.toggleApiKeyBtn.textContent = isPassword ? '隠す' : '表示';
    });

    this.el.saveApiKeyBtn.addEventListener('click', () => {
      const key = this.el.settingsApiKeyInput.value.trim();
      this.handlers.onSaveSettings?.({ apiKey: key }, 'APIキーをローカル保存しました');
    });

    this.el.clearApiKeyBtn.addEventListener('click', () => {
      this.el.settingsApiKeyInput.value = '';
      this.handlers.onClearApiKey?.();
    });

    this.el.settingsModelSelect.addEventListener('change', () => {
      const selected = this.el.settingsModelSelect.value;
      this.el.settingsCustomModelInput.value = selected;
      this.handlers.onSaveSettings?.({ model: selected }, `モデルを ${selected} に変更しました`);
    });

    this.el.settingsThinkingLevelSelect.addEventListener('change', () => {
      const level = this.el.settingsThinkingLevelSelect.value;
      this.handlers.onSaveSettings?.(
        { thinkingLevel: level },
        level ? `思考レベルを ${level} に設定しました` : '思考レベルをモデル標準に戻しました'
      );
    });

    this.el.fetchModelsBtn.addEventListener('click', () => {
      const candidateKey = this.el.settingsApiKeyInput.value.trim();
      this.handlers.onFetchModels?.(candidateKey);
    });

    this.el.applyCustomModelBtn.addEventListener('click', () => {
      const customId = this.el.settingsCustomModelInput.value.trim().replace(/^models\//, '');
      if (!customId) return;
      this._ensureModelOption(customId);
      this.el.settingsModelSelect.value = customId;
      this.handlers.onSaveSettings?.({ model: customId }, `モデルを ${customId} に設定しました`);
    });

    this.el.testEffectsBtn.addEventListener('click', (e) => {
      const rect = this.el.testEffectsBtn.getBoundingClientRect();
      this.handlers.onTestEffects?.({
        clientX: e.clientX || rect.left + rect.width / 2,
        clientY: e.clientY || rect.top + rect.height / 2,
      });
    });

    this.el.settingsSoundToggle.addEventListener('change', () => {
      this.handlers.onSaveSettings?.({ soundEnabled: this.el.settingsSoundToggle.checked });
    });

    this.el.settingsVibrationToggle.addEventListener('change', () => {
      this.handlers.onSaveSettings?.({ vibrationEnabled: this.el.settingsVibrationToggle.checked });
    });

    this.el.savePromptsBtn.addEventListener('click', () => {
      this.handlers.onSaveSettings?.(
        {
          systemPromptDump: this.el.settingsPromptDump.value.trim(),
          systemPromptSuggest: this.el.settingsPromptSuggest.value.trim(),
        },
        'AI定型文を保存しました'
      );
    });

    this.el.resetPromptsBtn.addEventListener('click', () => {
      this.handlers.onResetPrompts?.();
    });

    this.el.exportJsonBtn.addEventListener('click', () => {
      this.handlers.onExportBackup?.();
    });

    this.el.importJsonInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        this.handlers.onImportBackup?.(text);
      } catch (err) {
        this.showToast('ファイルの読み込みに失敗しました', { isError: true });
      }
    });

    // Modal closing (close button, backdrop click, Escape key)
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeModal(btn.dataset.closeModal));
    });

    [this.el.taskModal, this.el.subviewModal, this.el.settingsModal].forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          this.closeModal(backdrop.id);
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this._closeDropdown();
        this.closeModal('task-modal');
        this.closeModal('subview-modal');
        this.closeModal('settings-modal');
      }
    });
  }

  /**
   * 左右フリックでタブ切替
   */
  _bindSwipeEvents() {
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let tracking = false;

    const viewport = this.el.tabViewport;

    viewport.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1) return;
        const tag = e.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        const touch = e.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        startTime = Date.now();
        tracking = true;
      },
      { passive: true }
    );

    viewport.addEventListener(
      'touchend',
      (e) => {
        if (!tracking || e.changedTouches.length !== 1) return;
        tracking = false;
        const touch = e.changedTouches[0];
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;
        const dt = Date.now() - startTime;

        const isHorizontal = Math.abs(dx) > Math.abs(dy) * 1.25;
        const isSwipeDistance = Math.abs(dx) >= 48 || (Math.abs(dx) >= 30 && dt < 220);
        if (!isHorizontal || !isSwipeDistance) return;

        if (dx < 0 && this.activeTabIndex < TABS.length - 1) {
          this.switchTab(this.activeTabIndex + 1, 'left');
        } else if (dx > 0 && this.activeTabIndex > 0) {
          this.switchTab(this.activeTabIndex - 1, 'right');
        }
      },
      { passive: true }
    );
  }

  _autoResizeTextarea() {
    const ta = this.el.dumpInput;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  }

  _closeDropdown() {
    this.el.headerMenuDropdown.classList.add('hidden');
    this.el.headerMenuBtn.setAttribute('aria-expanded', 'false');
  }

  // =========================================================
  // タブ切替＆単方向フル再描画
  // =========================================================

  getTargetGenreForQuickAdd() {
    const activeTab = TABS[this.activeTabIndex];
    if (activeTab?.type === 'genre') {
      return activeTab.genre;
    }
    return this._lastGenre || GENRES[0];
  }

  _updateBottomInputPrompt() {
    const activeTab = TABS[this.activeTabIndex];
    const isGenreTab = activeTab?.type === 'genre';
    this.el.quickAddBar?.classList.toggle('hidden', !isGenreTab);
    if (!this.el.dumpInput) return;
    const genre = this.getTargetGenreForQuickAdd();
    this.el.dumpInput.placeholder = `「${genre}」にタスクを追加…`;
  }

  switchTab(index, direction = null) {
    if (index < 0 || index >= TABS.length) return;
    const prev = this.activeTabIndex;
    this.activeTabIndex = index;

    const nextTab = TABS[index];
    if (nextTab?.type === 'genre') {
      this._lastGenre = nextTab.genre;
      this._unreadByGenre.delete(nextTab.genre);
    }

    this._saveUIState();
    this._updateBottomInputPrompt();

    if (!direction && prev !== index) {
      direction = index > prev ? 'left' : 'right';
    }

    if (this._lastState) {
      this._renderTabBar(this._lastState);
      this._renderActiveTabContent(this._lastState, direction);
    }
    this.el.tabViewport.scrollTop = 0;
  }

  /**
   * AIが新しく抽出したタスクをハイライト＆タブの未読(+N)バッジに反映する
   */
  markRecentlyAddedTasks(addedTasks = []) {
    if (!Array.isArray(addedTasks) || addedTasks.length === 0) return;
    const activeTab = TABS[this.activeTabIndex];

    for (const task of addedTasks) {
      this._recentTaskIds.add(task.id);
      if (!(activeTab?.type === 'genre' && activeTab.genre === task.genre)) {
        this._unreadByGenre.set(task.genre, (this._unreadByGenre.get(task.genre) || 0) + 1);
      }
    }

    if (this._lastState) {
      this._renderTabBar(this._lastState);
      this._renderActiveTabContent(this._lastState, null);
    }
  }

  /**
   * 指定タスクのジャンルタブへ1タップ移動し、対象カードへスクロール＆強調フラッシュする
   */
  jumpToTask(taskId, fallbackGenre = null) {
    const liveTask = this._lastState?.tasks.find((t) => t.id === taskId) || null;
    if (liveTask?.status === 'deleted') {
      this.openSubviewModal('trash');
      return;
    }
    if (liveTask?.status === 'frozen') {
      this.openSubviewModal('frozen');
      return;
    }

    const targetGenre = liveTask?.genre || fallbackGenre;
    const tabIdx = TABS.findIndex((t) => t.type === 'genre' && t.genre === targetGenre);
    if (tabIdx !== -1) {
      this.switchTab(tabIdx);
    }

    if (!taskId) return;
    // ジャンプ時は羊皮紙を開いて詳細・5分ステップもすぐ見えるようにする
    this._expandedTaskIds.add(taskId);
    this._saveUIState();
    if (this._lastState) {
      this._renderActiveTabContent(this._lastState, null);
    }

    requestAnimationFrame(() => {
      const card = this.el.tabContent.querySelector(
        `.task-card[data-task-id="${CSS.escape(taskId)}"]`
      );
      if (!card) return;
      const details = card.closest('details');
      if (details) details.open = true;
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.remove('is-jump-flash');
      void card.offsetWidth;
      card.classList.add('is-jump-flash');
    });
  }

  _submitInlineSubtask(taskId, { keepFocus = false } = {}) {
    if (!taskId) return;
    const input = this.el.tabContent.querySelector(
      `.subtask-add-input[data-task-id="${CSS.escape(taskId)}"]`
    );
    if (!input) return;
    const title = input.value.trim();
    if (!title) {
      input.focus();
      return;
    }
    input.value = '';
    this.handlers.onAddSubtask?.({ taskId, title });
    if (keepFocus) {
      requestAnimationFrame(() => {
        const nextInput = this.el.tabContent.querySelector(
          `.subtask-add-input[data-task-id="${CSS.escape(taskId)}"]`
        );
        nextInput?.focus();
      });
    }
  }

  /**
   * 羊皮紙タスクカードの伸縮（DOM再描画なしで滑らかに開閉）
   */
  toggleTaskExpand(taskId, cardEl = null) {
    if (!taskId) return;
    const willExpand = !this._expandedTaskIds.has(taskId);
    if (willExpand) {
      this._expandedTaskIds.add(taskId);
    } else {
      this._expandedTaskIds.delete(taskId);
    }
    this._saveUIState();

    const card =
      cardEl ||
      this.el.tabContent.querySelector(`.task-card[data-task-id="${CSS.escape(taskId)}"]`);
    if (card) {
      card.classList.toggle('is-expanded', willExpand);
      const btn = card.querySelector('[data-action="toggle-parchment"]');
      if (btn) {
        btn.setAttribute('aria-expanded', String(willExpand));
        btn.setAttribute('aria-label', willExpand ? '羊皮紙をたたむ' : '羊皮紙を広げる');
      }
    }
  }

  /**
   * 状態が変化するたびに呼ばれる単方向再描画エントリポイント
   */
  render(state, { undoCount = 0, needsBackup = false, processingLogIds = null } = {}) {
    this._lastState = state;
    if (processingLogIds instanceof Set) {
      this._processingLogIds = new Set(processingLogIds);
    }

    this._renderHeader(state, undoCount, needsBackup);
    this._renderStatsBar(state);
    this._renderWaitingBar();
    this._updateBottomInputPrompt();
    this._renderTabBar(state);
    this._renderActiveTabContent(state, null);

    // サブビューや設定モーダルが開いていれば同時に最新化
    if (this.openSubview && !this.el.subviewModal.classList.contains('hidden')) {
      this._renderSubviewContent(state, this.openSubview);
    }
    if (!this.el.settingsModal.classList.contains('hidden')) {
      this._syncSettingsStatus(state);
    }
  }

  _renderHeader(state, undoCount, needsBackup) {
    const canUndo = undoCount > 0;
    this.el.headerUndoBtn.disabled = !canUndo;
    this.el.undoCountBadge.textContent = String(undoCount);
    this.el.undoCountBadge.classList.toggle('hidden', !canUndo);

    this.el.backupReminderBtn.classList.toggle('hidden', !needsBackup);

    const trashCount = state.tasks.filter((t) => t.status === 'deleted').length;
    const frozenCount = state.tasks.filter((t) => t.status === 'frozen').length;
    this.el.menuTrashCount.textContent = String(trashCount);
    this.el.menuFrozenCount.textContent = String(frozenCount);
    this.el.menuHistoryCount.textContent = String(state.history.length);
  }

  _renderStatsBar(state) {
    const stats = state.gameStats || { xp: 0, level: 1, comboCount: 0, todayDoneCount: 0 };
    const xpInLevel = stats.xp % XP_PER_LEVEL;
    const progressPercent = Math.min(100, Math.round((xpInLevel / XP_PER_LEVEL) * 100));
    this.el.levelBadge.textContent = `Lv.${stats.level}`;
    this.el.xpBarFill.style.width = `${progressPercent}%`;
    this.el.xpBarFill.parentElement?.setAttribute(
      'title',
      `XP: ${xpInLevel} / ${XP_PER_LEVEL} (累計 ${stats.xp} XP)`
    );

    const activeCombo = isComboActive(stats);
    this.el.comboBadge.classList.toggle('hidden', !activeCombo);
    if (activeCombo) {
      this.el.comboBadge.textContent = `🔥 ${stats.comboCount} COMBO`;
    }

    this.el.todayDoneBadge.textContent = `今日 ${stats.todayDoneCount}件`;
  }

  setCompanionMessage(message, avatar = '🌱') {
    if (this.el.companionAvatar) this.el.companionAvatar.textContent = avatar;
    if (this.el.companionMessage) this.el.companionMessage.textContent = message;
  }

  _renderWaitingBar() {
    const count = this._processingLogIds.size;
    const isBusy = count > 0;
    this.el.aiWaitingBar.classList.toggle('hidden', !isBusy);
    if (isBusy) {
      this.el.aiWaitingText.textContent =
        count > 1
          ? `相棒AIが ${count}件 のメモを整理中…（このまま操作OK）`
          : '相棒AIが返信・タスクを整理中…（このまま操作OK）';
    }
    const strip = this.el.companionAvatar?.closest('.companion-strip');
    strip?.classList.toggle('is-thinking', isBusy);
  }

  _renderTabBar(state) {
    const countsByGenre = {};
    for (const genre of GENRES) countsByGenre[genre] = 0;
    for (const task of state.tasks) {
      if (task.status === 'todo' && countsByGenre[task.genre] !== undefined) {
        countsByGenre[task.genre] += 1;
      }
    }

    this.el.tabBar.innerHTML = TABS.map((tab, idx) => {
      const isActive = idx === this.activeTabIndex;
      const count = tab.type === 'genre' ? countsByGenre[tab.genre] : state.logs.length;
      const unread = tab.type === 'genre' ? this._unreadByGenre.get(tab.genre) || 0 : 0;
      return `
        <button
          type="button"
          class="tab-btn ${isActive ? 'active' : ''} ${unread > 0 ? 'has-new' : ''}"
          role="tab"
          aria-selected="${isActive ? 'true' : 'false'}"
          data-tab-index="${idx}"
        >
          <span>${tab.emoji} ${escapeHtml(tab.label)}</span>
          <span class="tab-count">${count}</span>
          ${unread > 0 ? `<span class="tab-new-pill">+${unread}</span>` : ''}
        </button>
      `;
    }).join('');

    const activeBtn = this.el.tabBar.querySelector('.tab-btn.active');
    if (activeBtn) {
      activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  _renderActiveTabContent(state, direction) {
    const tab = TABS[this.activeTabIndex] || TABS[0];
    const container = this.el.tabContent;

    // ジャンル別タスク一覧ではギルド掲示板（木目）背景にして羊皮紙を際立たせる
    this.el.tabViewport.classList.toggle('is-guild-board', tab.type === 'genre');

    container.classList.remove('slide-left', 'slide-right');
    if (direction === 'left') {
      void container.offsetWidth;
      container.classList.add('slide-left');
    } else if (direction === 'right') {
      void container.offsetWidth;
      container.classList.add('slide-right');
    }

    if (tab.type === 'logs') {
      container.innerHTML = this._buildLogsTabHTML(state);
    } else {
      container.innerHTML = this._buildGenreTabHTML(state, tab.genre);
    }
  }

  _buildLogsTabHTML(state) {
    // 思考ログと完了タスクを時系列（新しい順）で統合表示
    const timeline = [];

    for (const log of state.logs) {
      timeline.push({
        kind: 'log',
        timestamp: log.timestamp,
        dateKey: getLocalDateKey(log.timestamp),
        data: log,
      });
    }

    for (const task of state.tasks) {
      if (task.status === 'done' && task.completedAt) {
        timeline.push({
          kind: 'done_task',
          timestamp: task.completedAt,
          dateKey: getLocalDateKey(task.completedAt),
          data: task,
        });
      }
    }

    if (timeline.length === 0) {
      return `
        <div class="empty-state">
          <div class="empty-emoji">📝</div>
          <p class="empty-title">まだ思考ログがありません</p>
          <p class="empty-desc">
            下の入力ボックスに思いついたことをそのまま投げると、すぐここに記録されます。<br />
            右のタブへフリックするとジャンル別のタスク一覧に切り替えられます。
          </p>
        </div>
      `;
    }

    timeline.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    const groups = new Map();
    for (const item of timeline) {
      const key = item.dateKey || 'unknown';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }

    let html = '';
    for (const [dateKey, items] of groups.entries()) {
      html += `<div class="date-group">`;
      html += `<div class="date-divider">${escapeHtml(formatDateHeading(dateKey))}</div>`;

      for (const item of items) {
        if (item.kind === 'done_task') {
          const t = item.data;
          html += `
            <article class="log-card log-done-event">
              <span>✅ <strong>${escapeHtml(t.title)}</strong> <small>(${escapeHtml(t.genre)})</small></span>
              <span class="log-meta">${escapeHtml(formatTimeHHMM(t.completedAt))}</span>
            </article>
          `;
        } else {
          const log = item.data;
          const isProcessing = this._processingLogIds.has(log.id);
          const badgeClass = isProcessing ? 'processing' : log.syncStatus;
          const statusLabel = isProcessing
            ? '⏳ AI整理中…'
            : log.syncStatus === 'synced'
            ? 'AI整理済'
            : log.syncStatus === 'failed'
            ? 'AI整理失敗'
            : '未整理（保存済）';

          html += `
            <article class="log-card">
              <div class="log-meta">
                <span>${escapeHtml(formatTimeHHMM(log.timestamp))}</span>
                <span class="sync-badge ${escapeHtml(badgeClass)}">${escapeHtml(statusLabel)}</span>
              </div>
              <p class="log-user-text">${escapeHtml(log.userInput)}</p>
              ${
                isProcessing
                  ? `
                    <div class="log-ai-pending" role="status">
                      <span class="ai-spinner ai-spinner-sm" aria-hidden="true"></span>
                      <span>相棒AIが考えています…</span>
                      <span class="ai-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                    </div>
                  `
                  : ''
              }
              ${
                log.aiReply
                  ? `<p class="log-ai-reply">🌱 ${escapeHtml(log.aiReply)}</p>`
                  : ''
              }
              ${
                log.diarySummary
                  ? `<p class="log-diary-summary">📌 要約: ${escapeHtml(log.diarySummary)}</p>`
                  : ''
              }
              ${this._buildExtractedTasksHTML(log, state)}
              ${
                !isProcessing && (log.syncStatus === 'failed' || log.syncStatus === 'pending')
                  ? `
                    <div class="log-retry-row">
                      <button
                        type="button"
                        class="btn btn-secondary btn-xs"
                        data-action="retry-log-sync"
                        data-log-id="${escapeHtml(log.id)}"
                      >
                        🔄 AI整理を再試行
                      </button>
                    </div>
                  `
                  : ''
              }
            </article>
          `;
        }
      }

      html += `</div>`;
    }

    return html;
  }

  _buildExtractedTasksHTML(log, state) {
    const items = Array.isArray(log.extractedTasks) ? log.extractedTasks : [];
    if (items.length === 0) return '';

    const chips = items
      .map((item) => {
        const live = state.tasks.find((t) => t.id === item.id);
        const genre = live?.genre || item.genre;
        const title = live?.title || item.title;
        const genreEmoji = GENRE_EMOJI[genre] || '📌';
        const statusMark =
          live?.status === 'done'
            ? '✅ '
            : live?.status === 'deleted'
            ? '🗑️ '
            : live?.status === 'frozen'
            ? '🧊 '
            : '';

        return `
          <button
            type="button"
            class="log-extracted-chip ${live?.status === 'done' ? 'is-done' : ''}"
            data-action="jump-to-task"
            data-task-id="${escapeHtml(item.id)}"
            data-genre="${escapeHtml(genre)}"
            title="タップして「${escapeHtml(genre)}」タブで確認"
          >
            <span class="log-extracted-genre">${genreEmoji} ${escapeHtml(genre)}</span>
            <span class="log-extracted-title">${statusMark}${escapeHtml(title)}</span>
            <span class="log-extracted-arrow" aria-hidden="true">→</span>
          </button>
        `;
      })
      .join('');

    return `
      <div class="log-extracted-box">
        <div class="log-extracted-label">✨ タスクに反映しました（タップで移動）</div>
        <div class="log-extracted-list">${chips}</div>
      </div>
    `;
  }

  /**
   * 新規追加タスクの羊皮紙ピン留め演出を開始（ノンブロッキング）
   */
  playTaskPinIn(taskId, { onPinLand = null } = {}) {
    if (!taskId) return;
    const existing = this._pinningTaskIds.get(taskId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this._pinningTaskIds.delete(taskId);
      const card = this.el.tabContent.querySelector(
        `.task-card[data-task-id="${CSS.escape(taskId)}"]`
      );
      card?.classList.remove('is-pinning-in');
    }, 520);

    this._pinningTaskIds.set(taskId, timer);

    requestAnimationFrame(() => {
      const card = this.el.tabContent.querySelector(
        `.task-card[data-task-id="${CSS.escape(taskId)}"]`
      );
      if (!card) return;
      card.classList.remove('is-pinning-in');
      void card.offsetWidth;
      card.classList.add('is-pinning-in');

      const pin = card.querySelector('.parchment-pin');
      const rect = (pin || card).getBoundingClientRect();
      onPinLand?.({
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      });
    });
  }

  playSubtaskAdded(subtaskId) {
    if (!subtaskId) return;
    const existing = this._enteringSubtaskIds.get(subtaskId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this._enteringSubtaskIds.delete(subtaskId);
    }, 380);
    this._enteringSubtaskIds.set(subtaskId, timer);

    requestAnimationFrame(() => {
      const row = this.el.tabContent.querySelector(
        `.subtask-row[data-subtask-id="${CSS.escape(subtaskId)}"]`
      );
      row?.classList.add('is-sub-entering');
    });
  }

  /**
   * 完了ハンコ＋発光崩落演出を開始：
   * 1) CLEAR!ハンコ押印（0〜480ms）
   * 2) カード全体の明度が最大化しながら白金に輝く（480〜880ms）
   * 3) 端部から内側へ光のかけらとなってじっくり崩れ落ち、完了済みへ収まる（880〜2680ms / 1.8秒）
   * （他タスク操作や連続タップを一切ブロックしないノンブロッキング設計）
   */
  playTaskStamp(taskId, { onCrumbleStart = null } = {}) {
    if (!taskId) return;
    this.clearTaskStamp(taskId, { rerender: false });

    const entry = {
      startedAt: Date.now(),
      glowStartedAt: null,
      crumbleStartedAt: null,
      phase: 'slam', // 'slam' | 'glow' | 'crumble'
      glowTimer: null,
      crumbleTimer: null,
      endTimer: null,
    };

    entry.glowTimer = setTimeout(() => {
      const cur = this._stampingTasks.get(taskId);
      if (!cur) return;
      cur.phase = 'glow';
      cur.glowStartedAt = Date.now();
      const card = this.el.tabContent.querySelector(
        `.task-card[data-task-id="${CSS.escape(taskId)}"]`
      );
      if (card) {
        card.style.animationDelay = '0ms';
        card.classList.add('is-radiant-glow');
      }
    }, 480);

    entry.crumbleTimer = setTimeout(() => {
      const cur = this._stampingTasks.get(taskId);
      if (!cur) return;
      cur.phase = 'crumble';
      cur.crumbleStartedAt = Date.now();
      const card = this.el.tabContent.querySelector(
        `.task-card[data-task-id="${CSS.escape(taskId)}"]`
      );
      if (card) {
        const rect = card.getBoundingClientRect();
        card.style.animationDelay = '0ms';
        card.classList.add('is-radiant-glow', 'is-radiant-crumble');
        onCrumbleStart?.(rect);
      }
    }, 880);

    entry.endTimer = setTimeout(() => {
      this._stampingTasks.delete(taskId);
      if (this._lastState) {
        this._renderActiveTabContent(this._lastState, null);
      }
    }, 2680);

    this._stampingTasks.set(taskId, entry);
    if (this._lastState) {
      this._renderActiveTabContent(this._lastState, null);
    }
  }

  clearTaskStamp(taskId, { rerender = true } = {}) {
    const entry = this._stampingTasks.get(taskId);
    if (entry) {
      clearTimeout(entry.glowTimer);
      clearTimeout(entry.crumbleTimer);
      clearTimeout(entry.endTimer);
      this._stampingTasks.delete(taskId);
      if (rerender && this._lastState) {
        this._renderActiveTabContent(this._lastState, null);
      }
    }
  }

  clearAllTaskStamps() {
    for (const entry of this._stampingTasks.values()) {
      clearTimeout(entry.glowTimer);
      clearTimeout(entry.crumbleTimer);
      clearTimeout(entry.endTimer);
    }
    this._stampingTasks.clear();
  }

  _buildGenreTabHTML(state, genre) {
    const todoTasks = state.tasks.filter((t) => t.status === 'todo' && t.genre === genre);
    // ハンコ演出中の完了タスクは一定時間だけ未完了リストのその場に残して見せる
    const activeDisplayTasks = state.tasks.filter(
      (t) =>
        t.genre === genre &&
        (t.status === 'todo' || (t.status === 'done' && this._stampingTasks.has(t.id)))
    );
    const doneTasks = state.tasks.filter(
      (t) => t.status === 'done' && t.genre === genre && !this._stampingTasks.has(t.id)
    );

    const headerHTML = `
      <div class="pane-header">
        <h2 class="pane-title">${escapeHtml(genre)}のタスク（未完了 ${todoTasks.length}件）</h2>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-action="open-add-task"
          data-genre="${escapeHtml(genre)}"
        >
          ＋ 詳細追加
        </button>
      </div>
    `;

    const todoHTML =
      activeDisplayTasks.length > 0
        ? `<div class="task-list">${activeDisplayTasks.map((t) => this._buildTaskCardHTML(t)).join('')}</div>`
        : `
          <div class="empty-state">
            <div class="empty-emoji">✨</div>
            <p class="empty-title">「${escapeHtml(genre)}」の未完了タスクはありません</p>
            <p class="empty-desc">小さなことでも「＋ 追加」からサクッと登録できます。</p>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-action="open-add-task"
              data-genre="${escapeHtml(genre)}"
            >
              ＋ 最初のタスクを追加
            </button>
          </div>
        `;

    const isCompletedOpen = this._openCompletedGenres.has(genre);
    const doneHTML =
      doneTasks.length > 0
        ? `
          <details
            class="completed-section"
            data-completed-genre="${escapeHtml(genre)}"
            ${isCompletedOpen ? 'open' : ''}
          >
            <summary>完了済み（${doneTasks.length}件）</summary>
            <div class="task-list">
              ${doneTasks.map((t) => this._buildTaskCardHTML(t)).join('')}
            </div>
          </details>
        `
        : '';

    return headerHTML + todoHTML + doneHTML;
  }

  _buildTaskCardHTML(task) {
    const isDone = task.status === 'done';
    const stampEntry = isDone ? this._stampingTasks.get(task.id) : null;
    const isFreshSlam = Boolean(stampEntry && stampEntry.phase === 'slam' && Date.now() - stampEntry.startedAt < 340);
    const isRadiantGlow = Boolean(stampEntry && (stampEntry.phase === 'glow' || stampEntry.phase === 'crumble'));
    const isRadiantCrumble = Boolean(stampEntry && stampEntry.phase === 'crumble');
    const isRecent = this._recentTaskIds.has(task.id) && !isDone;
    const isExpanded = this._expandedTaskIds.has(task.id);
    const parchmentVariant = getParchmentVariant(task.id);
    const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
    const subTotal = subtasks.length;
    const subDone = subtasks.filter((s) => s.done).length;
    const subAllDone = subTotal > 0 && subDone === subTotal;

    const isPinningIn = this._pinningTaskIds.has(task.id);
    const cardClasses = [
      'task-card',
      'parchment-card',
      `parchment-v${parchmentVariant}`,
      isDone ? 'is-done' : '',
      isRecent ? 'is-recent' : '',
      isExpanded ? 'is-expanded' : '',
      isPinningIn ? 'is-pinning-in' : '',
      stampEntry ? 'is-stamping' : '',
      isFreshSlam ? 'is-stamp-impact' : '',
      isRadiantGlow ? 'is-radiant-glow' : '',
      isRadiantCrumble ? 'is-radiant-crumble' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const stampHTML = isDone
      ? `<div class="task-clear-stamp ${isFreshSlam ? 'is-slamming' : 'is-settled'}" aria-hidden="true">${CLEAR_STAMP_SVG}</div>`
      : '';

    // 演出中に別タスク操作で再描画が走っても、進行途中のフレームから滑らかに継続する
    let cardAnimStyle = '';
    let veilAnimStyle = '';
    if (isRadiantCrumble && stampEntry?.crumbleStartedAt) {
      const elapsed = Math.max(0, Date.now() - stampEntry.crumbleStartedAt);
      cardAnimStyle = ` style="animation-delay: -${elapsed}ms"`;
    } else if (isRadiantGlow && stampEntry?.glowStartedAt) {
      const elapsed = Math.max(0, Date.now() - stampEntry.glowStartedAt);
      cardAnimStyle = ` style="animation-delay: -${elapsed}ms"`;
      veilAnimStyle = ` style="animation-delay: -${elapsed}ms"`;
    }

    const radianceVeilHTML = stampEntry
      ? `<div class="parchment-radiance-veil"${veilAnimStyle} aria-hidden="true"></div>`
      : '';

    const progressBadgeHTML =
      subTotal > 0
        ? ` <span class="parchment-sub-progress ${subAllDone ? 'is-complete' : ''}">[${subDone}/${subTotal}]</span>`
        : '';

    const subtasksListHTML = subtasks
      .map(
        (sub) => `
          <div class="subtask-row ${sub.done ? 'is-done' : ''} ${
          this._enteringSubtaskIds.has(sub.id) ? 'is-sub-entering' : ''
        }" data-subtask-id="${escapeHtml(sub.id)}">
            <button
              type="button"
              class="subtask-check-btn"
              data-action="toggle-subtask"
              data-task-id="${escapeHtml(task.id)}"
              data-subtask-id="${escapeHtml(sub.id)}"
              aria-label="${sub.done ? '子タスクを未完了に戻す' : '子タスクを完了にする'}"
            >
              <span class="subtask-check-box" aria-hidden="true">${sub.done ? '✓' : ''}</span>
            </button>
            <span class="subtask-title">${escapeHtml(sub.title)}</span>
            <button
              type="button"
              class="subtask-delete-btn"
              data-action="delete-subtask"
              data-task-id="${escapeHtml(task.id)}"
              data-subtask-id="${escapeHtml(sub.id)}"
              aria-label="子タスクを削除"
              title="削除"
            >
              ✕
            </button>
          </div>
        `
      )
      .join('');

    return `
      <article class="${cardClasses}" data-task-id="${escapeHtml(task.id)}"${cardAnimStyle}>
        <span class="parchment-pin" aria-hidden="true"></span>
        ${stampHTML}
        ${radianceVeilHTML}

        <div class="parchment-head">
          <button
            type="button"
            class="task-check-btn"
            data-action="toggle-complete"
            data-task-id="${escapeHtml(task.id)}"
            aria-label="${isDone ? '未完了に戻す' : '完了にする'}"
          >
            <span class="task-check-circle" aria-hidden="true">${isDone ? '✓' : ''}</span>
          </button>

          <div class="parchment-head-main">
            <div class="parchment-banner">
              <span class="parchment-flourish is-left" aria-hidden="true"></span>
              <p class="task-title">
                ${isRecent ? '<span class="new-badge">NEW</span> ' : ''}${escapeHtml(task.title)}${progressBadgeHTML}
              </p>
              <span class="parchment-flourish is-right" aria-hidden="true"></span>
            </div>
          </div>

          <button
            type="button"
            class="parchment-toggle-btn"
            data-action="toggle-parchment"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
            aria-label="${isExpanded ? '羊皮紙をたたむ' : '羊皮紙を広げる'}"
            title="詳細・子タスクを開閉"
          >
            <span class="parchment-chevron" aria-hidden="true">▾</span>
          </button>
        </div>

        <div class="parchment-collapse">
          <div class="parchment-collapse-inner">
            <div class="parchment-detail-body">
              <div class="parchment-subtasks-box">
                <div class="parchment-note-label">
                  ✦ 子タスク${subTotal > 0 ? `（${subDone} / ${subTotal}）` : ''}
                </div>
                ${
                  subTotal > 0
                    ? `<div class="subtask-list">${subtasksListHTML}</div>`
                    : ''
                }
                <div class="subtask-add-row">
                  <input
                    type="text"
                    class="subtask-add-input"
                    data-task-id="${escapeHtml(task.id)}"
                    placeholder="子タスクを追加…"
                    maxlength="120"
                    aria-label="子タスクを追加"
                  />
                  <button
                    type="button"
                    class="subtask-add-btn"
                    data-action="add-subtask"
                    data-task-id="${escapeHtml(task.id)}"
                    aria-label="子タスクを追加"
                  >
                    ＋
                  </button>
                </div>
              </div>

              ${
                task.microStep
                  ? `
                    <div class="parchment-note-box">
                      <div class="parchment-note-label">✦ 5分でできる最初の1歩</div>
                      <p class="parchment-note-text">${escapeHtml(task.microStep)}</p>
                    </div>
                  `
                  : ''
              }

              ${
                task.locationHint
                  ? `
                    <div class="parchment-frame">
                      <div class="parchment-row">
                        <span class="parchment-key">場所ヒント：</span>
                        <span class="parchment-val">${escapeHtml(task.locationHint)}</span>
                      </div>
                    </div>
                  `
                  : ''
              }

              <div class="parchment-actions">
                <button
                  type="button"
                  class="parchment-action-btn"
                  data-action="edit-task"
                  data-task-id="${escapeHtml(task.id)}"
                >
                  編集
                </button>
                ${
                  !isDone
                    ? `
                      <button
                        type="button"
                        class="parchment-action-btn"
                        data-action="freeze-task"
                        data-task-id="${escapeHtml(task.id)}"
                      >
                        冷凍庫へ
                      </button>
                    `
                    : ''
                }
                <button
                  type="button"
                  class="parchment-action-btn is-danger"
                  data-action="delete-task"
                  data-task-id="${escapeHtml(task.id)}"
                >
                  ゴミ箱へ
                </button>
              </div>
            </div>
          </div>
        </div>
      </article>
    `;
  }

  // =========================================================
  // 状況提案カード
  // =========================================================

  showSuggestionCard({
    situationKey,
    badgeText = 'いまの一手',
    message = '',
    taskId = null,
    taskTitle = null,
    microStep = '',
    hasNext = true,
    isLoading = false,
  }) {
    this._activeSituationKey = situationKey;
    this._currentSuggestion = { taskId, taskTitle, microStep };

    this.el.situationBtns.forEach((btn) => {
      btn.classList.toggle('active', Boolean(situationKey) && btn.dataset.situation === situationKey);
    });

    this.el.suggestionBadge.textContent = badgeText;
    this.el.suggestionMessage.textContent = message;
    this.el.suggestionCard.classList.toggle('is-loading', isLoading);

    const showBox = !isLoading && Boolean(taskTitle || microStep);
    if (showBox) {
      this.el.suggestionTaskBox.classList.remove('hidden');
      this.el.suggestionTaskTitle.textContent = taskTitle || '';
      this.el.suggestionTaskTitle.classList.toggle('hidden', !taskTitle);
      this.el.suggestionMicroStep.textContent = microStep ? `👣 ${microStep}` : '';
      this.el.suggestionMicroStep.classList.toggle('hidden', !microStep);
    } else {
      this.el.suggestionTaskBox.classList.add('hidden');
    }

    this.el.suggestionDoneBtn.classList.toggle('hidden', isLoading || !taskId);
    this.el.suggestionNextBtn.classList.toggle('hidden', isLoading || !hasNext);
    this.el.suggestionCard.classList.remove('hidden');
  }

  clearSuggestionCard() {
    this._activeSituationKey = null;
    this._currentSuggestion = null;
    this.el.suggestionCard.classList.add('hidden');
    this.el.situationBtns.forEach((btn) => btn.classList.remove('active'));
  }

  // =========================================================
  // モーダル（タスク追加/編集・サブビュー・設定）
  // =========================================================

  openTaskModal({ task = null, defaultGenre = GENRES[0] } = {}) {
    if (task) {
      this.el.taskModalTitle.textContent = 'タスクを編集';
      this.el.taskEditId.value = task.id;
      this.el.taskTitleInput.value = task.title;
      this._selectedGenre = task.genre;
      this.el.taskMicrostepInput.value = task.microStep || '';
      this.el.taskLocationHintInput.value = task.locationHint || '';
      this.el.taskDeleteInModalBtn.classList.remove('hidden');
      this.el.taskSubmitBtn.textContent = '更新';
    } else {
      this.el.taskModalTitle.textContent = 'タスクを追加';
      this.el.taskEditId.value = '';
      this.el.taskTitleInput.value = '';
      this._selectedGenre = GENRES.includes(defaultGenre) ? defaultGenre : GENRES[0];
      this.el.taskMicrostepInput.value = '';
      this.el.taskLocationHintInput.value = '';
      this.el.taskDeleteInModalBtn.classList.add('hidden');
      this.el.taskSubmitBtn.textContent = '追加';
    }

    this._initTaskFormPills();
    this.el.taskModal.classList.remove('hidden');
    requestAnimationFrame(() => this.el.taskTitleInput.focus());
  }

  openSubviewModal(type) {
    this.openSubview = type;
    const titles = {
      trash: '🗑️ ゴミ箱（復元用）',
      frozen: '🧊 冷凍庫（一時保留）',
      history: '🕒 変更履歴ログ',
    };
    this.el.subviewModalTitle.textContent = titles[type] || 'サブビュー';
    if (this._lastState) {
      this._renderSubviewContent(this._lastState, type);
    }
    this.el.subviewModal.classList.remove('hidden');
  }

  _renderSubviewContent(state, type) {
    if (type === 'trash') {
      const deleted = state.tasks.filter((t) => t.status === 'deleted');
      if (deleted.length === 0) {
        this.el.subviewBody.innerHTML = `
          <div class="empty-state">
            <div class="empty-emoji">🗑️</div>
            <p class="empty-title">ゴミ箱は空です</p>
            <p class="empty-desc">削除したタスクは物理削除されず、ここに保管されます。</p>
          </div>
        `;
        return;
      }

      this.el.subviewBody.innerHTML = `
        <div class="subview-list">
          ${deleted
            .map(
              (t) => `
              <div class="subview-item">
                <div class="subview-item-info">
                  <div class="subview-item-title">${escapeHtml(t.title)}</div>
                  <div class="subview-item-meta">
                    ${escapeHtml(t.genre)} ・ 更新: ${escapeHtml(formatDateTimeShort(t.lastTouchedAt))}
                  </div>
                </div>
                <div class="subview-item-actions">
                  <button
                    type="button"
                    class="btn btn-primary btn-xs"
                    data-action="restore-task"
                    data-task-id="${escapeHtml(t.id)}"
                  >
                    ↩️ 復元
                  </button>
                </div>
              </div>
            `
            )
            .join('')}
        </div>
      `;
      return;
    }

    if (type === 'frozen') {
      const frozen = state.tasks.filter((t) => t.status === 'frozen');
      if (frozen.length === 0) {
        this.el.subviewBody.innerHTML = `
          <div class="empty-state">
            <div class="empty-emoji">🧊</div>
            <p class="empty-title">冷凍庫は空です</p>
            <p class="empty-desc">今は考えたくないタスクを一時的に置いておけます。</p>
          </div>
        `;
        return;
      }

      this.el.subviewBody.innerHTML = `
        <div class="subview-list">
          ${frozen
            .map(
              (t) => `
              <div class="subview-item">
                <div class="subview-item-info">
                  <div class="subview-item-title">${escapeHtml(t.title)}</div>
                  <div class="subview-item-meta">${escapeHtml(t.genre)}</div>
                </div>
                <div class="subview-item-actions">
                  <button
                    type="button"
                    class="btn btn-primary btn-xs"
                    data-action="restore-task"
                    data-task-id="${escapeHtml(t.id)}"
                  >
                    ↩️ 戻す
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger-ghost btn-xs"
                    data-action="delete-task"
                    data-task-id="${escapeHtml(t.id)}"
                  >
                    🗑️
                  </button>
                </div>
              </div>
            `
            )
            .join('')}
        </div>
      `;
      return;
    }

    if (type === 'history') {
      if (state.history.length === 0) {
        this.el.subviewBody.innerHTML = `
          <div class="empty-state">
            <div class="empty-emoji">🕒</div>
            <p class="empty-title">まだ変更履歴はありません</p>
            <p class="empty-desc">タスクの追加・完了・編集・削除などが自動で記録されます。</p>
          </div>
        `;
        return;
      }

      this.el.subviewBody.innerHTML = `
        <div class="subview-list">
          ${state.history
            .map(
              (h) => `
              <div class="history-item">
                <div class="history-top">
                  <span class="history-actor">
                    ${h.actor === 'ai' ? '🤖 AI' : '👤 自分'} ・ ${escapeHtml(ACTION_LABELS[h.action] || h.action)}
                  </span>
                  <span>${escapeHtml(formatDateTimeShort(h.timestamp))}</span>
                </div>
                <div class="history-detail">${escapeHtml(h.detail)}</div>
              </div>
            `
            )
            .join('')}
        </div>
      `;
    }
  }

  openSettingsModal({ scrollToBackup = false } = {}) {
    if (this._lastState) {
      const s = this._lastState.settings;
      this.el.settingsApiKeyInput.type = 'password';
      this.el.toggleApiKeyBtn.textContent = '表示';
      this.el.settingsApiKeyInput.value = s.apiKey || '';

      this._ensureModelOption(s.model);
      this.el.settingsModelSelect.value = s.model;
      this.el.settingsThinkingLevelSelect.value = s.thinkingLevel || '';
      this.el.settingsCustomModelInput.value = s.model || '';
      this.el.settingsSoundToggle.checked = Boolean(s.soundEnabled);
      this.el.settingsVibrationToggle.checked = Boolean(s.vibrationEnabled);
      this.el.settingsPromptDump.value = s.systemPromptDump || '';
      this.el.settingsPromptSuggest.value = s.systemPromptSuggest || '';
      this._syncSettingsStatus(this._lastState);
    }

    this.el.settingsModal.classList.remove('hidden');

    if (scrollToBackup) {
      requestAnimationFrame(() => {
        document.getElementById('settings-backup-section')?.scrollIntoView({ behavior: 'smooth' });
      });
    }
  }

  _syncSettingsStatus(state) {
    const hasKey = Boolean(state.settings.apiKey);
    this.el.apiKeyStatusBadge.textContent = hasKey ? '設定済み' : '未設定';
    this.el.apiKeyStatusBadge.classList.toggle('is-set', hasKey);
    this.el.backupStatusText.textContent = `最終バックアップ：${formatDateTimeShort(
      state.settings.lastBackupAt
    )}`;
    this.el.settingsSchemaVersion.textContent = `v${state.schemaVersion}`;
  }

  closeModal(modalId) {
    const el = document.getElementById(modalId);
    if (!el) return;
    el.classList.add('hidden');
    if (modalId === 'subview-modal') {
      this.openSubview = null;
    }
  }

  // =========================================================
  // ノンブロッキング Undo トースト通知
  // =========================================================

  showToast(
    message,
    { undoable = false, isError = false, duration = 4200, actionLabel = null, onAction = null } = {}
  ) {
    clearTimeout(this._toastTimer);
    this.el.toastRegion.innerHTML = '';

    const toast = document.createElement('div');
    toast.className = `toast ${isError ? 'toast-error' : ''}`;

    const textSpan = document.createElement('span');
    textSpan.className = 'toast-text';
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    if ((actionLabel && typeof onAction === 'function') || undoable) {
      const actions = document.createElement('div');
      actions.className = 'toast-actions';

      if (actionLabel && typeof onAction === 'function') {
        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = 'toast-action-btn';
        actBtn.textContent = actionLabel;
        actBtn.addEventListener('click', () => {
          clearTimeout(this._toastTimer);
          this.el.toastRegion.innerHTML = '';
          onAction();
        });
        actions.appendChild(actBtn);
      }

      if (undoable) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toast-undo-btn';
        btn.textContent = '↩️ 元に戻す';
        btn.addEventListener('click', () => {
          clearTimeout(this._toastTimer);
          this.el.toastRegion.innerHTML = '';
          this.handlers.onUndo?.();
        });
        actions.appendChild(btn);
      }

      toast.appendChild(actions);
    }

    this.el.toastRegion.appendChild(toast);

    this._toastTimer = setTimeout(() => {
      this.el.toastRegion.innerHTML = '';
    }, duration);
  }
}

export const ui = new UIManager();
