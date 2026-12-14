/**
 * aiService.js
 * Gemini REST API直接通信（JSONモード必須）・T1連番変換・JSONパース・ID参照ミス救済
 *
 * 設計の鉄則：
 * - BYOK方式：APIキーは引数（LocalStorage由来）からのみ受け取り、コードに一切記載しない。
 * - AIには正式IDではなく短い連番エイリアス（T1, T2, ...）を渡す。
 * - 返答の参照番号が不一致ならタイトル一致で救済し、それでも見つからなければエラーにせず単発提案として扱う。
 */

import {
  DEFAULT_SYSTEM_PROMPT_DUMP,
  DEFAULT_SYSTEM_PROMPT_SUGGEST,
  ENERGIES,
  GENRES,
  PLACES,
} from './storage.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 25000;

export class AIServiceError extends Error {
  constructor(message, { code = 'AI_ERROR', status = null, retryable = true } = {}) {
    super(message);
    this.name = 'AIServiceError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * 現在時刻を設計書セクション5-3形式（YYYY-MM-DD HH:mm）でフォーマットする
 */
export function formatContextTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

/**
 * 未完了タスク一覧を短い連番エイリアス（T1, T2, ...）へ変換する
 */
export function buildTaskAliasContext(activeTasks = []) {
  const aliasToTask = new Map();
  const taskIdToAlias = new Map();
  const lines = [];

  activeTasks.forEach((task, index) => {
    const alias = `T${index + 1}`;
    aliasToTask.set(alias, task);
    taskIdToAlias.set(task.id, alias);
    const hint = task.locationHint ? ` / 場所ヒント:${task.locationHint}` : '';
    lines.push(`- ${alias}: ${task.title} (${task.genre} / ${task.place} / エネルギー:${task.energy}${hint})`);
  });

  const taskListText = lines.length > 0 ? lines.join('\n') : '（未完了タスクはありません）';
  return { aliasToTask, taskIdToAlias, taskListText };
}

/**
 * 設計書セクション5-3形式のContext文字列を組み立てる
 */
export function buildPromptContext({
  activeTasks = [],
  excludedTaskIds = [],
  userInputOrSituation = '',
  now = new Date(),
}) {
  const { aliasToTask, taskIdToAlias, taskListText } = buildTaskAliasContext(activeTasks);

  const excludedAliases = [];
  for (const id of excludedTaskIds) {
    const alias = taskIdToAlias.get(id);
    if (alias) excludedAliases.push(alias);
  }

  const excludedText = excludedAliases.length > 0 ? excludedAliases.join(', ') : 'なし';

  const contextText = [
    `【現在時刻】${formatContextTimestamp(now)}`,
    `【現在の未完了タスク一覧】`,
    taskListText,
    '',
    `【除外リスト】${excludedText}`,
    `【今回の入力 / 状況】${String(userInputOrSituation).trim()}`,
  ].join('\n');

  return { contextText, aliasToTask, taskIdToAlias };
}

/**
 * AIのレスポンス文字列から安全にJSONオブジェクトをパースする
 */
export function parseAIJsonResponse(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new AIServiceError('AIからの返答が空でした', { code: 'EMPTY_RESPONSE', retryable: true });
  }

  let cleaned = rawText.trim();
  // Markdownコードブロック（```json ... ```）が付いていた場合も安全に除去
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON root is not an object');
    }
    return parsed;
  } catch (err) {
    // JSON前後に余計なテキストが混入していた場合の救済（最初の{〜最後の}を抽出）
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced;
        }
      } catch (_) {
        // fall through
      }
    }
    throw new AIServiceError('AIの返答形式（JSON）を解釈できませんでした', {
      code: 'PARSE_ERROR',
      retryable: true,
    });
  }
}

function normalizeNullableString(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'none') return null;
  return s;
}

