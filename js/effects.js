/**
 * effects.js
 * ノンブロッキングなゲーム演出（パーティクル・コンボポップアップ・Web Audio効果音・Vibration API・XP/レベル計算）
 * 最優先ルール：「連続タップの操作テンポを絶対に邪魔しない」
 */

import { getLocalDateKey } from './storage.js';

export const COMBO_WINDOW_MS = 30 * 60 * 1000; // 30分以内の連続完了でコンボ継続
export const XP_PER_LEVEL = 100;
export const BASE_XP = 20;
export const MAX_COMBO_BONUS_XP = 30;

// コンボ数に応じた上昇音階（C5:ド → D5:レ → E5:ミ → F5:ファ → G5:ソ → A5:ラ → B5:シ → C6:高ド…）
const COMBO_SCALE_HZ = [
  523.25, // 1: C5 (ド)
  587.33, // 2: D5 (レ)
  659.25, // 3: E5 (ミ)
  698.46, // 4: F5 (ファ)
  783.99, // 5: G5 (ソ)
  880.0, // 6: A5 (ラ)
  987.77, // 7: B5 (シ)
  1046.5, // 8: C6 (高ド)
  1174.66, // 9: D6 (高レ)
  1318.51, // 10: E6 (高ミ)
  1567.98, // 11: G6 (高ソ)
  2093.0, // 12+: C7
];

const PARTICLE_COLORS = [
  '#d49a2a',
  '#c42026',
  '#2f7d4a',
  '#e8b84b',
  '#962939',
  '#d97706',
  '#f3cf68',
];

/**
 * 完了ハンコ（CLEAR! 楕円ラバースタンプ）SVG（ID重複なし・複数カード同時表示対応）
 */
export const CLEAR_STAMP_SVG = `
  <svg class="clear-stamp-svg" viewBox="0 0 240 88" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <g fill="none" stroke="currentColor" stroke-linecap="round">
      <path d="M 38 18 C 78 6, 166 5, 204 19" stroke-width="5.2" opacity="0.92"/>
      <path d="M 213 24 C 232 34, 232 54, 212 65" stroke-width="4.8" opacity="0.86"/>
      <path d="M 201 71 C 160 83, 76 83, 35 69" stroke-width="5.2" opacity="0.9"/>
      <path d="M 25 63 C 8 53, 8 34, 29 22" stroke-width="4.6" opacity="0.82"/>
      <path d="M 60 12 C 110 7, 150 8, 186 14" stroke-width="1.8" stroke-dasharray="14 9 6 12" opacity="0.5"/>
      <path d="M 52 75 C 102 80, 148 79, 190 73" stroke-width="1.8" stroke-dasharray="10 11 16 8" opacity="0.5"/>
    </g>
    <text
      x="121"
      y="58"
      text-anchor="middle"
      fill="currentColor"
      font-family="'Arial Black', 'Hiragino Kaku Gothic Std', 'Yu Gothic', sans-serif"
      font-size="40"
      font-weight="900"
      letter-spacing="4"
    >CLEAR!</text>
  </svg>
`;

/**
 * 現在のコンボが有効ウィンドウ（30分以内）にあるか判定
 */
export function isComboActive(gameStats, nowMs = Date.now()) {
  if (!gameStats || !gameStats.lastCompletedAt) return false;
  const combo = Number(gameStats.comboCount) || 0;
  if (combo < 2) return false;
  const lastMs = Date.parse(gameStats.lastCompletedAt);
  if (Number.isNaN(lastMs)) return false;
  const elapsed = nowMs - lastMs;
  return elapsed >= 0 && elapsed <= COMBO_WINDOW_MS;
}

/**
 * タスク完了時のコンボ・XP・レベル報酬を計算する（純粋関数）
 */
