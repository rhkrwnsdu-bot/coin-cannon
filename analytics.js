'use strict';
/*
 * coin-cannon — 분석 스텁 (analytics.js)
 *
 * 원칙:
 * - 개인정보를 수집하지 않는다. 사용자 식별자, 기기 정보, 위치를 만들거나
 *   저장하지 않는다.
 * - 외부 요청은 0이다. fetch/XHR/beacon/이미지 픽셀을 일절 쓰지 않는다.
 *   실제 분석 SDK를 붙이는 날에도 이 파일의 track() 안쪽만 교체하면 된다.
 * - 기본 비활성(config.analyticsEnabled=false): track()은 외부로 아무것도
 *   보내지 않는 no-op이다. 다만 결과 화면에 "(모의) 참고치"로 보여줄
 *   보상형 광고 제안/클릭 횟수만 세션 메모리에서 센다. 새로고침하면
 *   사라지고, 어디에도 저장·전송되지 않으며, 실제 광고 클릭률(CTR)이
 *   아니다.
 * - 유입 경로 확인용으로 URL의 utm_source/utm_medium/utm_campaign만
 *   읽어 sessionStorage에 "첫 유입" 한 번만 저장한다(탭을 닫으면 사라짐).
 *   값은 길이와 문자를 제한해 정제하고, 개인정보로 쓸 수 있는 값은
 *   받지 않는다.
 */
(function (global) {
  var FIRST_TOUCH_KEY = 'coin-cannon-first-touch-v1';
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'];
  var MAX_QUEUE = 100;

  var cfg = global.CoinCannonConfig || {};
  var enabled = cfg.analyticsEnabled === true;
  var queue = [];            /* 활성화 시에만 쌓이는 로컬 이벤트 큐(전송 없음) */
  var counts = {};           /* 세션 내 로컬 카운터(모의 참고치용) */
  var firstTouch = null;

  /* utm 값 정제: 영숫자·-_.만 남기고 최대 64자. 그 외는 버린다. */
  function sanitizeUtmValue(value) {
    if (typeof value !== 'string') return '';
    var cleaned = value.replace(/[^A-Za-z0-9\-_.]/g, '').slice(0, 64);
    return cleaned;
  }

  /* '?utm_source=x&utm_medium=y' 형태 문자열에서 utm 3종만 뽑는다. */
  function parseUtm(search) {
    var out = {};
    if (typeof search !== 'string' || !search) return out;
    var query = search.charAt(0) === '?' ? search.slice(1) : search;
    query.split('&').forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf('=');
      var key = eq === -1 ? pair : pair.slice(0, eq);
      if (UTM_KEYS.indexOf(key) === -1) return;
      var raw = eq === -1 ? '' : pair.slice(eq + 1);
      try { raw = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch (e) { /* 깨진 인코딩은 원문 정제로 */ }
      var value = sanitizeUtmValue(raw);
      if (value) out[key] = value;
    });
    return out;
  }

  /* 클릭률(모의 참고치). 제안이 0이면 null. */
  function computeClickRate(offered, clicked) {
    if (!offered || offered <= 0) return null;
    return clicked / offered;
  }

  function readFirstTouch() {
    try {
      var raw = global.sessionStorage && global.sessionStorage.getItem(FIRST_TOUCH_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  /*
   * 첫 유입 utm을 sessionStorage에 한 번만 저장한다.
   * 이미 저장돼 있으면 덮어쓰지 않는다(첫 유입 유지).
   * utm이 없는 방문은 아무것도 저장하지 않는다.
   */
  function captureFirstTouch(search) {
    var existing = readFirstTouch();
    if (existing) { firstTouch = existing; return firstTouch; }
    var utm = parseUtm(
      typeof search === 'string' ? search
        : (global.location && global.location.search) || ''
    );
    if (!Object.keys(utm).length) { firstTouch = null; return null; }
    firstTouch = utm;
    try {
      if (global.sessionStorage) {
        global.sessionStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(utm));
      }
    } catch (e) { /* 저장 실패해도 게임은 계속된다 */ }
    return firstTouch;
  }

  /*
   * 핵심 행동 이벤트 API.
   * 비활성 상태에서는 외부 전송·저장이 없는 no-op이며,
   * 세션 로컬 카운터만 +1 된다(모의 참고치 표시용).
   * props에는 개인정보를 넣지 않는다(스테이지 번호, 보상 종류 정도만).
   */
  function track(eventName, props) {
    if (typeof eventName !== 'string' || !eventName) return;
    counts[eventName] = (counts[eventName] || 0) + 1;
    if (!enabled) return;
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({
      event: eventName,
      props: props || {},
      utm: firstTouch || {},
      at: Date.now()
    });
    /* 실제 SDK 연결 지점: 지금은 외부 요청 0을 유지한다. */
  }

  var api = {
    init: function () { captureFirstTouch(); },
    track: track,
    isEnabled: function () { return enabled; },
    getFirstTouch: function () { return firstTouch; },
    getQueueLength: function () { return queue.length; },
    /* 핵심 행동 헬퍼 */
    stageStart: function (stageId) { track('stage_start', { stageId: stageId }); },
    stageWin: function (stageId, timeLeftSec) {
      track('stage_win', { stageId: stageId, timeLeftSec: Math.round(timeLeftSec || 0) });
    },
    stageLose: function (stageId) { track('stage_lose', { stageId: stageId }); },
    rewardedAdOffered: function (kind) { track('rewarded_ad_offered', { kind: kind }); },
    rewardedAdClick: function (kind) { track('rewarded_ad_click', { kind: kind }); },
    rewardedAdComplete: function (kind) { track('rewarded_ad_complete', { kind: kind }); },
    rewardedAdCancel: function (kind) { track('rewarded_ad_cancel', { kind: kind }); },
    upgradeBuy: function (upgradeId, level) {
      track('upgrade_buy', { upgradeId: upgradeId, level: level });
    },
    championSpawn: function (stageId, power) {
      track('champion_spawn', { stageId: stageId, power: power });
    },
    unitMerge: function () { track('unit_merge', {}); },
    /*
     * 보상형 광고 클릭률 (모의) 참고치.
     * 세션 내 로컬 집계일 뿐 실제 광고 성과가 아니다.
     */
    getRewardedAdStats: function () {
      var offered = counts.rewarded_ad_offered || 0;
      var clicked = counts.rewarded_ad_click || 0;
      return {
        offered: offered,
        clicked: clicked,
        clickRate: computeClickRate(offered, clicked),
        isMock: true
      };
    },
    /* 테스트/디버그용 순수 함수 노출 */
    _parseUtm: parseUtm,
    _sanitizeUtmValue: sanitizeUtmValue,
    _computeClickRate: computeClickRate,
    _captureFirstTouch: captureFirstTouch,
    _counts: function () { return counts; }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.CoinCannonAnalytics = api;
})(typeof window !== 'undefined' ? window : globalThis);
