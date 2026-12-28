'use strict';
/*
 * coin-cannon — 순수 로직 / 데이터 (stage.js)
 *
 * DOM, Canvas, localStorage에 의존하지 않는다.
 * 브라우저에서는 window.CoinCannonStage, Node에서는 module.exports로 노출되어
 * tests/logic.test.js에서 그대로 require해 검증할 수 있다.
 *
 * 게이트 1회 적용 설계 (무한 증식 방지):
 * - 대포가 한 번 쏘는 묶음을 "웨이브(volley)"라고 한다. 웨이브마다 고유 id가 있다.
 * - 각 웨이브는 gateMask 비트마스크를 가진다. 게이트 행(row)을 처음 통과하는
 *   유닛이 그 행의 비트를 켜고, 같은 웨이브의 나머지 유닛은 그 행을 다시
 *   적용받지 않는다.
 * - 게이트로 복제된 유닛은 같은 웨이브 id를 물려받고 게이트보다 위에서
 *   생성되므로, 같은 게이트를 재통과해 무한히 늘어날 수 없다.
 * - 좌/우 어느 게이트를 탔는지는 개별 유닛 위치가 아니라 웨이브의 기준 x
 *   (발사 시점 대포 위치)로 판정한다. 복제 유닛이 옆으로 퍼져도 판정이 흔들리지 않는다.
 */