function normalizeTitleForMatch(str) {
  return String(str ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/**
 * 実装の鉄則3：AIのID参照ミス防御
 * 1) T1形式の連番エイリアス一致
 * 2) 不一致時はタイトル完全一致（空白・大小正規化）で救済
 * 3) それでも見つからない場合はエラーにせず matchedTask: null（単発提案）を返す
 */
export function resolveRecommendedTask({
  ref,
  title,
  aliasToTask,
  activeTasks = [],
  excludedTaskIds = [],
}) {
  const excludedSet = new Set(excludedTaskIds);
  const cleanRef = normalizeNullableString(ref);
  const cleanTitle = normalizeNullableString(title);

  // 1. 連番エイリアス（T1, T2...）での解決
  if (cleanRef) {
    const match = cleanRef.toUpperCase().match(/T\d+/);
    const key = match ? match[0] : cleanRef.toUpperCase();
    const byAlias = aliasToTask?.get(key) || null;
    if (byAlias && !excludedSet.has(byAlias.id)) {
      return {
        matchedTask: byAlias,
        matchedBy: 'alias',
        fallbackTitle: byAlias.title,
      };
    }
  }

  // 2. タイトル一致での救済
  if (cleanTitle) {
    const targetNorm = normalizeTitleForMatch(cleanTitle);
    const exactMatch = activeTasks.find(
      (t) => !excludedSet.has(t.id) && normalizeTitleForMatch(t.title) === targetNorm
    );
    if (exactMatch) {
      return {
        matchedTask: exactMatch,
        matchedBy: 'title',
        fallbackTitle: exactMatch.title,
      };
    }

    // 部分一致が一意に定まる場合のみ救済
    const partialMatches = activeTasks.filter(
      (t) =>
        !excludedSet.has(t.id) &&
        targetNorm.length >= 2 &&
        (normalizeTitleForMatch(t.title).includes(targetNorm) ||
          targetNorm.includes(normalizeTitleForMatch(t.title)))
    );
    if (partialMatches.length === 1) {
      return {
        matchedTask: partialMatches[0],
        matchedBy: 'title_partial',
        fallbackTitle: partialMatches[0].title,
      };
    }
  }

  // 3. 見つからなくてもエラーにせず、タスク未紐づけの単発提案として返す
  return {
    matchedTask: null,
    matchedBy: null,
    fallbackTitle: cleanTitle,
  };
}

/**
 * AIが抽出した new_tasks をアプリのスキーマ・選択肢に厳密正規化し、既存タスクとの重複を防ぐ
 */
export function sanitizeExtractedTasks(rawNewTasks, existingActiveTasks = []) {
  if (!Array.isArray(rawNewTasks)) return [];

  const existingNormSet = new Set(existingActiveTasks.map((t) => normalizeTitleForMatch(t.title)));
  const seenInBatch = new Set();
  const sanitized = [];

  for (const item of rawNewTasks) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? '').trim();
    if (!title) continue;

    const norm = normalizeTitleForMatch(title);
    if (existingNormSet.has(norm) || seenInBatch.has(norm)) continue;
    seenInBatch.add(norm);

    const genre = GENRES.includes(item.genre) ? item.genre : GENRES[0];
    const place = PLACES.includes(item.place) ? item.place : 'どこでも';
    const energy = ENERGIES.includes(item.energy) ? item.energy : '中';
    const microStep = String(item.microStep ?? item.micro_step ?? '').trim();
    const locationHint = String(item.locationHint ?? item.location_hint ?? '').trim();

    sanitized.push({
      title,
      genre,
      place,
      energy,
      microStep,
      locationHint,
    });
  }

  return sanitized;
}

/**
 * Gemini REST API へ直接リクエストを送る（JSONモード必須）
 */
