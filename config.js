'use strict';
/*
 * coin-cannon — 배포 설정 (config.js)
 *
 * 다른 스크립트보다 먼저 로드된다(index.html). game.js/ui.js/analytics.js는
 * window.CoinCannonConfig가 없거나 값이 깨져 있어도 각자 기본값으로 폴백하므로,
 * 이 파일을 빼먹어도 게임 자체는 깨지지 않는다(광고 모의·기본 수치로 동작).
 *
 * AdMob 스위치:
 * - admob.mode가 'test'면 테스트 광고 단위 ID를, 'live'면 실광고 단위 ID를 쓴다.
 * - 지금은 실제 광고 SDK가 연결돼 있지 않아 어느 모드든 화면에서는 1.5초
 *   광고 모의 오버레이만 재생된다. SDK를 붙일 때 rewardedAdUnitId()가
 *   돌려주는 ID를 그대로 넘기면 된다.
 * - live로 바꾸기 전에 아래 live ID 자리표시자와 privacyPolicyUrl을
 *   실제 값으로 채워야 한다. 자리표시자 그대로 live로 두면 ui.js가
 *   경고를 표시하고 모의로 동작한다.
 */
(function (global) {
  var config = {
    /* 앱 버전. 메뉴 하단에 표시된다. */
    version: '1.1.0',

    admob: {
      /* 'test' | 'live' — 출시 빌드에서만 'live'로 바꾼다. */
      mode: 'test',
      /* TODO(출시 전): 실제 AdMob 앱 ID로 교체 */
      appIdTest: 'ca-app-pub-XXXXXXXXXXXXXXXX~0000000000',
      appIdLive: 'ca-app-pub-XXXXXXXXXXXXXXXX~0000000000',
      /* TODO(출시 전): 실제 보상형 광고 단위 ID로 교체 */
      rewardedAdUnitIdTest: 'ca-app-pub-XXXXXXXXXXXXXXXX/0000000000',
      rewardedAdUnitIdLive: 'ca-app-pub-XXXXXXXXXXXXXXXX/0000000000'
    },

    /* TODO(출시 전): 개인정보처리방침 공개 URL. 비어 있으면 메뉴에
       '준비 중'으로 표시되고 링크는 걸리지 않는다. */
    privacyPolicyUrl: '',

    /* 분석 스텁 활성화 여부. false면 analytics.js는 외부 전송 없이
       세션 내 로컬 카운터(모의 참고치)만 센다. */
    analyticsEnabled: false,

    /* 광고 모의 재생 시간(ms). 실제 SDK 연결 시에는 쓰이지 않는다. */
    mockAdDurationMs: 1500,

    /* 동시 유닛 상한. 초과분은 버려지지 않고 강한 유닛으로 합체된다.
       60fps 유지를 위해 game.js에서 40~200 범위로 잘라 쓴다. */
    maxUnits: 120,

    /* 자이언트 골드 챔피언 등장 여부(게이지 100% 시 스테이지당 1회). */
    championEnabled: true
  };

  function isLiveMode(cfg) {
    return !!cfg && !!cfg.admob && cfg.admob.mode === 'live';
  }

  /* 자리표시자(XXXX)가 남아 있으면 아직 실제 ID가 채워지지 않은 것이다. */
  function isPlaceholderId(id) {
    return typeof id !== 'string' || id.indexOf('XXXX') !== -1;
  }

  function rewardedAdUnitId(cfg) {
    var c = cfg || config;
    if (!c.admob) return '';
    return isLiveMode(c) ? c.admob.rewardedAdUnitIdLive : c.admob.rewardedAdUnitIdTest;
  }

  /* live 모드인데 ID가 자리표시자면 실광고를 부를 수 없는 상태다. */
  function liveConfigReady(cfg) {
    var c = cfg || config;
    return isLiveMode(c) && !isPlaceholderId(rewardedAdUnitId(c));
  }

  config.isLiveMode = function () { return isLiveMode(config); };
  config.rewardedAdUnitId = function () { return rewardedAdUnitId(config); };
  config.liveConfigReady = function () { return liveConfigReady(config); };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      config: config,
      isLiveMode: isLiveMode,
      isPlaceholderId: isPlaceholderId,
      rewardedAdUnitId: rewardedAdUnitId,
      liveConfigReady: liveConfigReady
    };
  }
  global.CoinCannonConfig = config;
})(typeof window !== 'undefined' ? window : globalThis);
