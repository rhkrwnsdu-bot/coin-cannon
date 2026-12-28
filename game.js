'use strict';
/*
 * coin-cannon — 게임 루프 / 물리 / 렌더링 (game.js)
 *
 * 60fps 구조:
 * - requestAnimationFrame 루프는 앱 전체에서 딱 하나만 돈다.
 * - 유닛·파티클·떠오르는 텍스트는 오브젝트 풀에서 재사용한다.
 * - 파티클 상한 180, 유닛 상한 120(config.maxUnits, 40~200으로 제한).
 *   상한을 넘으면 버리지 않고 합체한다(가치 보존).
 * - 챔피언 게이지 100%에서 자이언트 골드 챔피언(스테이지당 1회) 등장.
 * - 모든 그림은 도형과 그라데이션으로 그린다. 이미지 에셋·외부 네트워크 없음.
 *
 * 2.5D 연출:
 * - 원근 트랙(위로 좁아지는 사다리꼴 + 수렴하는 줄무늬), 접지 그림자,
 *   발광 배율 게이트, 윤곽선·광택 코인 미니언, 골드 대포 반동.
 * - 타격감: 스쿼시&스트레치, 머즐 플래시/연기, 게이트 POP+파티클+떠오르는 +N,
 *   기지 흰 플래시·넉백 흔들림·미세 히트스톱, 챔피언 트레일+화면 쉐이크,
 *   기지 HP바(지연 바 포함)·균열 단계·클리어 폭발/코인 샤워.
 * - 첫 화면 라이브 데모: 메뉴 뒤에서 대포가 스스로 움직이며 쏜다(소리 없음).
 * - 스테이지 기믹: 증원 웨이브(1), 이동 게이트+차단벽(2), ×5 고배율(3).
 *
 * 게이트 1회 적용은 stage.js 상단 주석의 설계를 따른다.
 */