export function calculateCompletionReward(prevStats = {}, nowIso = new Date().toISOString()) {
  const nowMs = Date.parse(nowIso);
  const lastMs = prevStats.lastCompletedAt ? Date.parse(prevStats.lastCompletedAt) : NaN;
  const withinComboWindow =
    !Number.isNaN(nowMs) &&
    !Number.isNaN(lastMs) &&
    nowMs - lastMs >= 0 &&
    nowMs - lastMs <= COMBO_WINDOW_MS;

  const prevCombo = Number.isFinite(Number(prevStats.comboCount)) ? Number(prevStats.comboCount) : 0;
  const comboCount = withinComboWindow ? prevCombo + 1 : 1;

  const comboBonusXp = Math.min((comboCount - 1) * 5, MAX_COMBO_BONUS_XP);
  const xpGained = BASE_XP + comboBonusXp;

  const prevXp = Number.isFinite(Number(prevStats.xp)) ? Math.max(0, Math.floor(Number(prevStats.xp))) : 0;
  const prevLevel = Number.isFinite(Number(prevStats.level))
    ? Math.max(1, Math.floor(Number(prevStats.level)))
    : Math.floor(prevXp / XP_PER_LEVEL) + 1;

  const nextXp = prevXp + xpGained;
  const computedLevel = Math.floor(nextXp / XP_PER_LEVEL) + 1;
  const nextLevel = Math.max(prevLevel, computedLevel);
  const leveledUp = nextLevel > prevLevel;

  const todayKey = getLocalDateKey(nowIso);
  const lastDateKey = prevStats.lastCompletedAt ? getLocalDateKey(prevStats.lastCompletedAt) : '';
  const baseTodayDone =
    lastDateKey === todayKey && Number.isFinite(Number(prevStats.todayDoneCount))
      ? Math.max(0, Math.floor(Number(prevStats.todayDoneCount)))
      : 0;

  const nextStats = {
    xp: nextXp,
    level: nextLevel,
    comboCount,
    lastCompletedAt: nowIso,
    todayDoneCount: baseTodayDone + 1,
  };

  return {
    nextStats,
    reward: {
      xpGained,
      comboBonusXp,
      comboCount,
      prevLevel,
      nextLevel,
      leveledUp,
      xpProgressPercent: nextXp % XP_PER_LEVEL,
    },
  };
}

class EffectsManager {
  constructor() {
    this._audioCtx = null;
    this._layer = null;
    this._levelBannerTimer = null;
  }

  _getLayer() {
    if (this._layer && document.body.contains(this._layer)) {
      return this._layer;
    }
    let layer = document.getElementById('effects-layer');
    if (!layer && typeof document !== 'undefined') {
      layer = document.createElement('div');
      layer.id = 'effects-layer';
      layer.className = 'effects-layer';
      layer.setAttribute('aria-hidden', 'true');
      document.body.appendChild(layer);
    }
    this._layer = layer;
    return layer;
  }