(function (global) {
  var LOGICAL_WIDTH = 390;
  var LOGICAL_HEIGHT = 844;
  var GATE_LEFT_EDGE = 8;
  var GATE_RIGHT_EDGE = 382;
  var GATE_CENTER_X = 195;

  /* 동시 유닛 상한. 초과분은 버려지지 않고 강한 유닛으로 합체된다(game.js). */
  var UNIT_CAP = 120;
  /* 챔피언 게이지: 좋은 게이트를 탈 때마다 차고, 100%에서 스테이지당 1회 등장. */
  var CHAMPION_GAUGE_MAX = 100;
  var CHAMPION_GAUGE_PER_VOLLEY = 12; /* 모든 행에서 좋은 게이트를 고른 웨이브 1회분 */
  var CHAMPION_BAD_GATE_PENALTY = 4;
  var CHAMPION_POWER_RATIO = 0.05;    /* 기지 HP의 5% (12~80으로 제한) */

  function gate(kind, value) {
    var label = kind === 'mul' ? '×' + value : (value >= 0 ? '+' + value : String(value));
    return { kind: kind, value: value, label: label };
  }

  /*
   * 스테이지 데이터. rows는 아래(먼저 만나는 게이트)에서 위 순서로 적는다.
   * dividerAmp/dividerSpeed: 좌우 게이트 경계가 sin 곡선으로 흔들리는 폭/속도.
   * 스테이지 1은 고정 경계로 조작을 익히고, 2·3은 경계가 움직여 타이밍이 필요하다.
   */
  var STAGES = [
    {
      id: 1,
      name: '첫 출격',
      subtitle: '튜토리얼 — 좋은 게이트 쪽으로 대포를 옮겨 보세요. 중간에 증원 웨이브가 옵니다',
      gimmick: 'reinforcement',
      reinforcement: { atSec: 16, count: 8 },
      baseHp: 170,
      timeLimitSec: 40,
      rewardCoins: 120,
      baseColor: '#ff8a5c',
      rows: [
        { y: 540, left: gate('add', 4), right: gate('mul', 2), dividerAmp: 0, dividerSpeed: 0, phase: 0 },
        { y: 330, left: gate('add', -3), right: gate('add', 4), dividerAmp: 0, dividerSpeed: 0, phase: 0 }
      ]
    },
    {
      id: 2,
      name: '흔들리는 관문',
      subtitle: '게이트 경계가 움직이고 차단벽이 길을 막습니다. 벽부터 부수세요',
      gimmick: 'wall',
      wall: { y: 362, hp: 240 },
      baseHp: 850,
      timeLimitSec: 45,
      rewardCoins: 200,
      baseColor: '#b388ff',
      rows: [
        { y: 600, left: gate('mul', 2), right: gate('add', 4), dividerAmp: 30, dividerSpeed: 0.5, phase: 0.4 },
        { y: 440, left: gate('add', 6), right: gate('mul', 3), dividerAmp: 45, dividerSpeed: 0.65, phase: 2.1 },
        { y: 280, left: gate('add', -3), right: gate('add', 6), dividerAmp: 35, dividerSpeed: 0.8, phase: 4.0 }
      ]
    },
    {
      id: 3,
      name: '코인 요새',
      subtitle: '×5 고배율 게이트가 등장합니다. 업그레이드 없이는 빠듯합니다',
      gimmick: 'highMultiplier',
      baseHp: 2350,
      timeLimitSec: 42,
      rewardCoins: 380,
      baseColor: '#ff5c7a',
      rows: [
        { y: 620, left: gate('mul', 2), right: gate('add', -3), dividerAmp: 55, dividerSpeed: 0.9, phase: 0.2 },
        { y: 500, left: gate('add', 4), right: gate('mul', 3), dividerAmp: 65, dividerSpeed: 1.0, phase: 1.7 },
        { y: 380, left: gate('mul', 5), right: gate('add', 6), dividerAmp: 55, dividerSpeed: 1.1, phase: 3.3 },
        { y: 260, left: gate('add', 6), right: gate('add', -3), dividerAmp: 70, dividerSpeed: 1.2, phase: 5.1 }
      ]
    }
  ];

  /* 업그레이드 3종. levels 배열의 index가 현재 레벨(0~5)이다. */
  var UPGRADES = {
    fireRate: {
      id: 'fireRate',
      name: '발사 속도',
      desc: '대포가 더 자주 쏩니다',
      icon: '⚡',
      maxLevel: 5,
      costs: [80, 140, 220, 340, 500],
      values: [700, 620, 550, 490, 430, 380], /* 발사 간격 ms */
      format: function (v) { return (v / 1000).toFixed(2) + '초 간격'; }
    },
    startUnits: {
      id: 'startUnits',
      name: '시작 유닛',
      desc: '한 번에 쏘는 코인 수가 늘어납니다',
      icon: '🪙',
      maxLevel: 5,
      costs: [150, 300, 550, 900, 1400],
      values: [1, 2, 3, 4, 5, 6], /* 웨이브당 유닛 수 */
      format: function (v) { return v + '개씩 발사'; }
    },
    firepower: {
      id: 'firepower',
      name: '대포 화력',
      desc: '코인 하나가 기지에 주는 피해가 늘어납니다',
      icon: '💥',
      maxLevel: 5,
      costs: [100, 180, 300, 460, 700],
      values: [1, 2, 3, 4, 5, 6], /* 유닛당 피해 */
      format: function (v) { return '피해 ' + v; }
    }
  };
  var UPGRADE_IDS = ['fireRate', 'startUnits', 'firepower'];

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function getStage(stageId) {
    for (var i = 0; i < STAGES.length; i++) {
      if (STAGES[i].id === stageId) return STAGES[i];
    }
    return null;
  }

  /* 게이트 연산: 현재 유닛 수 -> 통과 후 유닛 수. 음수 게이트는 0 아래로 내려가지 않는다. */
  function applyGateToCount(count, g) {
    if (!g || count <= 0) return 0;
    if (g.kind === 'mul') return count * g.value;
    return Math.max(0, count + g.value);
  }

  function isGoodGate(g) {
    return g.kind === 'mul' ? g.value > 1 : g.value > 0;
  }

  /* 특정 시각의 게이트 경계 x. 흔들림이 없으면 중앙 고정. */
  function dividerXAt(row, timeSec) {
    var amp = row.dividerAmp || 0;
    if (!amp) return GATE_CENTER_X;
    return GATE_CENTER_X + Math.sin(timeSec * (row.dividerSpeed || 0) + (row.phase || 0)) * amp;
  }

  /* 웨이브 기준 x가 경계 왼쪽이면 left 게이트, 아니면 right 게이트. */
  function chooseGate(row, anchorX, timeSec) {
    return anchorX < dividerXAt(row, timeSec) ? row.left : row.right;
  }

  /*
   * 한 웨이브가 모든 게이트 행에서 최선의 쪽만 골랐을 때의 최종 유닛 수.
   * 게이트 연산은 전부 단조 증가(입력이 클수록 출력도 크거나 같음)라서
   * 행마다 큰 쪽을 고르는 탐욕 선택이 곧 최적이다. 밸런스 검증에 쓴다.
   */
  function optimalVolleyCount(stage, volleySize) {
    var count = volleySize;
    for (var i = 0; i < stage.rows.length; i++) {
      var row = stage.rows[i];
      count = Math.max(applyGateToCount(count, row.left), applyGateToCount(count, row.right));
    }
    return count;
  }

  function sanitizeLevels(levels) {
    var out = {};
    STAGES.forEach(function (stage) {
      if (stage.wall && !(stage.wall.hp > 0 && stage.wall.y > 200 && stage.wall.y < 700)) {
        problems.push('스테이지 ' + stage.id + ' 차단벽 설정 오류');
      }
      if (stage.reinforcement && !(stage.reinforcement.atSec > 0 && stage.reinforcement.count > 0)) {
        problems.push('스테이지 ' + stage.id + ' 증원 설정 오류');
      }
    });
    UPGRADE_IDS.forEach(function (id) {
      var raw = levels && typeof levels[id] === 'number' ? Math.floor(levels[id]) : 0;
      out[id] = clamp(raw, 0, UPGRADES[id].maxLevel);
    });
    return out;
  }

  /* 업그레이드 레벨 -> 실제 전투 수치 */
  function statsForUpgrades(levels) {
    var lv = sanitizeLevels(levels);
    return {
      fireIntervalMs: UPGRADES.fireRate.values[lv.fireRate],
      volleySize: UPGRADES.startUnits.values[lv.startUnits],
      damage: UPGRADES.firepower.values[lv.firepower]
    };
  }

  /* 다음 레벨 구매 비용. 최대 레벨이면 null. */
  function upgradeCost(upgradeId, currentLevel) {
    var def = UPGRADES[upgradeId];
    if (!def) return null;
    var lv = clamp(Math.floor(currentLevel) || 0, 0, def.maxLevel);
    if (lv >= def.maxLevel) return null;
    return def.costs[lv];
  }

  /* 이론상 최대 DPS (최적 게이트, 명중 100% 가정). 난이도 곡선 검증용. */
  function estimateMaxDps(stage, levels) {
    var stats = statsForUpgrades(levels);
    var perVolley = optimalVolleyCount(stage, stats.volleySize) * stats.damage;
    return perVolley / (stats.fireIntervalMs / 1000);
  }

  /* 승리 보상: 기본 보상 + 남은 시간 보너스(초당 2코인, 최대 60). */
  function rewardForStage(stage, timeLeftSec) {
    var bonus = clamp(Math.floor(timeLeftSec) * 2, 0, 60);
    return stage.rewardCoins + bonus;
  }

  function defaultSave() {
    return {
      coins: 0,
      levels: { fireRate: 0, startUnits: 0, firepower: 0 },
      unlockedStage: 1,
      muted: false,
      clearedStages: []
    };
  }

  /* localStorage에서 읽은 값을 믿지 않고 형태를 강제한다. */
  function sanitizeSave(raw) {
    var save = defaultSave();
    if (!raw || typeof raw !== 'object') return save;
    if (typeof raw.coins === 'number' && isFinite(raw.coins)) {
      save.coins = Math.max(0, Math.floor(raw.coins));
    }
    save.levels = sanitizeLevels(raw.levels);
    if (typeof raw.unlockedStage === 'number') {
      save.unlockedStage = clamp(Math.floor(raw.unlockedStage), 1, STAGES.length);
    }
    save.muted = raw.muted === true;
    if (Array.isArray(raw.clearedStages)) {
      save.clearedStages = raw.clearedStages.filter(function (id) {
        return STAGES.some(function (s) { return s.id === id; });
      });
    }
    return save;
  }

  /* 스테이지 클리어 시 다음 스테이지 해금 값. */
  function unlockedAfterClear(currentUnlocked, clearedStageId) {
    return clamp(Math.max(currentUnlocked, clearedStageId + 1), 1, STAGES.length);
  }

  /*
   * 챔피언 게이지 증감량. 좋은 게이트는 행 수로 나눠 웨이브당 총량이
   * 스테이지마다 같아지게 하고(전 행 좋은 선택 시 +12), 나쁜 게이트는 -4.
   * 약 9웨이브를 전부 잘 골라야 100%가 된다.
   */
  function championGaugeDelta(rowCount, goodGate) {
    if (!goodGate) return -CHAMPION_BAD_GATE_PENALTY;
    var rows = Math.max(1, rowCount || 1);
    return CHAMPION_GAUGE_PER_VOLLEY / rows;
  }

  /*
   * 게이지에 증감량을 적용한다. 이미 챔피언이 등장했으면 게이지는
   * 100에 머물고 다시 등장하지 않는다(스테이지당 1회).
   * 반환: { gauge, shouldSpawn }
   */
  function applyChampionGauge(currentGauge, delta, alreadySpawned) {
    if (alreadySpawned) return { gauge: CHAMPION_GAUGE_MAX, shouldSpawn: false };
    var gauge = clamp((currentGauge || 0) + (delta || 0), 0, CHAMPION_GAUGE_MAX);
    return { gauge: gauge, shouldSpawn: gauge >= CHAMPION_GAUGE_MAX };
  }

  /*
   * 챔피언 화력: 기지 HP의 5%를 12~80으로 제한한다.
   * 스테이지 3(HP 1450)은 73이라, 무업그레이드 이론 최대 피해에
   * 더해도 클리어 불가 설계가 유지된다(테스트로 고정).
   */
  function championPowerForStage(stage) {
    if (!stage) return 12;
    return clamp(Math.round(stage.baseHp * CHAMPION_POWER_RATIO), 12, 80);
  }

  /*
   * 합체 대상 선택(순수 함수). units는 {active, power, waveId, champion, y} 배열.
   * 같은 웨이브의 가장 강한 일반 유닛을 고른다(동률이면 기지에 가까운 쪽).
   * 챔피언은 합체로 사라지거나 흡수하지 않는다.
   */
  function pickMergeTarget(units, waveId) {
    var best = null;
    for (var i = 0; i < units.length; i++) {
      var u = units[i];
      if (!u.active || u.champion || u.waveId !== waveId) continue;
      if (!best || u.power > best.power || (u.power === best.power && u.y < best.y)) best = u;
    }
    return best;
  }

  /*
   * 슬롯을 비우기 위해 합칠 가장 약한 일반 유닛 두 개.
   * 반환: [survivor, absorbed] — 기지에 가까운 쪽이 살아남아 진행을 잃지 않는다.
   * 합칠 쌍이 없으면 null.
   */
  function pickWeakestPair(units) {
    var first = null;
    var second = null;
    for (var i = 0; i < units.length; i++) {
      var u = units[i];
      if (!u.active || u.champion) continue;
      if (!first || u.power < first.power) { second = first; first = u; }
      else if (!second || u.power < second.power) { second = u; }
    }
    if (!first || !second) return null;
    return first.y <= second.y ? [first, second] : [second, first];
  }

  /* 합체 횟수에 따른 유닛 반지름. 챔피언은 대형 고정, 일반 합체는 최대 24. */
  function unitRadiusFor(merges, isChampion) {
    if (isChampion) return 36;
    return 13 + Math.min(11, Math.max(0, merges || 0) * 2);
  }

  /* 데이터 자체의 정합성 검사. 문제 목록(문자열 배열)을 반환한다. */
  function validateStages() {
    var problems = [];
    var seenIds = {};
    STAGES.forEach(function (stage) {
      if (seenIds[stage.id]) problems.push('중복 스테이지 id: ' + stage.id);
      seenIds[stage.id] = true;
      if (!(stage.baseHp > 0)) problems.push('스테이지 ' + stage.id + ' baseHp가 양수가 아님');
      if (!(stage.timeLimitSec > 0)) problems.push('스테이지 ' + stage.id + ' timeLimitSec가 양수가 아님');
      if (!(stage.rewardCoins > 0)) problems.push('스테이지 ' + stage.id + ' rewardCoins가 양수가 아님');
      if (!stage.rows.length) problems.push('스테이지 ' + stage.id + ' 게이트 행이 없음');
      var prevY = Infinity;
      stage.rows.forEach(function (row, idx) {
        if (row.y >= prevY) problems.push('스테이지 ' + stage.id + ' 행 ' + idx + ' y 순서가 아래->위가 아님');
        prevY = row.y;
        ['left', 'right'].forEach(function (side) {
          var g = row[side];
          if (!g || (g.kind !== 'mul' && g.kind !== 'add') || typeof g.value !== 'number') {
            problems.push('스테이지 ' + stage.id + ' 행 ' + idx + ' ' + side + ' 게이트 형식 오류');
          }
        });
        if ((row.dividerAmp || 0) > 120) {
          problems.push('스테이지 ' + stage.id + ' 행 ' + idx + ' 경계 흔들림이 너무 큼');
        }
      });
    });
    STAGES.forEach(function (stage) {
      if (stage.wall && !(stage.wall.hp > 0 && stage.wall.y > 200 && stage.wall.y < 700)) {
        problems.push('스테이지 ' + stage.id + ' 차단벽 설정 오류');
      }
      if (stage.reinforcement && !(stage.reinforcement.atSec > 0 && stage.reinforcement.count > 0)) {
        problems.push('스테이지 ' + stage.id + ' 증원 설정 오류');
      }
    });
    UPGRADE_IDS.forEach(function (id) {
      var def = UPGRADES[id];
      if (def.costs.length !== def.maxLevel) problems.push(id + ' 비용 개수 != maxLevel');
      if (def.values.length !== def.maxLevel + 1) problems.push(id + ' 수치 개수 != maxLevel+1');
      for (var i = 1; i < def.costs.length; i++) {
        if (def.costs[i] <= def.costs[i - 1]) problems.push(id + ' 비용이 단조 증가가 아님');
      }
    });
    return problems;
  }

  var api = {
    LOGICAL_WIDTH: LOGICAL_WIDTH,
    LOGICAL_HEIGHT: LOGICAL_HEIGHT,
    GATE_LEFT_EDGE: GATE_LEFT_EDGE,
    GATE_RIGHT_EDGE: GATE_RIGHT_EDGE,
    GATE_CENTER_X: GATE_CENTER_X,
    STAGES: STAGES,
    UPGRADES: UPGRADES,
    UPGRADE_IDS: UPGRADE_IDS,
    clamp: clamp,
    getStage: getStage,
    applyGateToCount: applyGateToCount,
    isGoodGate: isGoodGate,
    dividerXAt: dividerXAt,
    chooseGate: chooseGate,
    optimalVolleyCount: optimalVolleyCount,
    sanitizeLevels: sanitizeLevels,
    statsForUpgrades: statsForUpgrades,
    upgradeCost: upgradeCost,
    estimateMaxDps: estimateMaxDps,
    rewardForStage: rewardForStage,
    defaultSave: defaultSave,
    sanitizeSave: sanitizeSave,
    unlockedAfterClear: unlockedAfterClear,
    validateStages: validateStages,
    UNIT_CAP: UNIT_CAP,
    CHAMPION_GAUGE_MAX: CHAMPION_GAUGE_MAX,
    championGaugeDelta: championGaugeDelta,
    applyChampionGauge: applyChampionGauge,
    championPowerForStage: championPowerForStage,
    pickMergeTarget: pickMergeTarget,
    pickWeakestPair: pickWeakestPair,
    unitRadiusFor: unitRadiusFor
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.CoinCannonStage = api;
})(typeof window !== 'undefined' ? window : globalThis);