async function callGeminiJSON({
  apiKey,
  model = 'gemini-4-neon',
  thinkingLevel = '',
  systemInstruction,
  userContent,
  fetchImpl = globalThis.fetch,
}) {
  const cleanKey = String(apiKey ?? '').trim();
  if (!cleanKey) {
    throw new AIServiceError('Gemini APIキーが未設定です（右上の⚙️設定から入力できます）', {
      code: 'NO_API_KEY',
      retryable: false,
    });
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AIServiceError('オフラインのためAIに接続できませんでした', {
      code: 'OFFLINE',
      retryable: true,
    });
  }

  if (typeof fetchImpl !== 'function') {
    throw new AIServiceError('この環境では通信機能が利用できません', {
      code: 'NO_FETCH',
      retryable: false,
    });
  }

  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

  const generationConfig = {
    responseMimeType: 'application/json',
    temperature: 0.4,
  };

  const cleanThinkingLevel = String(thinkingLevel ?? '').trim().toUpperCase();
  if (cleanThinkingLevel) {
    generationConfig.thinkingConfig = {
      thinkingLevel: cleanThinkingLevel,
    };
  }

  const body = {
    systemInstruction: {
      parts: [{ text: systemInstruction }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userContent }],
      },
    ],
    generationConfig,
  };

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey,
      },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new AIServiceError('AIの応答がタイムアウトしました。時間をおいて再試行してください', {
        code: 'TIMEOUT',
        retryable: true,
      });
    }
    throw new AIServiceError('ネットワークエラーでAIに接続できませんでした', {
      code: 'NETWORK_ERROR',
      retryable: true,
    });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  if (!response.ok) {
    let apiErrorMsg = '';
    try {
      const errJson = await response.json();
      apiErrorMsg = errJson?.error?.message || '';
    } catch (_) {
      // ignore
    }

    if (response.status === 429) {
      throw new AIServiceError('AIの利用上限（429）に達しました。少し待ってから再試行してください', {
        code: 'RATE_LIMIT',
        status: 429,
        retryable: true,
      });
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new AIServiceError(
        `APIキーまたはモデル設定を確認してください (${response.status})${
          apiErrorMsg ? `: ${apiErrorMsg}` : ''
        }`,
        {
          code: 'AUTH_OR_BAD_REQUEST',
          status: response.status,
          retryable: false,
        }
      );
    }
    throw new AIServiceError(`AI通信エラー (${response.status})が発生しました`, {
      code: 'HTTP_ERROR',
      status: response.status,
      retryable: true,
    });
  }

  let data;
  try {
    data = await response.json();
  } catch (_) {
    throw new AIServiceError('AIレスポンスの読み込みに失敗しました', {
      code: 'BAD_JSON',
      retryable: true,
    });
  }

  // 思考モデル（Gemini 3/4等）が thought: true パートを返す場合は除外して本文JSONのみ取得
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const answerParts = parts.filter((p) => !p?.thought);
  const text = (answerParts.length > 0 ? answerParts : parts)
    .map((p) => p?.text ?? '')
    .join('')
    .trim();

  if (!text) {
    const finishReason = data?.candidates?.[0]?.finishReason || 'UNKNOWN';
    throw new AIServiceError(`AIから有効な返答が得られませんでした (${finishReason})`, {
      code: 'EMPTY_CANDIDATE',
      retryable: true,
    });
  }

  return parseAIJsonResponse(text);
}

/**
 * モードA：思考ダンプ解析
 * 生メモから共感返答・日記要約・新規タスク抽出・おすすめ既存タスクを返す
 */
export async function analyzeThoughtDump({
  userInput,
  activeTasks = [],
  settings = {},
  now = new Date(),
  fetchImpl = globalThis.fetch,
}) {
  const { contextText, aliasToTask } = buildPromptContext({
    activeTasks,
    excludedTaskIds: [],
    userInputOrSituation: userInput,
    now,
  });

  const systemInstruction =
    (settings.systemPromptDump && settings.systemPromptDump.trim()) || DEFAULT_SYSTEM_PROMPT_DUMP;

  const raw = await callGeminiJSON({
    apiKey: settings.apiKey,
    model: settings.model || 'gemini-4-neon',
    thinkingLevel: settings.thinkingLevel || '',
    systemInstruction,
    userContent: contextText,
    fetchImpl,
  });

  const reply = normalizeNullableString(raw.reply) || 'メモを受け取ったよ。いつでも吐き出してね。';
  const diaryEntry = normalizeNullableString(raw.diary_entry ?? raw.diaryEntry);
  const newTasks = sanitizeExtractedTasks(raw.new_tasks ?? raw.newTasks, activeTasks);

  const resolvedRec = resolveRecommendedTask({
    ref: raw.recommended_task_ref ?? raw.recommendedTaskRef,
    title: raw.recommended_task_title ?? raw.recommendedTaskTitle,
    aliasToTask,
    activeTasks,
  });

  return {
    reply,
    diaryEntry,
    newTasks,
    recommendedTask: resolvedRec.matchedTask,
    recommendedFallbackTitle: resolvedRec.fallbackTitle,
    recommendedMatchedBy: resolvedRec.matchedBy,
  };
}

/**
 * モードB：状況別1点提案
 * 状況ボタンと除外リストから今すぐ取り組むべき1手（または労い）を返す
 */
