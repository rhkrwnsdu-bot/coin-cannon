'use strict';
/*
 * coin-cannon — WebAudio 효과음 (audio.js)
 * 외부 음원 파일 없이 오실레이터로 짧은 토이 효과음을 합성한다.
 * AudioContext는 사용자 제스처(첫 터치/클릭) 이후에만 생성·재개한다.
 */
(function (global) {
  var ctx = null;
  var masterGain = null;
  var muted = false;
  var lastPlayedAt = {};

  function ensureContext() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    }
    var AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    masterGain = ctx.createGain();
    masterGain.gain.value = muted ? 0 : 0.5;
    masterGain.connect(ctx.destination);
    return ctx;
  }

  function tone(freq, durationSec, type, volume, delaySec, slideToFreq) {
    if (muted) return;
    var ac = ensureContext();
    if (!ac || !masterGain) return;
    var start = ac.currentTime + (delaySec || 0);
    var osc = ac.createOscillator();
    var gain = ac.createGain();
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, start);
    if (slideToFreq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, slideToFreq), start + durationSec);
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume || 0.2, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec);
    osc.connect(gain);
    gain.connect(masterGain);
    osc.start(start);
    osc.stop(start + durationSec + 0.05);
  }

  /* 같은 소리가 프레임마다 겹쳐 시끄러워지지 않게 최소 간격을 둔다. */
  function throttled(name, minGapMs) {
    var now = Date.now();
    if (lastPlayedAt[name] && now - lastPlayedAt[name] < minGapMs) return true;
    lastPlayedAt[name] = now;
    return false;
  }

  var api = {
    /* 첫 사용자 제스처에서 호출한다. */
    unlock: function () { ensureContext(); },
    setMuted: function (value) {
      muted = !!value;
      if (masterGain && ctx) {
        masterGain.gain.setValueAtTime(muted ? 0 : 0.5, ctx.currentTime);
      }
    },
    isMuted: function () { return muted; },
    /* 햅틱: 지원 기기에서만, 실패해도 게임은 계속된다 */
    vibrate: function (pattern) {
      if (muted) return;
      try {
        if (global.navigator && typeof global.navigator.vibrate === 'function') {
          global.navigator.vibrate(pattern);
        }
      } catch (e) { /* 햅틱 미지원 환경 무시 */ }
    },
    click: function () { tone(660, 0.07, 'triangle', 0.18); },
    shoot: function () {
      if (throttled('shoot', 90)) return;
      tone(320, 0.1, 'square', 0.05, 0, 620);
    },
    /* 좋은 게이트: 배율이 클수록 길게 올라가는 아르페지오 */
    gateGood: function (level) {
      if (throttled('gateGood', 80)) return;
      var notes = [659, 784, 988, 1175, 1319, 1568, 1760];
      var count = Math.max(2, Math.min(notes.length, 1 + (level || 1)));
      for (var i = 0; i < count; i++) {
        tone(notes[i], 0.13, 'triangle', 0.17, i * 0.055);
      }
    },
    pop: function () {
      if (throttled('pop', 70)) return;
      tone(520, 0.08, 'sine', 0.16, 0, 1040);
    },
    boom: function () {
      tone(140, 0.4, 'sawtooth', 0.2, 0, 45);
      tone(70, 0.5, 'sine', 0.24, 0, 34);
    },
    gateBad: function () {
      if (throttled('gateBad', 80)) return;
      tone(220, 0.18, 'sawtooth', 0.1, 0, 140);
    },
    hit: function () {
      if (throttled('hit', 70)) return;
      tone(180, 0.05, 'square', 0.045, 0, 120);
    },
    coin: function () {
      tone(1319, 0.08, 'sine', 0.16);
      tone(1760, 0.16, 'sine', 0.16, 0.07);
    },
    buy: function () {
      tone(880, 0.08, 'triangle', 0.16);
      tone(1109, 0.08, 'triangle', 0.16, 0.07);
      tone(1479, 0.14, 'triangle', 0.16, 0.14);
    },
    denied: function () { tone(196, 0.16, 'square', 0.08); },
    /* 합체: 짧은 상승 블립. 연속 합체 시 겹치지 않게 스로틀링한다. */
    merge: function () {
      if (throttled('merge', 110)) return;
      tone(988, 0.09, 'triangle', 0.14, 0, 1568);
    },
    /* 챔피언 등장 팡파레 */
    champion: function () {
      [659, 784, 988, 1319].forEach(function (freq, i) {
        tone(freq, 0.24, 'triangle', 0.2, i * 0.1);
      });
      tone(1568, 0.34, 'sine', 0.18, 0.42);
    },
    win: function () {
      [523, 659, 784, 1047, 1319, 1568].forEach(function (freq, i) {
        tone(freq, 0.26, 'triangle', 0.2, i * 0.11);
      });
      tone(2093, 0.4, 'sine', 0.16, 0.7);
    },
    lose: function () {
      [392, 330, 262].forEach(function (freq, i) {
        tone(freq, 0.26, 'triangle', 0.18, i * 0.16);
      });
    }
  };

  global.CoinCannonAudio = api;
})(typeof window !== 'undefined' ? window : globalThis);