  _prefersReducedMotion() {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  _getAudioContext() {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;

    if (!this._audioCtx) {
      this._audioCtx = new AudioCtx();
    }
    if (this._audioCtx.state === 'suspended') {
      this._audioCtx.resume().catch(() => {});
    }
    return this._audioCtx;
  }

  /**
   * 聴覚演出：完了音＆コンボ上昇音（Web Audio API・外部ファイル不要）
   */
  playCompleteSound(comboCount = 1, { soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime;
      const idx = Math.min(Math.max(1, comboCount) - 1, COMBO_SCALE_HZ.length - 1);
      const baseFreq = COMBO_SCALE_HZ[idx];

      // ハンコを押した「ポンッ」という軽い着地音（低めの短いピッチドロップ）
      this._playTone(ctx, {
        freq: 155,
        endFreq: 68,
        type: 'sine',
        startTime: now + 0.16,
        duration: 0.085,
        peakGain: 0.14,
      });

      // 主音（柔らかいトライアングル波）
      this._playTone(ctx, {
        freq: baseFreq,
        type: 'triangle',
        startTime: now + 0.02,
        duration: 0.22,
        peakGain: 0.15,
      });

      // 倍音（少し上のサイン波で軽やかな達成感）
      this._playTone(ctx, {
        freq: baseFreq * 1.5,
        type: 'sine',
        startTime: now + 0.035,
        duration: 0.18,
        peakGain: 0.09,
      });

      // 2コンボ以上はキラキラした高音ハーモニーを軽く追加
      if (comboCount >= 2) {
        this._playTone(ctx, {
          freq: baseFreq * 2,
          type: 'sine',
          startTime: now + 0.065,
          duration: 0.16,
          peakGain: 0.06,
        });
      }
    } catch (_) {
      // Audio playback errors must never interrupt UI responsiveness
    }
  }

  /**
   * 聴覚演出：レベルアップ音（短い上昇アルペジオ）
   */
  playLevelUpSound({ soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime + 0.09;
      const notes = [523.25, 659.25, 783.99, 1046.5]; // ド・ミ・ソ・高ド
      notes.forEach((freq, i) => {
        this._playTone(ctx, {
          freq,
          type: i === notes.length - 1 ? 'triangle' : 'sine',
          startTime: now + i * 0.065,
          duration: i === notes.length - 1 ? 0.34 : 0.16,
          peakGain: i === notes.length - 1 ? 0.15 : 0.11,
        });
      });
    } catch (_) {
      // ignore
    }
  }

  /**
   * 聴覚演出：光り輝いて崩れるときの繊細なクリスタル・シマー音（約1.8秒の崩落に寄り添う余韻）
   */
  playDissolveShimmer({ soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime;
      const notes = [1046.5, 1318.51, 1567.98, 1760.0, 2093.0, 2349.32, 2637.02];
      notes.forEach((freq, i) => {
        this._playTone(ctx, {
          freq,
          type: 'sine',
          startTime: now + i * 0.14,
          duration: 0.45,
          peakGain: 0.038,
        });
      });
    } catch (_) {
      // ignore
    }
  }

  /**
   * 聴覚演出：新しい羊皮紙タスクを掲示板にピン留めするときの音
   * （紙がパサッと乗る短いノイズ＋真鍮ピンの軽い「トンッ」＋温かな上昇5度チャイム）
   */
  playTaskAddSound({ soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime;

      // 1. 紙が掲示板にパサッと触れる繊細なノイズ（バンドパスフィルタ）
      const sampleRate = ctx.sampleRate;
      const noiseLen = Math.floor(sampleRate * 0.075);
      const buffer = ctx.createBuffer(1, noiseLen, sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < noiseLen; i++) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / noiseLen);
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(2100, now);
      filter.Q.setValueAtTime(1.4, now);

      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.0001, now);
      noiseGain.gain.linearRampToValueAtTime(0.055, now + 0.015);
      noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);

      noise.connect(filter);
      filter.connect(noiseGain);
      noiseGain.connect(ctx.destination);
      noise.start(now);

      // 2. 真鍮ピンが木板に「トンッ」と刺さる軽い木質タップ
      this._playTone(ctx, {
        freq: 230,
        endFreq: 105,
        type: 'sine',
        startTime: now + 0.085,
        duration: 0.055,
        peakGain: 0.1,
      });