export async function suggestTaskForSituation({
  situationLabel,
  activeTasks = [],
  excludedTaskIds = [],
  settings = {},
  now = new Date(),
  fetchImpl = globalThis.fetch,
}) {
  const { contextText, aliasToTask } = buildPromptContext({
    activeTasks,
    excludedTaskIds,
    userInputOrSituation: situationLabel,
    now,
  });

  const systemInstruction =
    (settings.systemPromptSuggest && settings.systemPromptSuggest.trim()) ||
    DEFAULT_SYSTEM_PROMPT_SUGGEST;

  const raw = await callGeminiJSON({
    apiKey: settings.apiKey,
    model: settings.model || 'gemini-4-neon',
    thinkingLevel: settings.thinkingLevel || '',
    systemInstruction,
    userContent: contextText,
    fetchImpl,
  });

  const resolvedRec = resolveRecommendedTask({
    ref: raw.recommended_task_ref ?? raw.recommendedTaskRef,
    title: raw.recommended_task_title ?? raw.recommendedTaskTitle,
    aliasToTask,
    activeTasks,
    excludedTaskIds,
  });

  const microStep =
    normalizeNullableString(raw.micro_step ?? raw.microStep) ||
    resolvedRec.matchedTask?.microStep ||
    'まずは30秒だけ深呼吸して準備してみよう';
  const message =
    normalizeNullableString(raw.message) ||
    (resolvedRec.matchedTask
      ? 'まずはこれの最初の一歩だけ、5分やってみる？'
      : '無理しなくて大丈夫。まずは水を1杯飲んでひと休みしよう。');

  return {
    matchedTask: resolvedRec.matchedTask,
    matchedBy: resolvedRec.matchedBy,
    fallbackTitle: resolvedRec.fallbackTitle,
    microStep,
    message,
  };
}

/**
 * Gemini API から現在利用可能なテキスト生成モデル一覧を動的に取得する
 */
export async function fetchAvailableModels({ apiKey, fetchImpl = globalThis.fetch }) {
  const cleanKey = String(apiKey ?? '').trim();
  if (!cleanKey) {
    throw new AIServiceError('先に Gemini APIキーを入力・保存してください', {
      code: 'NO_API_KEY',
      retryable: false,
    });
  }

  if (typeof fetchImpl !== 'function') {
    throw new AIServiceError('この環境では通信機能が利用できません', {
      code: 'NO_FETCH',
      retryable: false,
    });
  }

  const endpoint = `${GEMINI_API_BASE}?pageSize=100`;
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        'x-goog-api-key': cleanKey,
      },
    });
  } catch (_) {
    throw new AIServiceError('モデル一覧の取得に失敗しました（ネットワークエラー）', {
      code: 'NETWORK_ERROR',
      retryable: true,
    });
  }

  if (!response.ok) {
    throw new AIServiceError(`モデル一覧の取得に失敗しました (${response.status})`, {
      code: 'HTTP_ERROR',
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  const data = await response.json();
  const rawModels = Array.isArray(data?.models) ? data.models : [];

  // generateContent対応の gemini-* モデルを抽出（画像専用・音声合成専用などは除外）
  const excludedPattern = /(embedding|aqa|imagen|veo|tts|image-generation|-image$|robotics)/i;

  const filtered = rawModels
    .filter((m) => {
      const methods = Array.isArray(m?.supportedGenerationMethods)
        ? m.supportedGenerationMethods
        : [];
      if (!methods.includes('generateContent')) return false;
      const id = String(m?.name || '').replace(/^models\//, '');
      if (!id.startsWith('gemini-')) return false;
      if (excludedPattern.test(id)) return false;
      return true;
    })
    .map((m) => {
      const id = String(m.name).replace(/^models\//, '');
      const displayName = String(m.displayName || id).trim();
      return { id, displayName };
    });

  // バージョン番号が大きいモデルを上に並べる
  const versionScore = (id) => {
    const match = id.match(/^gemini-(\d+(?:\.\d+)?)/);
    if (match) return parseFloat(match[1]) * 100;
    if (id.includes('latest')) return 50;
    return 0;
  };

  filtered.sort((a, b) => {
    const diff = versionScore(b.id) - versionScore(a.id);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  return filtered;
}