(function (global) {
  var S = global.CoinCannonStage || {
    LOGICAL_WIDTH: 390, LOGICAL_HEIGHT: 844, UNIT_CAP: 120,
    clamp: function (n, min, max) { return Math.max(min, Math.min(max, n)); }
  };
  var W = S.LOGICAL_WIDTH;   /* 390 */
  var H = S.LOGICAL_HEIGHT;  /* 844 */

  var CANNON_Y = 762;
  var CANNON_MIN_X = 45;
  var CANNON_MAX_X = W - 45;
  var BASE_LEFT = 30;
  var BASE_RIGHT = W - 30;
  var BASE_TOP = 64;
  var BASE_BOTTOM = 150;
  var UNIT_SPEED = 285;
  var CHAMPION_SPEED = 195;
  var cfg = global.CoinCannonConfig || {};
  var MAX_UNITS = S.clamp(
    typeof cfg.maxUnits === 'number' ? Math.floor(cfg.maxUnits) : S.UNIT_CAP, 40, 200);
  var CHAMPION_ENABLED = cfg.championEnabled !== false;
  var MAX_PARTICLES = 180;
  var MAX_FLOATERS = 28;

  /* ---------------- 오브젝트 풀 ---------------- */
  function Pool(capacity, factory) {
    this.items = [];
    for (var i = 0; i < capacity; i++) {
      var item = factory();
      item.active = false;
      this.items.push(item);
    }
    this.activeCount = 0;
  }
  Pool.prototype.acquire = function () {
    for (var i = 0; i < this.items.length; i++) {
      if (!this.items[i].active) {
        this.items[i].active = true;
        this.activeCount++;
        return this.items[i];
      }
    }
    return null;
  };
  Pool.prototype.release = function (item) {
    if (item.active) {
      item.active = false;
      this.activeCount--;
    }
  };
  Pool.prototype.releaseAll = function () {
    for (var i = 0; i < this.items.length; i++) this.items[i].active = false;
    this.activeCount = 0;
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Pool: Pool, MAX_UNITS: MAX_UNITS, MAX_PARTICLES: MAX_PARTICLES };
  }
  if (typeof document === 'undefined') return;

  var audio = global.CoinCannonAudio;
  var analytics = global.CoinCannonAnalytics || { track: function () {} };

  /* ---------------- 상태 ---------------- */
  var canvas = null;
  var ctx = null;
  var callbacks = {};
  var state = 'menu'; /* menu | playing | paused | won | lost */
  var stage = S.getStage(1);
  var stats = S.statsForUpgrades(null);
  var baseHp = stage.baseHp;
  var displayHp = stage.baseHp; /* HP바 지연 연출용 */
  var timeLeft = stage.timeLimitSec;
  var elapsed = 0;
  var fireTimer = 0;
  var cannonX = W / 2;
  var cannonTargetX = W / 2;
  var recoil = 0;
  var muzzle = 0;          /* 머즐 플래시 남은 시간 */
  var baseShake = 0;
  var baseFlash = 0;       /* 기지 흰 플래시 */
  var screenShake = 0;
  var hitStop = 0;         /* 미세 히트스톱 남은 시간(실시간) */
  var continuedOnce = false;
  var keysDown = {};
  var clouds = [];
  var rafId = null;
  var lastTimestamp = 0;
  var gateFlash = {};
  var gatePop = {};        /* rowIndex -> POP 애니메이션 남은 시간 */
  var championGauge = 0;
  var championSpawned = false;
  var championBanner = 0;
  var demo = true;         /* 메뉴 라이브 데모 */
  var demoFireTimer = 0;
  var wallHp = 0;
  var wallMaxHp = 0;
  var wallFlash = 0;
  var reinforcementDone = false;
  var reinforcementBanner = 0;
  var winShower = 0;       /* 클리어 코인 샤워 남은 시간 */
  var showerTimer = 0;
  var comboText = '';
  var comboTimer = 0;

  var units = new Pool(MAX_UNITS, function () {
    return {
      x: 0, y: 0, prevY: 0, vx: 0, waveId: 0, power: 1, spin: 0, wobbleSeed: 0,
      champion: false, merges: 0, speed: UNIT_SPEED, trailTimer: 0, age: 0, pop: 0
    };
  });
  var particles = new Pool(MAX_PARTICLES, function () {
    return {
      x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, size: 3,
      color: '#ffd94d', gravity: 0, shape: 0, rot: 0, vr: 0
    };
  });
  var floaters = new Pool(MAX_FLOATERS, function () {
    return { x: 0, y: 0, vy: -46, life: 0, maxLife: 1, text: '', color: '#fff', size: 20 };
  });
  var waves = {};
  var nextWaveId = 1;

  for (var ci = 0; ci < 7; ci++) {
    clouds.push({
      x: (ci * 67) % W,
      y: 40 + (ci * 113) % 620,
      scale: 0.7 + (ci % 3) * 0.25,
      speed: 4 + (ci % 4) * 2
    });
  }

  /* 소리는 실제 플레이에서만. 데모에서는 무음(자동재생 정책 + 메뉴 소음 방지) */
  function sfx(name, arg) {
    if (demo || state === 'menu') return;
    if (audio && audio[name]) audio[name](arg);
  }
  function buzz(pattern) {
    if (demo || state !== 'playing') return;
    if (audio && audio.vibrate) audio.vibrate(pattern);
  }

  /* ---------------- 원근 투영 ---------------- */
  /* y가 위(기지 쪽)일수록 작아지고 중앙으로 모인다. 판정은 논리 좌표 그대로. */
  function pScale(y) {
    var t = S.clamp((CANNON_Y - y) / (CANNON_Y - BASE_BOTTOM), 0, 1);
    return 1 - 0.2 * t;
  }
  function pX(x, y) {
    return W / 2 + (x - W / 2) * pScale(y);
  }

  /* ---------------- 캔버스 크기 / DPR ---------------- */
  function resize() {
    if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(global.devicePixelRatio || 1, 2); /* 상한 2 */
    var pixelW = Math.max(1, Math.round(rect.width * dpr));
    var pixelH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
  }
  function viewScale() { return canvas.width / W; }

  /* ---------------- 생성 ---------------- */
  /* shape: 0 원, 1 별, 2 코인, 3 연기 */
  function spawnParticle(x, y, vx, vy, life, size, color, gravity, shape) {
    var p = particles.acquire();
    if (!p) return;
    p.x = x; p.y = y; p.vx = vx; p.vy = vy;
    p.life = life; p.maxLife = life;
    p.size = size; p.color = color; p.gravity = gravity || 0;
    p.shape = shape || 0;
    p.rot = Math.random() * Math.PI * 2;
    p.vr = (Math.random() - 0.5) * 10;
  }

  function burst(x, y, count, colors, speed, life, size, gravity, shape) {
    for (var i = 0; i < count; i++) {
      var angle = Math.random() * Math.PI * 2;
      var v = speed * (0.35 + Math.random() * 0.85);
      spawnParticle(
        x, y,
        Math.cos(angle) * v, Math.sin(angle) * v - speed * 0.25,
        life * (0.6 + Math.random() * 0.7),
        size * (0.6 + Math.random() * 0.8),
        colors[i % colors.length],
        gravity, shape
      );
    }
  }

  function floatText(x, y, text, color, size) {
    var f = floaters.acquire();
    if (!f) return;
    f.x = x; f.y = y; f.vy = -52;
    f.life = 0.95; f.maxLife = 0.95;
    f.text = text; f.color = color || '#ffffff'; f.size = size || 21;
  }

  function unitRadius(u) { return S.unitRadiusFor(u.merges, u.champion); }

  function spawnUnit(x, y, waveId, power) {
    var u = units.acquire();
    if (!u) return null;
    u.x = x; u.y = y; u.prevY = y; u.vx = 0;
    u.waveId = waveId;
    u.power = power;
    u.champion = false;
    u.merges = 0;
    u.speed = UNIT_SPEED;
    u.trailTimer = 0;
    u.age = 0;
    u.pop = 1; /* 등장 스쿼시 */
    u.spin = Math.random() * Math.PI * 2;
    u.wobbleSeed = Math.random() * Math.PI * 2;
    var wave = waves[waveId];
    if (wave) wave.alive++;
    return u;
  }

  function killUnit(u) {
    var wave = waves[u.waveId];
    if (wave) {
      wave.alive--;
      if (wave.alive <= 0) delete waves[u.waveId];
    }
    units.release(u);
  }

  function mergeInto(target, amount, extraMerges) {
    target.power += amount;
    target.merges += 1 + (extraMerges || 0);
    target.pop = 1;
    burst(target.x, target.y, 6, ['#ffd94d', '#fff3b0', '#ffb703'], 95, 0.35, 4, 120, 1);
    sfx('merge');
    analytics.track('unit_merge', {});
  }

  function mergeWeakestPair() {
    var pair = S.pickWeakestPair(units.items);
    if (!pair) return false;
    var survivor = pair[0];
    var absorbed = pair[1];
    var amount = absorbed.power;
    var extra = absorbed.merges;
    burst(absorbed.x, absorbed.y, 5, ['#ffd94d', '#ffffff'], 80, 0.3, 3.5, 100, 1);
    killUnit(absorbed);
    mergeInto(survivor, amount, extra);
    return true;
  }

  function spawnUnitWithMerge(x, y, waveId, power) {
    var u = spawnUnit(x, y, waveId, power);
    if (u) return u;
    var target = S.pickMergeTarget(units.items, waveId);
    if (target) {
      mergeInto(target, power, 0);
      return target;
    }
    if (mergeWeakestPair()) {
      u = spawnUnit(x, y, waveId, power);
      if (u) return u;
    }
    var fallback = null;
    for (var i = 0; i < units.items.length; i++) {
      var cand = units.items[i];
      if (cand.active && !cand.champion && (!fallback || cand.power > fallback.power)) {
        fallback = cand;
      }
    }
    if (fallback) mergeInto(fallback, power, 0);
    return fallback;
  }

  function fireVolley(fromX, count, damage) {
    var waveId = nextWaveId++;
    waves[waveId] = { anchorX: fromX, gateMask: 0, damage: damage, alive: 0 };
    for (var i = 0; i < count; i++) {
      var offset = (i - (count - 1) / 2) * 19;
      var spawnX = S.clamp(fromX + offset, 22, W - 22);
      spawnUnitWithMerge(spawnX, CANNON_Y - 52, waveId, damage);
    }
    if (waves[waveId] && waves[waveId].alive <= 0) delete waves[waveId];
    recoil = 1;
    muzzle = 0.09;
    /* 머즐 플래시 파티클 + 연기 */
    burst(fromX, CANNON_Y - 62, 4, ['#fff3b0', '#ffd94d'], 60, 0.18, 5, 0, 1);
    for (var s = 0; s < 3; s++) {
      spawnParticle(fromX + (Math.random() - 0.5) * 16, CANNON_Y - 66,
        (Math.random() - 0.5) * 24, -34 - Math.random() * 22,
        0.55 + Math.random() * 0.3, 7 + Math.random() * 5, '#ffffff', -30, 3);
    }
    sfx('shoot');
  }

  function spawnChampion() {
    var power = S.championPowerForStage(stage);
    var waveId = nextWaveId++;
    waves[waveId] = {
      anchorX: cannonX,
      gateMask: (1 << stage.rows.length) - 1,
      damage: power,
      alive: 0
    };
    var u = spawnUnit(cannonX, CANNON_Y - 84, waveId, power);
    if (!u && mergeWeakestPair()) {
      u = spawnUnit(cannonX, CANNON_Y - 84, waveId, power);
    }
    if (!u) {
      delete waves[waveId];
      return false;
    }
    u.champion = true;
    u.speed = CHAMPION_SPEED;
    championBanner = 1.8;
    screenShake = Math.max(screenShake, 0.55);
    burst(u.x, u.y, 30, ['#ffd94d', '#ffb703', '#ffffff', '#fff3b0'], 200, 0.75, 5, 160, 1);
    floatText(u.x, u.y - 58, '👑 챔피언!', '#ffe066', 26);
    sfx('champion');
    buzz([40, 60, 40]);
    analytics.track('champion_spawn', { stageId: stage.id, power: power });
    return true;
  }

  function feedChampionGauge(chosenGate) {
    if (!CHAMPION_ENABLED || championSpawned || state !== 'playing') return;
    var delta = S.championGaugeDelta(stage.rows.length, S.isGoodGate(chosenGate));
    var result = S.applyChampionGauge(championGauge, delta, championSpawned);
    championGauge = result.gauge;
    if (result.shouldSpawn && spawnChampion()) {
      championSpawned = true;
      championGauge = S.CHAMPION_GAUGE_MAX;
    }
  }

  /* ---------------- 게이트 ---------------- */
  function waveUnits(waveId) {
    var list = [];
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (u.active && u.waveId === waveId) list.push(u);
    }
    return list;
  }

  function triggerGateRow(rowIndex, row, wave, triggerUnit) {
    var chosen = S.chooseGate(row, wave.anchorX, elapsed);
    var members = waveUnits(triggerUnit.waveId);
    var before = members.length;
    var after = S.applyGateToCount(before, chosen);
    gateFlash[rowIndex] = 0.35;
    gatePop[rowIndex] = 0.28;
    var good = S.isGoodGate(chosen);
    var level = chosen.kind === 'mul' ? chosen.value : 1;

    if (after > before) {
      var toSpawn = after - before;
      for (var i = 0; i < toSpawn; i++) {
        var spread = ((i * 37) % 45) - 22;
        spawnUnitWithMerge(
          S.clamp(triggerUnit.x + spread, 22, W - 22),
          row.y - 20,
          triggerUnit.waveId,
          wave.damage
        );
      }
      burst(triggerUnit.x, row.y - 12, 12 + level * 3,
        ['#8affc1', '#ffd94d', '#ffffff'], 130 + level * 22, 0.5, 4.5, 170, 1);
      floatText(triggerUnit.x, row.y - 40, '+' + toSpawn, '#2bff88', 22 + level * 2);
      if (chosen.kind === 'mul' && chosen.value >= 5) {
        hitStop = Math.max(hitStop, 0.07);
        screenShake = Math.max(screenShake, 0.4);
        floatText(W / 2, row.y - 74, '×5 대박!', '#ffe066', 32);
        buzz([30, 40, 30]);
      } else if (good) {
        buzz(12);
      }
      sfx('gateGood', level);
      sfx('pop');
    } else if (after < before) {
      var toRemove = before - after;
      members = members.filter(function (m) { return !m.champion; });
      members.sort(function (a, b) { return b.y - a.y; });
      for (var j = 0; j < toRemove && j < members.length; j++) {
        burst(members[j].x, members[j].y, 6, ['#ff8fa3', '#cdb4db'], 90, 0.4, 4, 200, 0);
        killUnit(members[j]);
      }
      floatText(triggerUnit.x, row.y - 40, '-' + toRemove, '#ff5c7a', 22);
      buzz(25);
      sfx('gateBad');
    } else {
      floatText(triggerUnit.x, row.y - 40, chosen.label, good ? '#2bff88' : '#ff5c7a', 20);
      sfx(good ? 'gateGood' : 'gateBad', level);
    }
    feedChampionGauge(chosen);
  }

  function checkGateCrossings(u) {
    if (u.champion) return;
    var wave = waves[u.waveId];
    if (!wave) return;
    for (var r = 0; r < stage.rows.length; r++) {
      var row = stage.rows[r];
      if (wave.gateMask & (1 << r)) continue;
      if (u.prevY > row.y && u.y <= row.y) {
        wave.gateMask |= (1 << r);
        triggerGateRow(r, row, wave, u);
        return;
      }
    }
  }

  /* ---------------- 게임 진행 ---------------- */
  function emitHud() {
    if (callbacks.onHud) {
      callbacks.onHud({
        stageId: stage.id,
        timeLeft: Math.max(0, timeLeft),
        baseHp: Math.max(0, baseHp),
        baseMaxHp: stage.baseHp,
        championGauge: championGauge,
        championSpawned: championSpawned,
        activeUnits: units.activeCount,
        state: state
      });
    }
  }

  function win() {
    state = 'won';
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (u.active) burst(u.x, u.y, 3, ['#ffd94d', '#fff3b0'], 80, 0.45, 4, 140, 2);
    }
    units.releaseAll();
    waves = {};
    burst(W / 2, (BASE_TOP + BASE_BOTTOM) / 2, 70,
      ['#ffd94d', '#ff8a5c', '#8affc1', '#ffffff', '#ff5c7a'], 280, 1.15, 6, 320, 1);
    burst(W / 2 - 90, BASE_BOTTOM - 20, 32, ['#ffd94d', '#ffffff'], 210, 0.9, 5, 300, 2);
    burst(W / 2 + 90, BASE_BOTTOM - 20, 32, ['#ffd94d', '#ffffff'], 210, 0.9, 5, 300, 2);
    screenShake = 1;
    hitStop = Math.max(hitStop, 0.09);
    winShower = 2.4; /* 코인 샤워 */
    showerTimer = 0;
    sfx('boom');
    sfx('win');
    buzz([50, 70, 50, 70, 120]);
    emitHud();
    if (callbacks.onWin) {
      callbacks.onWin({ stageId: stage.id, timeLeft: Math.max(0, timeLeft) });
    }
  }

  function lose() {
    state = 'lost';
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (u.active) burst(u.x, u.y, 3, ['#cdb4db', '#ffffff'], 70, 0.4, 4, 160, 0);
    }
    units.releaseAll();
    waves = {};
    sfx('lose');
    buzz(80);
    emitHud();
    if (callbacks.onLose) callbacks.onLose({ stageId: stage.id });
  }

  /* 유닛 이동·게이트·벽·기지 판정. 데모에서는 기지 피해를 입히지 않는다. */
  function moveUnits(dt) {
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (!u.active) continue;
      u.prevY = u.y;
      u.age += dt;
      u.pop = Math.max(0, u.pop - dt * 5);
      u.y -= u.speed * dt;
      if (u.champion) {
        u.trailTimer -= dt;
        if (u.trailTimer <= 0) {
          u.trailTimer = 0.07;
          spawnParticle(u.x + (Math.random() - 0.5) * 48, u.y + 32,
            (Math.random() - 0.5) * 20, 52, 0.55, 4.5, '#ffd94d', 0, 1);
        }
      }
      u.x += u.vx * dt;
      u.spin += dt * 7;

      checkGateCrossings(u);
      if (!u.active) continue;

      /* 차단벽 (스테이지 2 기믹): 부딪힌 유닛은 벽에 피해를 주고 사라진다 */
      if (!demo && stage.wall && wallHp > 0 && !u.champion &&
          u.prevY - unitRadius(u) > stage.wall.y && u.y - unitRadius(u) <= stage.wall.y) {
        wallHp -= u.power;
        wallFlash = 0.18;
        baseShake = Math.min(1, baseShake + 0.12);
        burst(u.x, stage.wall.y, 6, ['#ced4da', '#ffd94d', '#ffffff'], 110, 0.4, 4, 220, 0);
        floatText(u.x, stage.wall.y - 18, '-' + u.power, '#ffffff', 15);
        sfx('hit');
        killUnit(u);
        if (wallHp <= 0) {
          wallHp = 0;
          burst(W / 2, stage.wall.y, 46, ['#ced4da', '#868e96', '#ffd94d'], 240, 0.8, 6, 320, 0);
          floatText(W / 2, stage.wall.y - 34, '🧱 차단벽 파괴!', '#ffe066', 26);
          screenShake = Math.max(screenShake, 0.6);
          hitStop = Math.max(hitStop, 0.06);
          sfx('boom');
          buzz([40, 50, 40]);
          analytics.track('wall_break', { stageId: stage.id });
        }
        continue;
      }

      if (u.y - unitRadius(u) <= BASE_BOTTOM && u.x >= BASE_LEFT - 6 && u.x <= BASE_RIGHT + 6) {
        if (demo) {
          burst(u.x, BASE_BOTTOM, 6, ['#ffd94d', '#fff3b0'], 110, 0.4, 4, 180, 2);
          killUnit(u);
          continue;
        }
        baseHp -= u.power;
        baseFlash = 0.14;
        baseShake = Math.min(1, baseShake + (u.champion ? 1 : 0.35));
        if (u.champion) {
          screenShake = 1;
          hitStop = Math.max(hitStop, 0.08);
          floatText(u.x, BASE_BOTTOM + 44, '-' + u.power + ' 💥', '#ffe066', 30);
          sfx('boom');
          buzz([60, 60, 60]);
        } else if (u.power >= 6) {
          floatText(u.x, BASE_BOTTOM + 40, '-' + u.power, '#ffffff', 18);
        }
        burst(u.x, BASE_BOTTOM, u.champion ? 36 : 5,
          ['#ffd94d', '#fff3b0', '#ff8a5c'], u.champion ? 240 : 115,
          u.champion ? 0.8 : 0.4, u.champion ? 6 : 4, 230, u.champion ? 1 : 2);
        sfx('hit');
        killUnit(u);
        if (baseHp <= 0) { win(); return true; }
        continue;
      }
      if (u.y < -30 || u.x < -30 || u.x > W + 30) {
        killUnit(u);
      }
    }
    return false;
  }

  function update(dt) {
    for (var c = 0; c < clouds.length; c++) {
      clouds[c].x += clouds[c].speed * dt;
      if (clouds[c].x > W + 60) clouds[c].x = -60;
    }
    for (var p = 0; p < particles.items.length; p++) {
      var pt = particles.items[p];
      if (!pt.active) continue;
      pt.life -= dt;
      if (pt.life <= 0) { particles.release(pt); continue; }
      pt.vy += pt.gravity * dt;
      if (pt.shape === 3) { pt.vx *= (1 - dt * 1.6); pt.size += dt * 9; } /* 연기 확산 */
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.rot += pt.vr * dt;
    }
    for (var fi = 0; fi < floaters.items.length; fi++) {
      var fl = floaters.items[fi];
      if (!fl.active) continue;
      fl.life -= dt;
      if (fl.life <= 0) { floaters.release(fl); continue; }
      fl.y += fl.vy * dt;
      fl.vy *= (1 - dt * 2.2);
    }
    for (var f in gateFlash) {
      gateFlash[f] -= dt;
      if (gateFlash[f] <= 0) delete gateFlash[f];
    }
    for (var g in gatePop) {
      gatePop[g] -= dt;
      if (gatePop[g] <= 0) delete gatePop[g];
    }
    championBanner = Math.max(0, championBanner - dt);
    reinforcementBanner = Math.max(0, reinforcementBanner - dt);
    comboTimer = Math.max(0, comboTimer - dt);
    recoil = Math.max(0, recoil - dt * 5.5);
    muzzle = Math.max(0, muzzle - dt);
    baseShake = Math.max(0, baseShake - dt * 5);
    baseFlash = Math.max(0, baseFlash - dt);
    wallFlash = Math.max(0, wallFlash - dt);
    screenShake = Math.max(0, screenShake - dt * 3.2);
    /* HP 지연 바가 실제 HP를 천천히 따라간다 */
    if (displayHp > baseHp) displayHp = Math.max(baseHp, displayHp - dt * stage.baseHp * 0.55);
    else displayHp = baseHp;

    /* 클리어 코인 샤워 */
    if (winShower > 0) {
      winShower -= dt;
      showerTimer -= dt;
      if (showerTimer <= 0) {
        showerTimer = 0.09;
        spawnParticle(20 + Math.random() * (W - 40), -14,
          (Math.random() - 0.5) * 30, 60 + Math.random() * 70,
          1.5, 7 + Math.random() * 5, '#ffd94d', 260, 2);
      }
    }

    if (state === 'menu' && demo) {
      /* 라이브 데모: 대포가 좋은 게이트 쪽으로 스스로 움직이며 쏜다 */
      elapsed += dt;
      var row0 = stage.rows[0];
      var divider = S.dividerXAt(row0, elapsed);
      var goodLeft = S.isGoodGate(row0.left) &&
        S.applyGateToCount(3, row0.left) >= S.applyGateToCount(3, row0.right);
      var aim = goodLeft ? divider - 62 : divider + 62;
      cannonTargetX = S.clamp(aim + Math.sin(elapsed * 0.9) * 16, CANNON_MIN_X, CANNON_MAX_X);
      cannonX += (cannonTargetX - cannonX) * Math.min(1, dt * 3.2);
      demoFireTimer -= dt;
      if (demoFireTimer <= 0) {
        demoFireTimer = 0.85;
        fireVolley(cannonX, 2, 1);
      }
      moveUnits(dt);
      return;
    }

    if (state !== 'playing') return;

    elapsed += dt;
    timeLeft -= dt;

    if (keysDown.ArrowLeft || keysDown.a) cannonTargetX -= 420 * dt;
    if (keysDown.ArrowRight || keysDown.d) cannonTargetX += 420 * dt;
    cannonTargetX = S.clamp(cannonTargetX, CANNON_MIN_X, CANNON_MAX_X);
    cannonX += (cannonTargetX - cannonX) * Math.min(1, dt * 18);

    /* 증원 웨이브 (스테이지 1 기믹) */
    if (stage.reinforcement && !reinforcementDone &&
        elapsed >= stage.reinforcement.atSec && timeLeft > 0) {
      reinforcementDone = true;
      reinforcementBanner = 1.8;
      fireVolley(cannonX, stage.reinforcement.count, stats.damage);
      floatText(cannonX, CANNON_Y - 110, '🚀 증원 웨이브!', '#8affc1', 26);
      sfx('champion');
      buzz([30, 40, 30]);
      analytics.track('reinforcement', { stageId: stage.id });
    }

    if (timeLeft > 0) {
      fireTimer += dt * 1000;
      var interval = stats.fireIntervalMs;
      var guard = 0;
      while (fireTimer >= interval && guard < 4) {
        fireTimer -= interval;
        fireVolley(cannonX, stats.volleySize, stats.damage);
        guard++;
      }
      if (fireTimer >= interval) fireTimer = 0;
    }

    if (moveUnits(dt)) return; /* 승리로 전이됨 */

    if (timeLeft <= 0 && units.activeCount === 0 && baseHp > 0) {
      lose();
      return;
    }
    emitHud();
  }

  /* ---------------- 그리기 ---------------- */
  function roundRect(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawBackground() {
    var grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, '#6fd3ff');
    grad.addColorStop(0.45, '#aee7ff');
    grad.addColorStop(0.8, '#d8f6ff');
    grad.addColorStop(1, '#fff3d6');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    /* 태양 + 후광 */
    var sunGrad = ctx.createRadialGradient(W - 52, 52, 4, W - 52, 52, 52);
    sunGrad.addColorStop(0, 'rgba(255,236,150,0.95)');
    sunGrad.addColorStop(0.45, 'rgba(255,224,102,0.55)');
    sunGrad.addColorStop(1, 'rgba(255,224,102,0)');
    ctx.fillStyle = sunGrad;
    ctx.beginPath();
    ctx.arc(W - 52, 52, 52, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffe066';
    ctx.beginPath();
    ctx.arc(W - 52, 52, 25, 0, Math.PI * 2);
    ctx.fill();

    /* 먼 산 (시차 배경) */
    ctx.fillStyle = 'rgba(120,180,230,0.5)';
    ctx.beginPath();
    ctx.moveTo(0, 300);
    ctx.lineTo(70, 190); ctx.lineTo(140, 300);
    ctx.lineTo(220, 205); ctx.lineTo(300, 300);
    ctx.lineTo(360, 225); ctx.lineTo(W, 300);
    ctx.lineTo(W, H); ctx.lineTo(0, H);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(140,220,170,0.55)';
    ctx.beginPath();
    ctx.moveTo(0, 430);
    ctx.quadraticCurveTo(100, 350, 210, 425);
    ctx.quadraticCurveTo(310, 490, W, 415);
    ctx.lineTo(W, H); ctx.lineTo(0, H);
    ctx.closePath();
    ctx.fill();

    /* 구름 */
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    clouds.forEach(function (cloud) {
      var s = cloud.scale;
      ctx.beginPath();
      ctx.ellipse(cloud.x, cloud.y, 34 * s, 15 * s, 0, 0, Math.PI * 2);
      ctx.ellipse(cloud.x - 22 * s, cloud.y + 4 * s, 22 * s, 11 * s, 0, 0, Math.PI * 2);
      ctx.ellipse(cloud.x + 24 * s, cloud.y + 4 * s, 24 * s, 12 * s, 0, 0, Math.PI * 2);
      ctx.fill();
    });

    drawTrack();
  }

  /* 원근 트랙: 아래는 넓고 위(기지 쪽)는 좁은 사다리꼴 + 수렴 줄무늬 */
  function trackEdgeX(y, side) {
    var t = S.clamp((H - y) / (H - BASE_BOTTOM), 0, 1); /* 0 아래, 1 위 */
    var half = 186 - 62 * t;
    return W / 2 + side * half;
  }

  function drawTrack() {
    var topY = BASE_BOTTOM - 6;
    /* 잔디 */
    var grass = ctx.createLinearGradient(0, topY, 0, H);
    grass.addColorStop(0, '#7ed957');
    grass.addColorStop(1, '#4caf50');
    ctx.fillStyle = grass;
    ctx.fillRect(0, H - 64, W, 64);

    /* 트랙 본체 */
    var trackGrad = ctx.createLinearGradient(0, topY, 0, H);
    trackGrad.addColorStop(0, '#ffe9b8');
    trackGrad.addColorStop(0.5, '#ffd98a');
    trackGrad.addColorStop(1, '#f7bd55');
    ctx.fillStyle = trackGrad;
    ctx.beginPath();
    ctx.moveTo(trackEdgeX(H, -1), H);
    ctx.lineTo(trackEdgeX(topY, -1), topY);
    ctx.lineTo(trackEdgeX(topY, 1), topY);
    ctx.lineTo(trackEdgeX(H, 1), H);
    ctx.closePath();
    ctx.fill();

    /* 가로 줄무늬: 위로 갈수록 촘촘하게 (원근), 천천히 아래로 흐름 */
    ctx.save();
    ctx.clip();
    var flow = (elapsed * 26) % 46;
    for (var i = 0; i < 16; i++) {
      var yy = H - i * 46 + flow;
      if (yy < topY) continue;
      var t = S.clamp((H - yy) / (H - BASE_BOTTOM), 0, 1);
      ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.16)' : 'rgba(180,110,20,0.10)';
      ctx.fillRect(0, yy, W, 23 * (1 - 0.45 * t));
    }
    /* 중앙 수렴선 */
    ctx.strokeStyle = 'rgba(255,255,255,0.4)';
    ctx.lineWidth = 3;
    ctx.setLineDash([14, 18]);
    ctx.beginPath();
    ctx.moveTo(W / 2, H);
    ctx.lineTo(W / 2, topY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    /* 양쪽 레일 (발광) */
    [-1, 1].forEach(function (side) {
      ctx.strokeStyle = 'rgba(255,120,60,0.85)';
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(trackEdgeX(H, side), H);
      ctx.lineTo(trackEdgeX(topY, side), topY);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,220,150,0.95)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(trackEdgeX(H, side), H);
      ctx.lineTo(trackEdgeX(topY, side), topY);
      ctx.stroke();
    });

    /* 대포 레일 */
    ctx.fillStyle = 'rgba(90,60,30,0.35)';
    ctx.beginPath();
    ctx.ellipse(W / 2, CANNON_Y + 40, 178, 15, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e8dcc0';
    roundRect(18, CANNON_Y + 28, W - 36, 15, 7);
    ctx.fill();
    ctx.fillStyle = '#bfa67f';
    for (var x = 34; x < W - 20; x += 26) {
      ctx.fillRect(x, CANNON_Y + 31, 4, 9);
    }
  }

  function drawBase() {
    var shakeX = baseShake > 0 ? (Math.random() - 0.5) * 7 * baseShake : 0;
    var destroyed = state === 'won';
    var hpRatio = S.clamp(baseHp / stage.baseHp, 0, 1);

    /* 접지 그림자 */
    ctx.fillStyle = 'rgba(60,40,20,0.22)';
    ctx.beginPath();
    ctx.ellipse(W / 2 + shakeX, BASE_BOTTOM + 6, 172, 13, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.translate(shakeX, 0);

    if (destroyed) {
      ctx.fillStyle = '#9b8ea6';
      ctx.beginPath();
      ctx.moveTo(BASE_LEFT, BASE_BOTTOM);
      ctx.lineTo(BASE_LEFT + 50, BASE_BOTTOM - 26);
      ctx.lineTo(BASE_LEFT + 110, BASE_BOTTOM - 12);
      ctx.lineTo(W / 2, BASE_BOTTOM - 34);
      ctx.lineTo(BASE_RIGHT - 110, BASE_BOTTOM - 14);
      ctx.lineTo(BASE_RIGHT - 50, BASE_BOTTOM - 28);
      ctx.lineTo(BASE_RIGHT, BASE_BOTTOM);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(60,40,70,0.5)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
      return;
    }

    /* 성벽 본체 (입체: 위 밝게, 아래 어둡게) */
    var wallGrad = ctx.createLinearGradient(0, BASE_TOP, 0, BASE_BOTTOM);
    wallGrad.addColorStop(0, stage.baseColor);
    wallGrad.addColorStop(1, 'rgba(70,40,90,0.55)');
    ctx.fillStyle = stage.baseColor;
    roundRect(BASE_LEFT, BASE_TOP + 22, BASE_RIGHT - BASE_LEFT, BASE_BOTTOM - BASE_TOP - 22, 12);
    ctx.fill();
    ctx.fillStyle = wallGrad;
    roundRect(BASE_LEFT, BASE_TOP + 22, BASE_RIGHT - BASE_LEFT, BASE_BOTTOM - BASE_TOP - 22, 12);
    ctx.fill();
    ctx.strokeStyle = 'rgba(67,48,79,0.55)';
    ctx.lineWidth = 3;
    ctx.stroke();
    /* 벽돌 줄 */
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 2;
    for (var by = BASE_TOP + 48; by < BASE_BOTTOM - 8; by += 18) {
      ctx.beginPath();
      ctx.moveTo(BASE_LEFT + 8, by);
      ctx.lineTo(BASE_RIGHT - 8, by);
      ctx.stroke();
    }
    /* 망루 */
    [BASE_LEFT + 6, W / 2 - 26, BASE_RIGHT - 58].forEach(function (tx) {
      var tg = ctx.createLinearGradient(tx, 0, tx + 52, 0);
      tg.addColorStop(0, stage.baseColor);
      tg.addColorStop(1, 'rgba(70,40,90,0.45)');
      ctx.fillStyle = stage.baseColor;
      roundRect(tx, BASE_TOP, 52, 54, 10);
      ctx.fill();
      ctx.fillStyle = tg;
      roundRect(tx, BASE_TOP, 52, 54, 10);
      ctx.fill();
      ctx.strokeStyle = 'rgba(67,48,79,0.55)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.fillStyle = 'rgba(0,0,0,0.2)';
      for (var i = 0; i < 3; i++) ctx.fillRect(tx + 4 + i * 17, BASE_TOP - 2, 10, 12);
      /* 광택 */
      ctx.fillStyle = 'rgba(255,255,255,0.28)';
      roundRect(tx + 6, BASE_TOP + 6, 9, 40, 4);
      ctx.fill();
    });
    /* 문과 창문 */
    ctx.fillStyle = '#4a3658';
    roundRect(W / 2 - 24, BASE_BOTTOM - 44, 48, 44, 20);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,217,77,0.8)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = '#fff3b0';
    [BASE_LEFT + 24, BASE_RIGHT - 38].forEach(function (wx) {
      roundRect(wx, BASE_TOP + 44, 14, 20, 6);
      ctx.fill();
      ctx.strokeStyle = 'rgba(67,48,79,0.5)';
      ctx.lineWidth = 2;
      ctx.stroke();
    });
    /* 깃발 (펄럭임) */
    var wave = Math.sin(elapsed * 6) * 3;
    ctx.strokeStyle = '#5b4a68';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(W / 2, BASE_TOP - 2);
    ctx.lineTo(W / 2, BASE_TOP - 32);
    ctx.stroke();
    ctx.fillStyle = '#ff5c7a';
    ctx.beginPath();
    ctx.moveTo(W / 2, BASE_TOP - 32);
    ctx.quadraticCurveTo(W / 2 + 14, BASE_TOP - 28 + wave, W / 2 + 28, BASE_TOP - 24 + wave);
    ctx.quadraticCurveTo(W / 2 + 14, BASE_TOP - 19 + wave, W / 2, BASE_TOP - 15);
    ctx.closePath();
    ctx.fill();

    /* 균열: HP 단계별로 늘어난다 */
    ctx.strokeStyle = 'rgba(50,32,60,0.65)';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    var cracks = [
      [0.78, [[-70, 34], [-58, 54], [-74, 74], [-62, 86]]],
      [0.55, [[84, 30], [70, 52], [88, 74], [76, 88]]],
      [0.35, [[-118, 40], [-104, 62], [-120, 82]]],
      [0.18, [[122, 44], [108, 64], [124, 84], [112, 92]]]
    ];
    cracks.forEach(function (crack) {
      if (hpRatio >= crack[0]) return;
      ctx.beginPath();
      crack[1].forEach(function (pt, idx) {
        var cx = W / 2 + pt[0];
        var cy = BASE_TOP + pt[1];
        if (idx === 0) ctx.moveTo(cx, cy); else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    });

    /* 피격 흰 플래시 */
    if (baseFlash > 0) {
      ctx.globalAlpha = Math.min(0.75, baseFlash * 4.5);
      ctx.fillStyle = '#ffffff';
      roundRect(BASE_LEFT, BASE_TOP, BASE_RIGHT - BASE_LEFT, BASE_BOTTOM - BASE_TOP, 12);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.restore();

    /* HP 바 (지연 바 + 광택) */
    var barW = 244;
    var barX = (W - barW) / 2;
    var barY = BASE_BOTTOM + 12;
    var lagRatio = S.clamp(displayHp / stage.baseHp, 0, 1);
    ctx.fillStyle = 'rgba(67,48,79,0.85)';
    roundRect(barX - 4, barY - 4, barW + 8, 24, 12);
    ctx.fill();
    ctx.fillStyle = '#e8dff2';
    roundRect(barX, barY, barW, 16, 8);
    ctx.fill();
    if (lagRatio > hpRatio) {
      ctx.fillStyle = '#ffffff';
      roundRect(barX, barY, Math.max(16, barW * lagRatio), 16, 8);
      ctx.fill();
    }
    if (hpRatio > 0) {
      var hpGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      if (hpRatio > 0.35) { hpGrad.addColorStop(0, '#69db7c'); hpGrad.addColorStop(1, '#2fbf71'); }
      else { hpGrad.addColorStop(0, '#ff8787'); hpGrad.addColorStop(1, '#ff5c7a'); }
      ctx.fillStyle = hpGrad;
      roundRect(barX, barY, Math.max(16, barW * hpRatio), 16, 8);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      roundRect(barX + 3, barY + 2, Math.max(10, barW * hpRatio - 6), 6, 3);
      ctx.fill();
    }
    ctx.fillStyle = '#43304f';
    ctx.font = '900 11.5px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('적 기지 HP ' + Math.max(0, Math.ceil(baseHp)) + ' / ' + stage.baseHp, W / 2, barY + 8.5);
    drawChampionGauge(barX, barY + 26, barW);
  }

  function drawChampionGauge(barX, barY, barW) {
    if (!CHAMPION_ENABLED) return;
    var ratio = S.clamp(championGauge / S.CHAMPION_GAUGE_MAX, 0, 1);
    ctx.fillStyle = 'rgba(67,48,79,0.7)';
    roundRect(barX - 4, barY - 3, barW + 8, 20, 10);
    ctx.fill();
    ctx.fillStyle = '#f3e5c3';
    roundRect(barX, barY, barW, 13, 6);
    ctx.fill();
    if (ratio > 0) {
      var grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      grad.addColorStop(0, '#ffd94d');
      grad.addColorStop(1, '#ff922b');
      ctx.fillStyle = grad;
      roundRect(barX, barY, Math.max(13, barW * ratio), 13, 6);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      roundRect(barX + 3, barY + 2, Math.max(8, barW * ratio - 6), 5, 2);
      ctx.fill();
    }
    ctx.fillStyle = '#7a5200';
    ctx.font = '900 10.5px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      championSpawned ? '👑 챔피언 출격 완료' : '👑 챔피언 게이지 ' + Math.floor(championGauge) + '%',
      W / 2, barY + 7);
  }

  function drawWall() {
    if (!stage.wall || wallHp <= 0 || state === 'menu') return;
    var y = stage.wall.y;
    var ratio = S.clamp(wallHp / Math.max(1, wallMaxHp), 0, 1);
    var x0 = trackEdgeX(y, -1) + 4;
    var x1 = trackEdgeX(y, 1) - 4;
    /* 그림자 */
    ctx.fillStyle = 'rgba(60,40,20,0.25)';
    ctx.beginPath();
    ctx.ellipse(W / 2, y + 22, (x1 - x0) / 2, 9, 0, 0, Math.PI * 2);
    ctx.fill();
    /* 벽돌 벽 */
    var wg = ctx.createLinearGradient(0, y - 20, 0, y + 20);
    wg.addColorStop(0, wallFlash > 0 ? '#ffffff' : '#adb5bd');
    wg.addColorStop(1, '#6c757d');
    ctx.fillStyle = wg;
    roundRect(x0, y - 20, x1 - x0, 40, 8);
    ctx.fill();
    ctx.strokeStyle = 'rgba(52,58,64,0.8)';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(52,58,64,0.45)';
    ctx.lineWidth = 2;
    for (var bx = x0 + 34; bx < x1 - 6; bx += 34) {
      ctx.beginPath();
      ctx.moveTo(bx, y - 18);
      ctx.lineTo(bx, y + 18);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(x0 + 6, y);
    ctx.lineTo(x1 - 6, y);
    ctx.stroke();
    /* 균열 */
    if (ratio < 0.6) {
      ctx.strokeStyle = 'rgba(33,37,41,0.7)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(W / 2 - 60, y - 16);
      ctx.lineTo(W / 2 - 46, y);
      ctx.lineTo(W / 2 - 62, y + 16);
      ctx.stroke();
    }
    if (ratio < 0.3) {
      ctx.beginPath();
      ctx.moveTo(W / 2 + 70, y - 16);
      ctx.lineTo(W / 2 + 56, y + 2);
      ctx.lineTo(W / 2 + 74, y + 16);
      ctx.stroke();
    }
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 15px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 3;
    ctx.fillText('🧱 차단벽 ' + Math.ceil(wallHp), W / 2, y + 1);
    ctx.shadowBlur = 0;
  }

  function drawGatePanel(x, w, y, g, flash, popScale) {
    var good = S.isGoodGate(g);
    var big = g.kind === 'mul' && g.value >= 5;
    var cx = x + w / 2;
    var pw = Math.max(12, w) * popScale;
    var ph = 54 * popScale;
    var px = cx - pw / 2;
    var py = y - ph / 2;
    var pulse = 0.5 + 0.5 * Math.sin(elapsed * 4 + (good ? 0 : 2));

    /* 발광 후광 */
    ctx.globalAlpha = (flash ? 0.55 : 0.22 + pulse * 0.14) * (big ? 1.5 : 1);
    ctx.fillStyle = good ? (big ? '#ffd94d' : '#51cf66') : '#ff5c7a';
    roundRect(px - 7, py - 7, pw + 14, ph + 14, 20);
    ctx.fill();
    ctx.globalAlpha = 1;

    /* 입체 옆면 (아래쪽 두께) */
    ctx.fillStyle = good ? 'rgba(20,110,60,0.85)' : 'rgba(140,30,55,0.85)';
    roundRect(px, py + 7, pw, ph, 15);
    ctx.fill();

    /* 본체 */
    var grad = ctx.createLinearGradient(0, py, 0, py + ph);
    if (good && big) {
      grad.addColorStop(0, flash ? '#ffe066' : 'rgba(255,201,61,0.92)');
      grad.addColorStop(1, flash ? '#ff922b' : 'rgba(255,146,43,0.82)');
    } else if (good) {
      grad.addColorStop(0, flash ? 'rgba(105,219,124,0.98)' : 'rgba(81,207,102,0.82)');
      grad.addColorStop(1, flash ? 'rgba(32,201,151,0.98)' : 'rgba(32,201,151,0.66)');
    } else {
      grad.addColorStop(0, flash ? 'rgba(255,135,160,0.98)' : 'rgba(255,92,122,0.82)');
      grad.addColorStop(1, flash ? 'rgba(250,82,82,0.98)' : 'rgba(250,82,82,0.66)');
    }
    ctx.fillStyle = grad;
    roundRect(px, py, pw, ph, 15);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = big ? 4 : 3;
    ctx.stroke();
    /* 광택 */
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    roundRect(px + 6, py + 5, Math.max(8, pw - 12), 13, 7);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = '900 ' + Math.round((big ? 36 : 31) * popScale) + 'px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 2;
    ctx.fillText(g.label, cx, y + 1);
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
  }

  function drawGates() {
    stage.rows.forEach(function (row, idx) {
      var divider = S.dividerXAt(row, elapsed);
      var flash = !!gateFlash[idx];
      var pop = gatePop[idx] ? 1 + Math.sin((gatePop[idx] / 0.28) * Math.PI) * 0.14 : 1;
      drawGatePanel(S.GATE_LEFT_EDGE, divider - S.GATE_LEFT_EDGE - 3, row.y, row.left, flash, pop);
      drawGatePanel(divider + 3, S.GATE_RIGHT_EDGE - divider - 3, row.y, row.right, flash, pop);
      /* 경계 기둥 */
      ctx.fillStyle = '#ffffff';
      roundRect(divider - 3, row.y - 34, 6, 68, 3);
      ctx.fill();
      ctx.strokeStyle = 'rgba(67,48,79,0.35)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      var orb = ctx.createRadialGradient(divider - 2, row.y - 40, 1, divider, row.y - 38, 9);
      orb.addColorStop(0, '#fff3b0');
      orb.addColorStop(1, '#f5a623');
      ctx.fillStyle = orb;
      ctx.beginPath();
      ctx.arc(divider, row.y - 38, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#d98e04';
      ctx.stroke();
    });
  }

  function drawUnit(u) {
    var scale = pScale(u.y);
    var radius = unitRadius(u) * scale;
    var x = pX(u.x, u.y);
    var y = u.y;
    var wobble = Math.sin(elapsed * 6 + u.wobbleSeed) * (u.champion ? 0.8 : 1.5) * scale;

    /* 접지 그림자 */
    ctx.fillStyle = 'rgba(80,50,10,0.28)';
    ctx.beginPath();
    ctx.ellipse(x + wobble, y + radius * 1.12, radius * 0.92, radius * 0.3, 0, 0, Math.PI * 2);
    ctx.fill();

    if (u.champion) {
      var pulse = 1 + Math.sin(elapsed * 5) * 0.07;
      var halo = ctx.createRadialGradient(x, y, radius * 0.4, x, y, radius * 1.55 * pulse);
      halo.addColorStop(0, 'rgba(255,217,77,0.5)');
      halo.addColorStop(1, 'rgba(255,217,77,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(x + wobble, y, radius * 1.55 * pulse, 0, Math.PI * 2);
      ctx.fill();
    }

    /* 스쿼시&스트레치: 회전 + 등장 POP */
    var squashX = 0.74 + Math.abs(Math.cos(u.spin)) * 0.26;
    var popScale = 1 + Math.sin(Math.min(1, u.pop) * Math.PI) * 0.28;
    var stretchY = (2 - squashX) * 0.5 + 0.5;
    ctx.save();
    ctx.translate(x + wobble, y);
    ctx.scale(squashX * popScale, stretchY * popScale);

    /* 코인 몸통: 윤곽선 + 금 그라데이션 + 광택 */
    var grad = ctx.createRadialGradient(-radius * 0.32, -radius * 0.38, 2, 0, 0, radius + 2);
    grad.addColorStop(0, '#fff8d6');
    grad.addColorStop(0.45, u.champion ? '#ffc93d' : '#ffd94d');
    grad.addColorStop(0.85, u.champion ? '#f59f00' : '#f5a623');
    grad.addColorStop(1, u.champion ? '#e8890c' : '#e8890c');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = u.champion ? '#9a5200' : '#b96a00';
    ctx.lineWidth = u.champion ? 4.5 : 3;
    ctx.stroke();
    /* 안쪽 링 */
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, radius - 3.5, 0, Math.PI * 2);
    ctx.stroke();
    if (u.merges > 0 && !u.champion) {
      ctx.strokeStyle = 'rgba(154,82,0,0.65)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(0, 0, radius - 7, 0, Math.PI * 2);
      ctx.stroke();
    }
    /* 광택 하이라이트 */
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.beginPath();
    ctx.ellipse(-radius * 0.38, -radius * 0.46, radius * 0.3, radius * 0.16, -0.6, 0, Math.PI * 2);
    ctx.fill();

    /* ₿ + 귀여운 얼굴 */
    ctx.fillStyle = 'rgba(154,82,0,0.85)';
    ctx.font = '900 ' + Math.round(radius * 0.95) + 'px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('₿', 0, radius * 0.34);
    var eye = Math.max(1.4, radius * 0.13);
    ctx.fillStyle = '#6b4200';
    ctx.beginPath();
    ctx.arc(-radius * 0.34, -radius * 0.3, eye, 0, Math.PI * 2);
    ctx.arc(radius * 0.34, -radius * 0.3, eye, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(-radius * 0.34 + eye * 0.35, -radius * 0.3 - eye * 0.35, eye * 0.4, 0, Math.PI * 2);
    ctx.arc(radius * 0.34 + eye * 0.35, -radius * 0.3 - eye * 0.35, eye * 0.4, 0, Math.PI * 2);
    ctx.fill();
    /* 볼터치 */
    ctx.fillStyle = 'rgba(255,120,140,0.55)';
    ctx.beginPath();
    ctx.ellipse(-radius * 0.56, -radius * 0.08, radius * 0.17, radius * 0.1, 0, 0, Math.PI * 2);
    ctx.ellipse(radius * 0.56, -radius * 0.08, radius * 0.17, radius * 0.1, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (u.champion) {
      ctx.font = '30px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('👑', x + wobble, y - radius - 13);
      ctx.fillStyle = '#7a5200';
      ctx.font = '900 13px system-ui, sans-serif';
      ctx.fillText('챔피언 ×' + u.power, x, y + radius + 14);
    } else if (u.power > stats.damage && !demo) {
      ctx.fillStyle = '#43304f';
      ctx.font = '900 10.5px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('×' + u.power, x, y - radius - 7);
    }
  }

  function drawCannon() {
    var bob = Math.sin(elapsed * 2.4) * 1.5;
    var kick = recoil * 8;
    ctx.save();
    ctx.translate(cannonX, CANNON_Y + bob);
    /* 그림자 */
    ctx.fillStyle = 'rgba(80,50,10,0.3)';
    ctx.beginPath();
    ctx.ellipse(0, 38, 46, 10, 0, 0, Math.PI * 2);
    ctx.fill();
    /* 바퀴 */
    [-30, 30].forEach(function (wx) {
      ctx.fillStyle = '#43304f';
      ctx.beginPath();
      ctx.arc(wx, 32, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#2b1d33';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      var hub = ctx.createRadialGradient(wx - 2, 30, 1, wx, 32, 7);
      hub.addColorStop(0, '#fff3b0');
      hub.addColorStop(1, '#f5a623');
      ctx.fillStyle = hub;
      ctx.beginPath();
      ctx.arc(wx, 32, 6, 0, Math.PI * 2);
      ctx.fill();
    });
    /* 골드 포신 */
    var barrelGrad = ctx.createLinearGradient(-17, 0, 17, 0);
    barrelGrad.addColorStop(0, '#b96a00');
    barrelGrad.addColorStop(0.3, '#ffd94d');
    barrelGrad.addColorStop(0.55, '#fff3b0');
    barrelGrad.addColorStop(1, '#e8890c');
    ctx.fillStyle = barrelGrad;
    roundRect(-17, -54 + kick, 34, 56, 13);
    ctx.fill();
    ctx.strokeStyle = '#9a5200';
    ctx.lineWidth = 3;
    ctx.stroke();
    /* 포구 링 */
    var ringGrad = ctx.createLinearGradient(-21, 0, 21, 0);
    ringGrad.addColorStop(0, '#9a5200');
    ringGrad.addColorStop(0.5, '#ffc93d');
    ringGrad.addColorStop(1, '#b96a00');
    ctx.fillStyle = ringGrad;
    roundRect(-21, -62 + kick, 42, 15, 7);
    ctx.fill();
    ctx.strokeStyle = '#7a4200';
    ctx.stroke();
    ctx.fillStyle = '#3d2400';
    ctx.beginPath();
    ctx.ellipse(0, -61 + kick, 12.5, 5, 0, 0, Math.PI * 2);
    ctx.fill();
    /* 머즐 플래시 */
    if (muzzle > 0) {
      var mf = muzzle / 0.09;
      ctx.save();
      ctx.translate(0, -70 + kick);
      ctx.globalAlpha = mf;
      ctx.fillStyle = '#ffe066';
      ctx.beginPath();
      for (var i = 0; i < 8; i++) {
        var ang = (i / 8) * Math.PI * 2 + elapsed * 9;
        var rOut = (i % 2 ? 13 : 26) * mf + 6;
        var px2 = Math.cos(ang) * rOut;
        var py2 = Math.sin(ang) * rOut * 0.8;
        if (i === 0) ctx.moveTo(px2, py2); else ctx.lineTo(px2, py2);
      }
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(0, 0, 9 * mf + 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.globalAlpha = 1;
    }
    /* 몸통 */
    var bodyGrad = ctx.createRadialGradient(-11, -6, 4, 0, 10, 44);
    bodyGrad.addColorStop(0, '#ffb3c9');
    bodyGrad.addColorStop(0.6, '#ff5c8a');
    bodyGrad.addColorStop(1, '#d6336c');
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.arc(0, 10, 35, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#a61e4d';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.beginPath();
    ctx.ellipse(-14, -8, 13, 7, -0.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff3b0';
    ctx.font = '22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = 3;
    ctx.fillText('₿', 0, 11);
    ctx.shadowBlur = 0;
    ctx.restore();

    /* 조준 가이드 */
    if (state === 'playing') {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 3.5;
      ctx.lineCap = 'round';
      ctx.setLineDash([1, 14]);
      ctx.beginPath();
      ctx.moveTo(cannonX, CANNON_Y - 72);
      ctx.lineTo(pX(cannonX, BASE_BOTTOM + 40), BASE_BOTTOM + 40);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawParticles() {
    for (var i = 0; i < particles.items.length; i++) {
      var p = particles.items[i];
      if (!p.active) continue;
      var alpha = S.clamp(p.life / p.maxLife, 0, 1);
      var x = pX(p.x, p.y);
      ctx.globalAlpha = p.shape === 3 ? alpha * 0.4 : alpha;
      ctx.fillStyle = p.color;
      if (p.shape === 1) { /* 별 */
        ctx.save();
        ctx.translate(x, p.y);
        ctx.rotate(p.rot);
        var r = p.size * (0.6 + alpha * 0.6);
        ctx.beginPath();
        for (var k = 0; k < 8; k++) {
          var ang = (k / 8) * Math.PI * 2;
          var rr = k % 2 ? r * 0.45 : r;
          if (k === 0) ctx.moveTo(Math.cos(ang) * rr, Math.sin(ang) * rr);
          else ctx.lineTo(Math.cos(ang) * rr, Math.sin(ang) * rr);
        }
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      } else if (p.shape === 2) { /* 코인 */
        ctx.save();
        ctx.translate(x, p.y);
        ctx.scale(Math.abs(Math.cos(p.rot)) * 0.8 + 0.2, 1);
        ctx.beginPath();
        ctx.arc(0, 0, p.size * 0.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#b96a00';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.arc(x, p.y, p.size * (p.shape === 3 ? 1 : 0.5 + alpha * 0.5), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawFloaters() {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (var i = 0; i < floaters.items.length; i++) {
      var f = floaters.items[i];
      if (!f.active) continue;
      var t = 1 - f.life / f.maxLife;
      var popScale = t < 0.18 ? 0.6 + (t / 0.18) * 0.55 : 1.15 - Math.min(0.15, (t - 0.18) * 0.3);
      ctx.globalAlpha = S.clamp(f.life / (f.maxLife * 0.45), 0, 1);
      ctx.font = '900 ' + Math.round(f.size * popScale) + 'px system-ui, sans-serif';
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = 'rgba(67,48,79,0.85)';
      ctx.strokeText(f.text, f.x, f.y);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, f.x, f.y);
    }
    ctx.globalAlpha = 1;
  }

  function drawBanner(text, y, bg, fg) {
    ctx.save();
    ctx.fillStyle = bg;
    roundRect(W / 2 - 156, y, 312, 46, 23);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = fg;
    ctx.font = '900 19px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, W / 2, y + 24);
    ctx.restore();
  }

  function draw() {
    if (!ctx) return;
    var scale = viewScale();
    var shX = screenShake > 0 ? (Math.random() - 0.5) * 11 * screenShake : 0;
    var shY = screenShake > 0 ? (Math.random() - 0.5) * 8 * screenShake : 0;
    ctx.setTransform(scale, 0, 0, scale, shX * scale, shY * scale);
    drawBackground();
    drawGates();
    drawWall();
    drawBase();
    /* 위쪽 유닛부터 그려 아래 유닛이 겹칠 때 앞에 오게 한다 */
    var sorted = [];
    for (var i = 0; i < units.items.length; i++) {
      if (units.items[i].active) sorted.push(units.items[i]);
    }
    sorted.sort(function (a, b) { return a.y - b.y; });
    for (var j = 0; j < sorted.length; j++) drawUnit(sorted[j]);
    drawCannon();
    drawParticles();
    drawFloaters();
    if (championBanner > 0) {
      ctx.globalAlpha = Math.min(1, championBanner / 0.4);
      drawBanner('👑 자이언트 골드 챔피언 등장!', 216, 'rgba(122,82,0,0.92)', '#ffe066');
      ctx.globalAlpha = 1;
    }
    if (reinforcementBanner > 0) {
      ctx.globalAlpha = Math.min(1, reinforcementBanner / 0.4);
      drawBanner('🚀 증원 웨이브 도착!', 216, 'rgba(20,110,60,0.92)', '#d3f9d8');
      ctx.globalAlpha = 1;
    }
  }

  /* 단일 rAF 루프. 히트스톱 중에는 게임 시간만 느려진다. */
  function frame(timestamp) {
    rafId = global.requestAnimationFrame(frame);
    if (!lastTimestamp) lastTimestamp = timestamp;
    var rawDt = Math.min((timestamp - lastTimestamp) / 1000, 0.05);
    lastTimestamp = timestamp;
    var dt = rawDt;
    if (hitStop > 0) {
      hitStop -= rawDt;
      dt = rawDt * 0.12;
    }
    resize();
    update(dt);
    draw();
  }

  /* ---------------- 입력 ---------------- */
  function pointerToLogicalX(event) {
    var rect = canvas.getBoundingClientRect();
    var ratio = (event.clientX - rect.left) / rect.width;
    return S.clamp(ratio * W, CANNON_MIN_X, CANNON_MAX_X);
  }

  function bindInput() {
    var dragging = false;
    canvas.addEventListener('pointerdown', function (event) {
      if (audio) audio.unlock();
      dragging = true;
      canvas.setPointerCapture(event.pointerId);
      cannonTargetX = pointerToLogicalX(event);
    });
    canvas.addEventListener('pointermove', function (event) {
      if (!dragging) return;
      cannonTargetX = pointerToLogicalX(event);
    });
    ['pointerup', 'pointercancel'].forEach(function (type) {
      canvas.addEventListener(type, function () { dragging = false; });
    });
    global.addEventListener('keydown', function (event) {
      keysDown[event.key] = true;
      if (event.key === ' ' && callbacks.onPauseKey) {
        event.preventDefault();
        callbacks.onPauseKey();
      }
    });
    global.addEventListener('keyup', function (event) {
      keysDown[event.key] = false;
    });
    global.addEventListener('resize', resize);
  }

  function resetStageState() {
    baseHp = stage.baseHp;
    displayHp = stage.baseHp;
    timeLeft = stage.timeLimitSec;
    elapsed = 0;
    championGauge = 0;
    championSpawned = false;
    championBanner = 0;
    reinforcementDone = false;
    reinforcementBanner = 0;
    wallMaxHp = stage.wall ? stage.wall.hp : 0;
    wallHp = wallMaxHp;
    wallFlash = 0;
    baseFlash = 0;
    screenShake = 0;
    hitStop = 0;
    winShower = 0;
    units.releaseAll();
    waves = {};
    gateFlash = {};
    gatePop = {};
  }

  /* ---------------- 공개 API ---------------- */
  var api = {
    init: function (canvasEl, cb) {
      canvas = canvasEl;
      ctx = canvas.getContext('2d');
      callbacks = cb || {};
      bindInput();
      resize();
      if (!rafId) rafId = global.requestAnimationFrame(frame);
      emitHud();
    },
    /* 메뉴 라이브 데모 미리보기 */
    preview: function (stageId) {
      stage = S.getStage(stageId) || S.getStage(1);
      stats = S.statsForUpgrades(null);
      resetStageState();
      state = 'menu';
      demo = true;
      demoFireTimer = 0.25;
      cannonX = W / 2;
      cannonTargetX = W / 2;
      emitHud();
    },
    start: function (stageId, upgradeLevels) {
      stage = S.getStage(stageId) || S.getStage(1);
      stats = S.statsForUpgrades(upgradeLevels);
      resetStageState();
      particles.releaseAll();
      floaters.releaseAll();
      fireTimer = stats.fireIntervalMs * 0.55;
      cannonX = W / 2;
      cannonTargetX = W / 2;
      continuedOnce = false;
      demo = false;
      state = 'playing';
      floatText(W / 2, 300, '스테이지 ' + stage.id + ' 시작!', '#ffffff', 30);
      emitHud();
    },
    pause: function () {
      if (state === 'playing') { state = 'paused'; emitHud(); return true; }
      return false;
    },
    resume: function () {
      if (state === 'paused') { state = 'playing'; emitHud(); return true; }
      return false;
    },
    togglePause: function () {
      if (state === 'playing') return api.pause();
      if (state === 'paused') return api.resume();
      return false;
    },
    continueRun: function (extraSec) {
      if (state !== 'lost' || continuedOnce) return false;
      continuedOnce = true;
      timeLeft = extraSec;
      fireTimer = 0;
      state = 'playing';
      emitHud();
      return true;
    },
    getState: function () { return state; },
    getStageId: function () { return stage.id; },
    hasContinued: function () { return continuedOnce; }
  };

  global.CoinCannonGame = api;
})(typeof window !== 'undefined' ? window : globalThis);