      // 3. 依頼書を貼った軽やかな上昇5度プラック（ソ4 → レ5）
      this._playTone(ctx, {
        freq: 392.0,
        type: 'triangle',
        startTime: now + 0.085,
        duration: 0.14,
        peakGain: 0.095,
      });
      this._playTone(ctx, {
        freq: 587.33,
        type: 'sine',
        startTime: now + 0.14,
        duration: 0.19,
        peakGain: 0.09,
      });
    } catch (_) {
      // ignore
    }
  }

  /**
   * 聴覚演出：子タスク追加時の軽快な羽ペン書き込み音
   */
  playSubtaskAddSound({ soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;

      const now = ctx.currentTime;
      this._playTone(ctx, {
        freq: 587.33,
        endFreq: 783.99,
        type: 'sine',
        startTime: now,
        duration: 0.095,
        peakGain: 0.065,
      });
    } catch (_) {
      // ignore
    }
  }

  /**
   * 思考メモ保存時の控えめなフィードバック音
   */
  playSoftPop({ soundEnabled = true } = {}) {
    if (!soundEnabled) return;
    try {
      const ctx = this._getAudioContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      this._playTone(ctx, {
        freq: 440,
        endFreq: 554.37,
        type: 'sine',
        startTime: now,
        duration: 0.09,
        peakGain: 0.07,
      });
    } catch (_) {
      // ignore
    }
  }

  _playTone(ctx, { freq, endFreq = null, type = 'sine', startTime, duration, peakGain }) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    if (endFreq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, startTime + duration);
    }

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  /**
   * 触覚演出：Vibration API（対応端末で短い振動 20ms）
   */
  vibrate(pattern = 20, { vibrationEnabled = true } = {}) {
    if (!vibrationEnabled) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch (_) {
      // ignore
    }
  }

  /**
   * 視覚演出：最大明度になったタスクカードの端部から内側へ光のかけらが崩れ散る（3波）
   */
  spawnLuminousCrumble(rect, { soundEnabled = true } = {}) {
    if (typeof document === 'undefined' || !rect || rect.width <= 0 || rect.height <= 0) return;

    this.playDissolveShimmer({ soundEnabled });
    if (this._prefersReducedMotion()) return;

    const layer = this._getLayer();
    if (!layer) return;

    // タスク本体と同じ最大明度（純白コア）に統一し、暗い粒が白発光の上に浮く違和感を防ぐ
    const shardColors = ['#ffffff', '#ffffff', '#fffef7', '#fffdf0'];
    const shardPolygons = [
      'polygon(12% 0%, 100% 18%, 78% 100%, 0% 80%)',
      'polygon(50% 0%, 100% 68%, 18% 100%, 0% 35%)',
      'polygon(0% 20%, 84% 0%, 100% 85%, 24% 100%)',
      'polygon(50% 0%, 96% 50%, 50% 100%, 4% 50%)',
    ];

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const emitShard = (x, y, { isSpark = false, delay = 0 } = {}) => {
      const el = document.createElement('span');
      el.className = isSpark ? 'fx-crumble-spark' : 'fx-crumble-shard';

      const w = isSpark ? 3 + Math.random() * 4 : 5 + Math.random() * 8;
      const h = isSpark ? w : 4 + Math.random() * 7;
      const color = shardColors[Math.floor(Math.random() * shardColors.length)];

      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.background = color;
      if (!isSpark) {
        el.style.clipPath = shardPolygons[Math.floor(Math.random() * shardPolygons.length)];
      }

      layer.appendChild(el);

      // 中心から外方向へゆっくり弾けつつ、光の塵のようにふわっと上昇して消える
      const dirX = x - cx;
      const dirY = y - cy;
      const norm = Math.hypot(dirX, dirY) || 1;
      const driftX = (dirX / norm) * (18 + Math.random() * 38) + (Math.random() - 0.5) * 28;
      const driftY = -28 - Math.random() * 62 + (dirY / norm) * 12;
      const rot = (Math.random() - 0.5) * 340;
      const duration = (isSpark ? 1050 : 920) + Math.random() * 480;

      if (typeof el.animate === 'function') {
        const anim = el.animate(
          [
            {
              transform: 'translate3d(-50%, -50%, 0) scale(0.55) rotate(0deg)',
              opacity: 0.95,
            },
            {
              transform: `translate3d(calc(-50% + ${driftX * 0.32}px), calc(-50% + ${driftY * 0.28}px), 0) scale(1.12) rotate(${rot * 0.32}deg)`,
              opacity: 1,
              offset: 0.24,
            },
            {
              transform: `translate3d(calc(-50% + ${driftX}px), calc(-50% + ${driftY}px), 0) scale(0.08) rotate(${rot}deg)`,
              opacity: 0,
            },
          ],
          {
            delay,
            duration,
            easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
            fill: 'forwards',
          }
        );
        anim.onfinish = () => el.remove();
      } else {
        setTimeout(() => el.remove(), delay + duration);
      }
    };

    // 約1.8秒かけて「外周エッジ → 外中間 → 中間 → 内中間 → 中心コア」の5波で徐々に崩れ散る
    // 第1波（0〜320ms）：カードの外周エッジ（左右端・上下端）から崩れ始める
    const edgeCount = 34;
    for (let i = 0; i < edgeCount; i++) {
      const side = i % 4;
      let x;
      let y;
      if (side === 0) {
        x = rect.left + Math.random() * Math.min(26, rect.width * 0.14);
        y = rect.top + Math.random() * rect.height;
      } else if (side === 1) {
        x = rect.right - Math.random() * Math.min(26, rect.width * 0.14);
        y = rect.top + Math.random() * rect.height;
      } else if (side === 2) {
        x = rect.left + Math.random() * rect.width;
        y = rect.top + Math.random() * Math.min(18, rect.height * 0.22);
      } else {
        x = rect.left + Math.random() * rect.width;
        y = rect.bottom - Math.random() * Math.min(18, rect.height * 0.22);
      }
      emitShard(x, y, { isSpark: i % 3 === 0, delay: Math.random() * 320 });
    }

    // 第2〜4波（340〜1260ms）：外側から内側へ向かって段階的に崩落
    const rings = [
      { count: 24, rxMin: 0.34, rxSpan: 0.14, ryMin: 0.32, rySpan: 0.14, delayBase: 340, delaySpan: 280 },
      { count: 22, rxMin: 0.22, rxSpan: 0.14, ryMin: 0.2, rySpan: 0.14, delayBase: 680, delaySpan: 280 },
      { count: 18, rxMin: 0.11, rxSpan: 0.13, ryMin: 0.1, rySpan: 0.13, delayBase: 1020, delaySpan: 260 },
    ];
    for (const ring of rings) {
      for (let i = 0; i < ring.count; i++) {
        const angle = (Math.PI * 2 * i) / ring.count + (Math.random() - 0.5) * 0.3;
        const rx = rect.width * (ring.rxMin + Math.random() * ring.rxSpan);
        const ry = rect.height * (ring.ryMin + Math.random() * ring.rySpan);
        const x = cx + Math.cos(angle) * rx;
        const y = cy + Math.sin(angle) * ry;
        emitShard(x, y, {
          isSpark: i % 2 === 0,
          delay: ring.delayBase + Math.random() * ring.delaySpan,
        });
      }
    }

    // 第5波（1320〜1620ms）：中心のコアが細かい光の粒子になって昇華する
    const coreCount = 18;
    for (let i = 0; i < coreCount; i++) {
      const x = cx + (Math.random() - 0.5) * rect.width * 0.32;
      const y = cy + (Math.random() - 0.5) * rect.height * 0.32;
      emitShard(x, y, { isSpark: true, delay: 1320 + Math.random() * 300 });
    }
  }

  /**
   * 視覚演出：指定座標に「CLEAR!」ハンコ演出をオーバーレイ表示（提案カード完了やテスト再生用）
   */
  spawnStampOverlay({ x, y }) {
    if (typeof document === 'undefined') return;
    const layer = this._getLayer();
    if (!layer) return;

    const rawX = Number.isFinite(x) && x > 0 ? x : window.innerWidth * 0.5;
    const rawY = Number.isFinite(y) && y > 0 ? y : window.innerHeight * 0.3;
    const clampedX = Math.min(Math.max(rawX, 110), window.innerWidth - 110);
    const clampedY = Math.min(Math.max(rawY, 80), window.innerHeight - 90);

    const stamp = document.createElement('div');
    stamp.className = 'fx-stamp-overlay';
    stamp.style.left = `${clampedX}px`;
    stamp.style.top = `${clampedY}px`;
    stamp.innerHTML = CLEAR_STAMP_SVG;
    layer.appendChild(stamp);

    setTimeout(() => stamp.remove(), 960);
  }

  /**
   * 視覚演出：タップ座標からの軽量パーティクル飛散
   */
  spawnParticles({ x, y, comboCount = 1 }) {
    if (typeof document === 'undefined' || this._prefersReducedMotion()) return;
    const layer = this._getLayer();
    if (!layer) return;

    const originX = Number.isFinite(x) && x > 0 ? x : window.innerWidth * 0.5;
    const originY = Number.isFinite(y) && y > 0 ? y : window.innerHeight * 0.35;
    const count = Math.min(10 + comboCount * 2, 20);

    for (let i = 0; i < count; i++) {
      const dot = document.createElement('span');
      dot.className = 'fx-particle';
      const size = 5 + Math.random() * 5;
      const color = PARTICLE_COLORS[Math.floor(Math.random() * PARTICLE_COLORS.length)];
      dot.style.width = `${size}px`;
      dot.style.height = `${size}px`;
      dot.style.background = color;
      dot.style.left = `${originX}px`;
      dot.style.top = `${originY}px`;
      if (i % 3 === 0) {
        dot.style.borderRadius = '2px';
      }

      layer.appendChild(dot);

      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
      const dist = 34 + Math.random() * (44 + Math.min(comboCount * 6, 30));
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist - 14;
      const rot = (Math.random() - 0.5) * 260;
      const duration = 420 + Math.random() * 200;

      if (typeof dot.animate === 'function') {
        const anim = dot.animate(
          [
            { transform: 'translate3d(-50%, -50%, 0) scale(1) rotate(0deg)', opacity: 1 },
            {
              transform: `translate3d(calc(-50% + ${tx}px), calc(-50% + ${ty}px), 0) scale(0.2) rotate(${rot}deg)`,
              opacity: 0,
            },
          ],
          {
            duration,
            easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
            fill: 'forwards',
          }
        );
        anim.onfinish = () => dot.remove();
      } else {
        setTimeout(() => dot.remove(), duration);
      }
    }
  }

  /**
   * 視覚演出：+XP＆コンボポップアップ（2 COMBO!, 3 COMBO!）
   */
  spawnFloatingReward({ x, y, xpGained = BASE_XP, comboCount = 1 }) {
    if (typeof document === 'undefined') return;
    const layer = this._getLayer();
    if (!layer) return;

    const rawX = Number.isFinite(x) && x > 0 ? x : window.innerWidth * 0.5;
    const rawY = Number.isFinite(y) && y > 0 ? y : window.innerHeight * 0.35;
    // モバイル画面端で切れないようにクランプ
    const clampedX = Math.min(Math.max(rawX, 76), window.innerWidth - 76);
    const clampedY = Math.min(Math.max(rawY - 12, 72), window.innerHeight - 100);

    // +XP フロート
    const xpEl = document.createElement('div');
    xpEl.className = 'fx-float-xp';
    xpEl.textContent = `+${xpGained} XP`;
    xpEl.style.left = `${clampedX}px`;
    xpEl.style.top = `${clampedY}px`;
    layer.appendChild(xpEl);
    setTimeout(() => xpEl.remove(), 860);

    // 2コンボ以上のポップアップ
    if (comboCount >= 2) {
      const comboEl = document.createElement('div');
      comboEl.className = `fx-combo-popup ${comboCount >= 5 ? 'is-hot' : ''}`;
      comboEl.textContent = comboCount >= 3 ? `${comboCount} COMBO! 🔥` : `${comboCount} COMBO!`;
      comboEl.style.left = `${clampedX}px`;
      comboEl.style.top = `${Math.max(clampedY - 28, 56)}px`;
      layer.appendChild(comboEl);
      setTimeout(() => comboEl.remove(), 1020);
    }
  }

  /**
   * 視覚演出：ノンブロッキングなレベルアップバナー＆XPバー強調
   */
  showLevelUpBanner(nextLevel) {
    if (typeof document === 'undefined') return;
    const layer = this._getLayer();
    if (!layer) return;

    const existing = layer.querySelector('.fx-levelup-banner');
    if (existing) existing.remove();
    clearTimeout(this._levelBannerTimer);

    const banner = document.createElement('div');
    banner.className = 'fx-levelup-banner';
    banner.innerHTML = `<span class="fx-levelup-star">✨</span> <strong>LEVEL UP!</strong> <span>Lv.${Number(
      nextLevel
    )} になったよ</span>`;
    layer.appendChild(banner);

    this._levelBannerTimer = setTimeout(() => {
      banner.classList.add('is-leaving');
      setTimeout(() => banner.remove(), 260);
    }, 1800);
  }

  /**
   * XPバーとレベルバッジに軽い発光パルスを付与
   */
  pulseXpBar({ leveledUp = false } = {}) {
    if (typeof document === 'undefined') return;
    const fill = document.getElementById('xp-bar-fill');
    const levelBadge = document.getElementById('level-badge');

    if (fill) {
      fill.classList.remove('fx-xp-pulse');
      void fill.offsetWidth;
      fill.classList.add('fx-xp-pulse');
    }

    if (leveledUp && levelBadge) {
      levelBadge.classList.remove('fx-level-pop');
      void levelBadge.offsetWidth;
      levelBadge.classList.add('fx-level-pop');
    }
  }

  /**
   * 視覚演出：新しいタスクの真鍮ピンが刺さる瞬間の金色キラキラ＋波紋リング
   */
  spawnPinSparkle({ x, y }) {
    if (typeof document === 'undefined' || this._prefersReducedMotion()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return;

    const layer = this._getLayer();
    if (!layer) return;

    const ring = document.createElement('span');
    ring.className = 'fx-pin-ring';
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    layer.appendChild(ring);
    setTimeout(() => ring.remove(), 460);

    const colors = ['#fff9db', '#f5d061', '#e8b84b', '#ffffff'];
    const count = 8;
    for (let i = 0; i < count; i++) {
      const dot = document.createElement('span');
      dot.className = 'fx-particle';
      const size = 3.5 + Math.random() * 3.5;
      dot.style.width = `${size}px`;
      dot.style.height = `${size}px`;
      dot.style.background = colors[i % colors.length];
      dot.style.boxShadow = '0 0 6px rgba(248, 212, 102, 0.9)';
      dot.style.left = `${x}px`;
      dot.style.top = `${y}px`;
      dot.style.opacity = '0';
      layer.appendChild(dot);

      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.35;
      const dist = 16 + Math.random() * 20;
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist - 4;
      const duration = 340 + Math.random() * 140;

      if (typeof dot.animate === 'function') {
        const anim = dot.animate(
          [
            { transform: 'translate3d(-50%, -50%, 0) scale(0.8)', opacity: 1 },
            {
              transform: `translate3d(calc(-50% + ${tx}px), calc(-50% + ${ty}px), 0) scale(0.15)`,
              opacity: 0,
            },
          ],
          {
            delay: 110,
            duration,
            easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
            fill: 'forwards',
          }
        );
        anim.onfinish = () => dot.remove();
      } else {
        setTimeout(() => dot.remove(), 110 + duration);
      }
    }
  }

  /**
   * タスク追加時の演出（音＋真鍮ピンのキラキラ＋軽い触覚フィードバック）を一括発火
   */
  triggerTaskAdd({ x = null, y = null, settings = {} } = {}) {
    const soundEnabled = settings.soundEnabled !== false;
    const vibrationEnabled = settings.vibrationEnabled !== false;

    this.playTaskAddSound({ soundEnabled });
    this.vibrate(12, { vibrationEnabled });
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this.spawnPinSparkle({ x, y });
    }
  }

  /**
   * タスク完了時の全演出をノンブロッキングで一括発火
   */
  triggerTaskComplete({ x, y, reward, settings = {} }) {
    const soundEnabled = settings.soundEnabled !== false;
    const vibrationEnabled = settings.vibrationEnabled !== false;
    const comboCount = reward?.comboCount ?? 1;
    const xpGained = reward?.xpGained ?? BASE_XP;
    const leveledUp = Boolean(reward?.leveledUp);

    // 1. 視覚演出
    this.spawnParticles({ x, y, comboCount });
    this.spawnFloatingReward({ x, y, xpGained, comboCount });
    this.pulseXpBar({ leveledUp });

    if (leveledUp) {
      this.showLevelUpBanner(reward.nextLevel);
    }

    // 2. 聴覚演出（Web Audio API）
    this.playCompleteSound(comboCount, { soundEnabled });
    if (leveledUp) {
      this.playLevelUpSound({ soundEnabled });
    }

    // 3. 触覚演出（Vibration API）
    this.vibrate(leveledUp ? [20, 40, 35] : 20, { vibrationEnabled });
  }
}

export const effects = new EffectsManager();
