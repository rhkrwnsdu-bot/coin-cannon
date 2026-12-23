'use strict';
/*
 * coin-cannon — 메뉴 / 업그레이드 / 보상형 광고 모의 (ui.js)
 *
 * 광고 원칙:
 * - 승리 직후 "보상 2배", 패배 직후 "이어하기 1회" 두 경우에만 선택형으로 제안한다.
 * - 강제 광고 없음. 안 봐도 보상·진행에 불이익이 없다.
 * - 실제 광고 SDK가 아닌 1.5초 가짜 오버레이이며, 취소하면 보상은 지급되지 않는다.
 * - config.js의 AdMob test/live 스위치와 버전을 표시하되, SDK가 붙기 전에는
 *   live 모드여도 모의로 동작함을 화면에 명시한다.
 * - analytics.js가 없어도 깨지지 않도록 폴백 no-op을 쓴다. 보상형 광고
 *   클릭률은 세션 로컬 집계의 "(모의) 참고치"로만 표시한다(실제 CTR 아님).
 */
(function (global) {
  var S = global.CoinCannonStage;
  var audio = global.CoinCannonAudio;
  var game = global.CoinCannonGame;
  /* config.js/analytics.js가 없어도 기본값으로 동작한다(폴백). */
  var cfg = global.CoinCannonConfig || {};
  var analytics = global.CoinCannonAnalytics || {
    init: function () {}, track: function () {},
    stageStart: function () {}, stageWin: function () {}, stageLose: function () {},
    rewardedAdOffered: function () {}, rewardedAdClick: function () {},
    rewardedAdComplete: function () {}, rewardedAdCancel: function () {},
    upgradeBuy: function () {},
    getRewardedAdStats: function () {
      return { offered: 0, clicked: 0, clickRate: null, isMock: true };
    }
  };
  var SAVE_KEY = 'coin-cannon-save-v1';
  var AD_DURATION_MS = typeof cfg.mockAdDurationMs === 'number' && cfg.mockAdDurationMs > 0
    ? cfg.mockAdDurationMs : 1500;
  var CONTINUE_EXTRA_SEC = 10;

  var save = loadSave();
  var selectedStageId = Math.min(save.unlockedStage, S.STAGES.length);
  var lastResult = null; /* { stageId, reward, doubled, continuedOffered } */
  var adTimer = null;
  var adOnComplete = null;
  var adKind = null; /* 'double' | 'continue' — 분석 이벤트 구분용 */

  function $(id) { return document.getElementById(id); }

  function loadSave() {
    try {
      var raw = global.localStorage.getItem(SAVE_KEY);
      return S.sanitizeSave(raw ? JSON.parse(raw) : null);
    } catch (e) {
      return S.defaultSave();
    }
  }

  function persist() {
    try {
      global.localStorage.setItem(SAVE_KEY, JSON.stringify(save));
    } catch (e) {
      /* 저장 실패(사생활 모드 등)여도 게임은 계속된다 */
    }
  }

  function toast(message) {
    var el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    global.clearTimeout(toast._timer);
    toast._timer = global.setTimeout(function () {
      el.classList.remove('show');
    }, 2200);
  }

  /* ---------------- HUD ---------------- */
  function renderHud(hud) {
    $('hudStage').textContent = '스테이지 ' + hud.stageId;
    var sec = Math.ceil(hud.timeLeft);
    var timerEl = $('hudTimer');
    timerEl.textContent = '⏱ ' + sec + '초';
    timerEl.classList.toggle('urgent', hud.state === 'playing' && hud.timeLeft <= 10);
    $('hudCoins').textContent = '🪙 ' + save.coins;
    var pauseBtn = $('pauseBtn');
    pauseBtn.textContent = hud.state === 'paused' ? '▶' : '⏸';
    pauseBtn.disabled = !(hud.state === 'playing' || hud.state === 'paused');
    $('pausedBanner').classList.toggle('hidden', hud.state !== 'paused');
  }

  function renderMute() {
    $('muteBtn').textContent = save.muted ? '🔇' : '🔊';
    $('muteBtn').setAttribute('aria-label', save.muted ? '소리 켜기' : '소리 끄기');
  }

  /*
   * 보상형 광고 클릭률 (모의) 참고치 표시.
   * 세션 내 로컬 집계일 뿐 실제 광고 성과(CTR)가 아니며 외부로 전송되지 않는다.
   */
  function renderAdNote() {
    var el = $('adNote');
    if (!el) return;
    var stats = analytics.getRewardedAdStats();
    var rateText = stats.clickRate === null
      ? '아직 제안 없음'
      : '클릭 ' + stats.clicked + ' / 제안 ' + stats.offered +
        ' (' + Math.round(stats.clickRate * 100) + '%)';
    el.textContent =
      '광고는 선택 사항입니다. 안 봐도 불이익이 없습니다. ' +
      '보상형 광고 클릭률 (모의) 참고치: ' + rateText +
      ' — 세션 내 로컬 집계이며 실제 광고 성과가 아닙니다.';
  }

  /* 메뉴 하단: 버전, AdMob 모드, 개인정보처리방침 링크 자리 */
  function renderConfigFooter() {
    var el = $('configFooter');
    if (!el) return;
    var version = typeof cfg.version === 'string' ? cfg.version : '개발 버전';
    var live = typeof cfg.isLiveMode === 'function' && cfg.isLiveMode();
    var modeText = live
      ? (typeof cfg.liveConfigReady === 'function' && cfg.liveConfigReady()
          ? 'AdMob live (SDK 연결 전이라 모의 재생)'
          : 'AdMob live 설정 미완성 — 모의 재생 중')
      : 'AdMob test 모드 (광고 모의)';
    el.innerHTML = '';
    var info = document.createElement('span');
    info.textContent = 'v' + version + ' · ' + modeText + ' · ';
    el.appendChild(info);
    if (typeof cfg.privacyPolicyUrl === 'string' && cfg.privacyPolicyUrl) {
      var link = document.createElement('a');
      link.href = cfg.privacyPolicyUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '개인정보처리방침';
      el.appendChild(link);
    } else {
      var pending = document.createElement('span');
      pending.textContent = '개인정보처리방침 (준비 중)';
      el.appendChild(pending);
    }
  }

  /* ---------------- 메뉴 ---------------- */
  function renderStageButtons() {
    var wrap = $('stageButtons');
    wrap.innerHTML = '';
    S.STAGES.forEach(function (stage) {
      var locked = stage.id > save.unlockedStage;
      var cleared = save.clearedStages.indexOf(stage.id) !== -1;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stage-btn' + (stage.id === selectedStageId ? ' selected' : '');
      btn.disabled = locked;
      btn.innerHTML =
        '<span class="stage-num">' + (locked ? '🔒' : stage.id) + '</span>' +
        '<span class="stage-name">' + stage.name + (cleared ? ' ✓' : '') + '</span>' +
        '<span class="stage-meta">기지 HP ' + stage.baseHp + ' · ' + stage.timeLimitSec + '초 · 보상 ' + stage.rewardCoins + '🪙</span>';
      btn.addEventListener('click', function () {
        audio.unlock();
        audio.click();
        selectedStageId = stage.id;
        renderStageButtons();
        renderSelectedStageInfo();
        game.preview(stage.id);
      });
      wrap.appendChild(btn);
    });
  }

  function renderSelectedStageInfo() {
    var stage = S.getStage(selectedStageId);
    $('stageSubtitle').textContent = stage.subtitle;
    $('startBtn').textContent = '▶ 스테이지 ' + stage.id + ' 시작';
  }

  function renderUpgrades() {
    var wrap = $('upgradeList');
    wrap.innerHTML = '';
    S.UPGRADE_IDS.forEach(function (id) {
      var def = S.UPGRADES[id];
      var level = save.levels[id];
      var cost = S.upgradeCost(id, level);
      var row = document.createElement('div');
      row.className = 'upgrade-row';

      var pips = '';
      for (var i = 0; i < def.maxLevel; i++) {
        pips += '<span class="pip' + (i < level ? ' on' : '') + '"></span>';
      }
      var currentText = def.format(def.values[level]);
      var nextText = cost === null ? '최대 레벨' : '다음: ' + def.format(def.values[level + 1]);

      row.innerHTML =
        '<div class="upgrade-icon">' + def.icon + '</div>' +
        '<div class="upgrade-main">' +
          '<div class="upgrade-name">' + def.name + ' <span class="upgrade-level">Lv.' + level + '</span></div>' +
          '<div class="upgrade-desc">' + def.desc + '</div>' +
          '<div class="upgrade-pips">' + pips + '</div>' +
          '<div class="upgrade-values">' + currentText + ' · ' + nextText + '</div>' +
        '</div>';

      var buyBtn = document.createElement('button');
      buyBtn.type = 'button';
      buyBtn.className = 'buy-btn';
      if (cost === null) {
        buyBtn.textContent = 'MAX';
        buyBtn.disabled = true;
      } else {
        buyBtn.textContent = '🪙 ' + cost;
        buyBtn.disabled = save.coins < cost;
        buyBtn.addEventListener('click', function () { buyUpgrade(id); });
      }
      row.appendChild(buyBtn);
      wrap.appendChild(row);
    });
    $('menuCoins').textContent = '🪙 ' + save.coins;
  }

  function buyUpgrade(id) {
    audio.unlock();
    var cost = S.upgradeCost(id, save.levels[id]);
    if (cost === null) return;
    if (save.coins < cost) {
      audio.denied();
      toast('코인이 부족합니다. 스테이지를 깨서 모아 보세요.');
      return;
    }
    save.coins -= cost;
    save.levels[id] += 1;
    persist();
    analytics.upgradeBuy(id, save.levels[id]);
    audio.buy();
    renderUpgrades();
    renderHudCoinsOnly();
    toast(S.UPGRADES[id].name + ' Lv.' + save.levels[id] + ' 달성!');
  }

  function renderHudCoinsOnly() {
    $('hudCoins').textContent = '🪙 ' + save.coins;
  }

  function showMenu() {
    $('menuOverlay').classList.remove('hidden');
    $('resultOverlay').classList.add('hidden');
    renderStageButtons();
    renderSelectedStageInfo();
    renderUpgrades();
    renderConfigFooter();
    game.preview(selectedStageId);
  }

  function hideOverlays() {
    $('menuOverlay').classList.add('hidden');
    $('resultOverlay').classList.add('hidden');
  }

  function startStage(stageId) {
    hideOverlays();
    lastResult = null;
    analytics.stageStart(stageId);
    game.start(stageId, save.levels);
  }

  function startSelectedStage() {
    audio.unlock();
    audio.click();
    startStage(selectedStageId);
  }

  /* ---------------- 결과 / 보상 ---------------- */
  function onWin(result) {
    analytics.stageWin(result.stageId, result.timeLeft);
    analytics.rewardedAdOffered('double');
    var stage = S.getStage(result.stageId);
    var reward = S.rewardForStage(stage, result.timeLeft);
    save.coins += reward;
    if (save.clearedStages.indexOf(stage.id) === -1) save.clearedStages.push(stage.id);
    save.unlockedStage = S.unlockedAfterClear(save.unlockedStage, stage.id);
    persist();
    lastResult = { stageId: stage.id, reward: reward, doubled: false };

    $('resultTitle').textContent = '🎉 기지 파괴 성공!';
    $('resultText').textContent =
      '스테이지 ' + stage.id + ' 클리어 · 남은 시간 ' + Math.ceil(result.timeLeft) + '초';
    $('rewardText').textContent = '보상 🪙 ' + reward + ' (보유 ' + save.coins + ')';
    $('doubleBtn').classList.remove('hidden');
    $('doubleBtn').disabled = false;
    $('doubleBtn').textContent = '📺 광고 보고 보상 2배 (+' + reward + '🪙)';
    $('continueBtn').classList.add('hidden');
    var hasNext = stage.id < S.STAGES.length;
    $('nextBtn').classList.toggle('hidden', !hasNext);
    $('retryBtn').textContent = '↻ 다시 하기';
    renderHudCoinsOnly();
    renderAdNote();
    global.setTimeout(function () {
      $('resultOverlay').classList.remove('hidden');
    }, 650); /* 폭발 연출을 잠깐 보여준다 */
  }

  function onLose(result) {
    analytics.stageLose(result.stageId);
    if (!game.hasContinued()) analytics.rewardedAdOffered('continue');
    lastResult = { stageId: result.stageId, reward: 0, doubled: false };
    $('resultTitle').textContent = '💦 시간 종료';
    $('resultText').textContent =
      '스테이지 ' + result.stageId + ' — 기지가 버텼습니다. 게이트 선택과 업그레이드를 점검해 보세요.';
    $('rewardText').textContent = '보유 코인 🪙 ' + save.coins;
    $('doubleBtn').classList.add('hidden');
    var canContinue = !game.hasContinued();
    $('continueBtn').classList.toggle('hidden', !canContinue);
    $('continueBtn').disabled = false;
    $('continueBtn').textContent =
      '📺 광고 보고 이어하기 (+' + CONTINUE_EXTRA_SEC + '초, 1회만)';
    $('nextBtn').classList.add('hidden');
    $('retryBtn').textContent = '↻ 처음부터 다시 하기';
    renderAdNote();
    $('resultOverlay').classList.remove('hidden');
  }

  /* ---------------- 보상형 광고 모의 ---------------- */
  function showMockAd(kind, onComplete) {
    audio.unlock();
    audio.click();
    analytics.rewardedAdClick(kind);
    adKind = kind;
    adOnComplete = onComplete;
    var badge = $('adBadge');
    if (badge) {
      var live = typeof cfg.isLiveMode === 'function' && cfg.isLiveMode();
      badge.textContent = live ? '광고 모의 (live 설정, SDK 미연결)' : '광고 모의 (test)';
    }
    var overlay = $('adOverlay');
    var bar = $('adProgressBar');
    var label = $('adCountdown');
    overlay.classList.remove('hidden');
    bar.style.width = '0%';
    var startedAt = Date.now();
    global.clearInterval(adTimer);
    adTimer = global.setInterval(function () {
      var elapsedMs = Date.now() - startedAt;
      var ratio = Math.min(1, elapsedMs / AD_DURATION_MS);
      bar.style.width = (ratio * 100).toFixed(1) + '%';
      label.textContent = ratio >= 1
        ? '보상 지급 중…'
        : '광고 모의 재생 중… ' + Math.ceil((AD_DURATION_MS - elapsedMs) / 1000) + '초';
      if (ratio >= 1) {
        finishMockAd(true);
      }
    }, 50);
  }

  function finishMockAd(completed) {
    global.clearInterval(adTimer);
    adTimer = null;
    $('adOverlay').classList.add('hidden');
    var cb = adOnComplete;
    adOnComplete = null;
    if (completed) analytics.rewardedAdComplete(adKind);
    else analytics.rewardedAdCancel(adKind);
    adKind = null;
    if (completed && cb) cb();
    if (!completed) toast('광고를 취소했습니다. 불이익은 없습니다.');
    renderAdNote();
  }

  /* ---------------- 초기화 / 이벤트 ---------------- */
  function init() {
    analytics.init(); /* utm 첫 유입을 sessionStorage에만 저장(외부 전송 없음) */
    audio.setMuted(save.muted);
    renderMute();

    game.init($('game'), {
      onHud: renderHud,
      onWin: onWin,
      onLose: onLose,
      onPauseKey: function () { game.togglePause(); }
    });

    $('startBtn').addEventListener('click', startSelectedStage);
    $('muteBtn').addEventListener('click', function () {
      audio.unlock();
      save.muted = !save.muted;
      audio.setMuted(save.muted);
      persist();
      renderMute();
      if (!save.muted) audio.click();
    });
    $('pauseBtn').addEventListener('click', function () {
      audio.unlock();
      audio.click();
      game.togglePause();
    });
    $('menuBtn').addEventListener('click', function () {
      audio.unlock();
      audio.click();
      showMenu();
    });
    $('retryBtn').addEventListener('click', function () {
      audio.unlock();
      audio.click();
      startStage(lastResult ? lastResult.stageId : selectedStageId);
    });
    $('nextBtn').addEventListener('click', function () {
      if (!lastResult) return;
      audio.unlock();
      audio.click();
      selectedStageId = Math.min(lastResult.stageId + 1, S.STAGES.length);
      startStage(selectedStageId);
    });
    $('doubleBtn').addEventListener('click', function () {
      if (!lastResult || lastResult.doubled) return;
      $('doubleBtn').disabled = true;
      showMockAd('double', function () {
        lastResult.doubled = true;
        save.coins += lastResult.reward;
        persist();
        audio.coin();
        $('rewardText').textContent =
          '보상 🪙 ' + (lastResult.reward * 2) + ' (2배 적용 · 보유 ' + save.coins + ')';
        $('doubleBtn').textContent = '✓ 보상 2배 지급 완료';
        renderHudCoinsOnly();
      });
      /* 취소하면 버튼을 다시 활성화한다 */
      var checkCancel = global.setInterval(function () {
        if (!adTimer) {
          global.clearInterval(checkCancel);
          if (lastResult && !lastResult.doubled) $('doubleBtn').disabled = false;
        }
      }, 120);
    });
    $('continueBtn').addEventListener('click', function () {
      $('continueBtn').disabled = true;
      showMockAd('continue', function () {
        hideOverlays();
        if (game.continueRun(CONTINUE_EXTRA_SEC)) {
          toast(CONTINUE_EXTRA_SEC + '초 추가! 기지를 마저 부숴 보세요.');
        }
      });
      var checkCancel = global.setInterval(function () {
        if (!adTimer) {
          global.clearInterval(checkCancel);
          if (game.getState() === 'lost') $('continueBtn').disabled = false;
        }
      }, 120);
    });
    $('adCancelBtn').addEventListener('click', function () {
      finishMockAd(false);
    });

    /* 첫 제스처에서 오디오 잠금 해제 */
    document.addEventListener('pointerdown', function unlockOnce() {
      audio.unlock();
      document.removeEventListener('pointerdown', unlockOnce);
    });

    showMenu();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
