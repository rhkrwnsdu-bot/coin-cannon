'use strict';
/*
 * coin-cannon — 게임 루프 / 물리 / 렌더링 (game.js)
 *
 * 60fps 구조:
 * - requestAnimationFrame 루프는 앱 전체에서 딱 하나만 돈다.
 * - 유닛과 파티클은 오브젝트 풀에서 재사용한다. 플레이 중 새 객체를 만들지 않는다.
 * - 파티클 상한 180, 유닛 상한 120(config.maxUnits, 40~200으로 제한).
 *   상한을 넘으면 버리지 않고 합체한다: 같은 웨이브의 가장 강한 유닛에
 *   피해(power)가 합쳐지며 몸집이 커지고, 새 웨이브라 합칠 상대가 없으면
 *   가장 약한 두 유닛을 합쳐 슬롯을 비운다. 가치는 사라지지 않는다.
 * - 챔피언 게이지: 좋은 게이트를 탈 때마다 차올라 100%에서 자이언트 골드
 *   챔피언(대형 유닛, 스테이지당 1회)이 등장한다. 게이트를 다시 타지 않고
 *   기지까지 직행해 화력만큼 HP를 깎는다.
 * - 화면 밖으로 나간 유닛/파티클은 즉시 풀에 회수한다.
 * - 모든 그림은 도형과 그라데이션으로 그린다. 이미지 에셋이 없다.
 *
 * 게이트 1회 적용은 stage.js 상단 주석의 설계를 따른다.
 * 웨이브마다 gateMask를 두고, 행을 처음 통과한 유닛만 그 행을 발동시킨다.
 */
(function (global) {
  /* 브라우저에서는 stage.js가 먼저 로드된다. Node 단독 require(풀 테스트)에서도
     깨지지 않도록 최소 폴백을 둔다. */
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
  var UNIT_SPEED = 285;      /* px/s, 위 방향 */
  var CHAMPION_SPEED = 195;  /* 챔피언은 크고 느리게 */
  var UNIT_RADIUS = 13;
  /* config.js가 있으면 그 값을, 없으면 기본 120을 쓴다(폴백). */
  var cfg = global.CoinCannonConfig || {};
  var MAX_UNITS = S.clamp(
    typeof cfg.maxUnits === 'number' ? Math.floor(cfg.maxUnits) : S.UNIT_CAP, 40, 200);
  var CHAMPION_ENABLED = cfg.championEnabled !== false;
  var MAX_PARTICLES = 180;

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

  /* Node 테스트에서 풀 동작을 검증할 수 있게 노출한다. */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Pool: Pool, MAX_UNITS: MAX_UNITS, MAX_PARTICLES: MAX_PARTICLES };
  }
  if (typeof document === 'undefined') return;

  var audio = global.CoinCannonAudio;
  /* analytics.js가 없어도 깨지지 않는 폴백 */
  var analytics = global.CoinCannonAnalytics || { track: function () {} };

  /* ---------------- 상태 ---------------- */
  var canvas = null;
  var ctx = null;
  var callbacks = {};
  var state = 'menu'; /* menu | playing | paused | won | lost */
  var stage = S.getStage(1);
  var stats = S.statsForUpgrades(null);
  var baseHp = stage.baseHp;
  var timeLeft = stage.timeLimitSec;
  var elapsed = 0;          /* 스테이지 시작 후 경과(초). 게이트 흔들림 기준 */
  var fireTimer = 0;
  var cannonX = W / 2;
  var cannonTargetX = W / 2;
  var recoil = 0;
  var baseShake = 0;
  var continuedOnce = false;
  var keysDown = {};
  var clouds = [];
  var rafId = null;
  var lastTimestamp = 0;
  var gateFlash = {};       /* rowIndex -> 남은 플래시 시간 */
  var championGauge = 0;    /* 0~100 */
  var championSpawned = false;
  var championBanner = 0;   /* 등장 배너 남은 시간(초) */

  var units = new Pool(MAX_UNITS, function () {
    return {
      x: 0, y: 0, prevY: 0, vx: 0, waveId: 0, power: 1, spin: 0, wobbleSeed: 0,
      champion: false, merges: 0, speed: UNIT_SPEED, trailTimer: 0
    };
  });
  var particles = new Pool(MAX_PARTICLES, function () {
    return { x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, size: 3, color: '#ffd94d', gravity: 0 };
  });
  /* waveId -> { anchorX, gateMask, damage, alive } */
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

  /* 논리 좌표(390x844) -> 실제 캔버스 픽셀 배율 */
  function viewScale() {
    return canvas.width / W;
  }

  /* ---------------- 유닛 / 파티클 생성 ---------------- */
  function spawnParticle(x, y, vx, vy, life, size, color, gravity) {
    var p = particles.acquire();
    if (!p) return; /* 상한 도달 시 조용히 버린다 */
    p.x = x; p.y = y; p.vx = vx; p.vy = vy;
    p.life = life; p.maxLife = life;
    p.size = size; p.color = color; p.gravity = gravity || 0;
  }

  function burst(x, y, count, colors, speed, life, size, gravity) {
    for (var i = 0; i < count; i++) {
      var angle = Math.random() * Math.PI * 2;
      var v = speed * (0.35 + Math.random() * 0.85);
      spawnParticle(
        x, y,
        Math.cos(angle) * v, Math.sin(angle) * v - speed * 0.25,
        life * (0.6 + Math.random() * 0.7),
        size * (0.6 + Math.random() * 0.8),
        colors[i % colors.length],
        gravity
      );
    }
  }

  function unitRadius(u) {
    return S.unitRadiusFor(u.merges, u.champion);
  }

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

  /*
   * 합체 연출 + 수치 반영. target이 amount만큼 강해지고 몸집이 커진다.
   * 파티클은 소량만 써서 상한(180)과 60fps를 지킨다.
   */
  function mergeInto(target, amount, extraMerges) {
    target.power += amount;
    target.merges += 1 + (extraMerges || 0);
    burst(target.x, target.y, 6, ['#ffd94d', '#fff3b0', '#ffb703'], 95, 0.35, 4, 120);
    if (audio && audio.merge) audio.merge();
    analytics.track('unit_merge', {});
  }

  /* 가장 약한 두 일반 유닛을 합쳐 슬롯 하나를 비운다. 성공하면 true. */
  function mergeWeakestPair() {
    var pair = S.pickWeakestPair(units.items);
    if (!pair) return false;
    var survivor = pair[0];
    var absorbed = pair[1];
    var amount = absorbed.power;
    var extra = absorbed.merges;
    burst(absorbed.x, absorbed.y, 5, ['#ffd94d', '#ffffff'], 80, 0.3, 3.5, 100);
    killUnit(absorbed);
    mergeInto(survivor, amount, extra);
    return true;
  }

  /*
   * 상한(120) 합체 스폰: 풀이 가득 차면 버리지 않는다.
   * 1) 같은 웨이브의 가장 강한 유닛이 있으면 그 유닛으로 합체한다
   *    (게이트 판정·웨이브 소속이 그대로라 가치가 온전히 보존된다).
   * 2) 없으면(새 웨이브 첫 유닛 등) 가장 약한 두 유닛을 합쳐 슬롯을
   *    비운 뒤 정상 스폰한다.
   * 3) 그래도 안 되면(전부 챔피언 등 극단 상황) 가장 강한 일반 유닛에 합친다.
   */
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

  function fireVolley() {
    var waveId = nextWaveId++;
    waves[waveId] = { anchorX: cannonX, gateMask: 0, damage: stats.damage, alive: 0 };
    var n = stats.volleySize;
    for (var i = 0; i < n; i++) {
      var offset = (i - (n - 1) / 2) * 19;
      var spawnX = S.clamp(cannonX + offset, 22, W - 22);
      spawnUnitWithMerge(spawnX, CANNON_Y - 48, waveId, stats.damage);
    }
    if (waves[waveId] && waves[waveId].alive <= 0) delete waves[waveId];
    recoil = 1;
    burst(cannonX, CANNON_Y - 54, 5, ['#fff3b0', '#ffd94d', '#ffb703'], 70, 0.3, 4, 0);
    if (audio) audio.shoot();
  }

  /*
   * 자이언트 골드 챔피언 등장(게이지 100%, 스테이지당 1회).
   * 자기만의 웨이브를 갖고 gateMask가 전부 켜져 있어 게이트를 다시
   * 타지 않는다(복제·제거 대상 아님). 상한이 가득 차 있으면 약한
   * 유닛 둘을 합쳐 슬롯을 비운 뒤 등장한다.
   */
  function spawnChampion() {
    var power = S.championPowerForStage(stage);
    var waveId = nextWaveId++;
    waves[waveId] = {
      anchorX: cannonX,
      gateMask: (1 << stage.rows.length) - 1,
      damage: power,
      alive: 0
    };
    var u = spawnUnit(cannonX, CANNON_Y - 78, waveId, power);
    if (!u && mergeWeakestPair()) {
      u = spawnUnit(cannonX, CANNON_Y - 78, waveId, power);
    }
    if (!u) {
      delete waves[waveId];
      return false;
    }
    u.champion = true;
    u.speed = CHAMPION_SPEED;
    championBanner = 1.8;
    burst(u.x, u.y, 26, ['#ffd94d', '#ffb703', '#ffffff', '#fff3b0'], 180, 0.7, 5, 160);
    if (audio && audio.champion) audio.champion();
    analytics.track('champion_spawn', { stageId: stage.id, power: power });
    return true;
  }

  /* 게이트 결과에 따라 챔피언 게이지를 올리고, 100%면 등장시킨다. */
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

  /*
   * 게이트 행 발동. 웨이브당 행마다 정확히 한 번만 호출된다(gateMask 보장).
   * 복제 유닛은 게이트 위에서 같은 웨이브로 생성되므로 재발동이 불가능하다.
   */
  function triggerGateRow(rowIndex, row, wave, triggerUnit) {
    var chosen = S.chooseGate(row, wave.anchorX, elapsed);
    var members = waveUnits(triggerUnit.waveId);
    var before = members.length;
    var after = S.applyGateToCount(before, chosen);
    gateFlash[rowIndex] = 0.35;

    if (after > before) {
      var toSpawn = after - before;
      for (var i = 0; i < toSpawn; i++) {
        var spread = ((i * 37) % 45) - 22;
        /* 상한 초과 복제분은 같은 웨이브 최강 유닛으로 합체된다 */
        spawnUnitWithMerge(
          S.clamp(triggerUnit.x + spread, 22, W - 22),
          row.y - 18,
          triggerUnit.waveId,
          wave.damage
        );
      }
      burst(triggerUnit.x, row.y - 10, 10, ['#8affc1', '#ffd94d', '#ffffff'], 120, 0.45, 4, 160);
      if (audio) audio.gateGood();
    } else if (after < before) {
      var toRemove = before - after;
      /* 게이트에 가장 가까운 유닛부터 제거한다 */
      members = members.filter(function (m) { return !m.champion; });
      members.sort(function (a, b) { return b.y - a.y; });
      for (var j = 0; j < toRemove && j < members.length; j++) {
        burst(members[j].x, members[j].y, 6, ['#ff8fa3', '#cdb4db'], 90, 0.4, 4, 200);
        killUnit(members[j]);
      }
      if (audio) audio.gateBad();
    } else {
      if (audio) (S.isGoodGate(chosen) ? audio.gateGood : audio.gateBad)();
    }
    feedChampionGauge(chosen);
  }

  function checkGateCrossings(u) {
    if (u.champion) return; /* 챔피언은 게이트를 타지 않는다 */
    var wave = waves[u.waveId];
    if (!wave) return;
    for (var r = 0; r < stage.rows.length; r++) {
      var row = stage.rows[r];
      if (wave.gateMask & (1 << r)) continue;
      if (u.prevY > row.y && u.y <= row.y) {
        wave.gateMask |= (1 << r); /* 먼저 비트를 켜서 중복 발동을 막는다 */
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
      if (u.active) burst(u.x, u.y, 3, ['#ffd94d', '#fff3b0'], 80, 0.45, 4, 140);
    }
    units.releaseAll();
    waves = {};
    burst(W / 2, (BASE_TOP + BASE_BOTTOM) / 2, 70,
      ['#ffd94d', '#ff8a5c', '#8affc1', '#ffffff', '#ff5c7a'], 260, 1.1, 6, 320);
    burst(W / 2 - 90, BASE_BOTTOM - 20, 30, ['#ffd94d', '#ffffff'], 200, 0.9, 5, 300);
    burst(W / 2 + 90, BASE_BOTTOM - 20, 30, ['#ffd94d', '#ffffff'], 200, 0.9, 5, 300);
    if (audio) audio.win();
    emitHud();
    if (callbacks.onWin) {
      callbacks.onWin({ stageId: stage.id, timeLeft: Math.max(0, timeLeft) });
    }
  }

  function lose() {
    state = 'lost';
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (u.active) burst(u.x, u.y, 3, ['#cdb4db', '#ffffff'], 70, 0.4, 4, 160);
    }
    units.releaseAll();
    waves = {};
    if (audio) audio.lose();
    emitHud();
    if (callbacks.onLose) callbacks.onLose({ stageId: stage.id });
  }

  function update(dt) {
    /* 구름은 메뉴에서도 천천히 흐른다 */
    for (var c = 0; c < clouds.length; c++) {
      clouds[c].x += clouds[c].speed * dt;
      if (clouds[c].x > W + 60) clouds[c].x = -60;
    }
    /* 파티클은 승/패 연출을 위해 항상 갱신 */
    for (var p = 0; p < particles.items.length; p++) {
      var pt = particles.items[p];
      if (!pt.active) continue;
      pt.life -= dt;
      if (pt.life <= 0) { particles.release(pt); continue; }
      pt.vy += pt.gravity * dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
    }
    for (var f in gateFlash) {
      gateFlash[f] -= dt;
      if (gateFlash[f] <= 0) delete gateFlash[f];
    }
    championBanner = Math.max(0, championBanner - dt);
    recoil = Math.max(0, recoil - dt * 6);
    baseShake = Math.max(0, baseShake - dt * 5);

    if (state !== 'playing') return;

    elapsed += dt;
    timeLeft -= dt;

    /* 키보드 이동(데스크톱 보조 조작) */
    if (keysDown.ArrowLeft || keysDown.a) cannonTargetX -= 420 * dt;
    if (keysDown.ArrowRight || keysDown.d) cannonTargetX += 420 * dt;
    cannonTargetX = S.clamp(cannonTargetX, CANNON_MIN_X, CANNON_MAX_X);
    cannonX += (cannonTargetX - cannonX) * Math.min(1, dt * 18);

    /* 자동 발사. 시간 종료 후에는 쏘지 않고 날아가는 유닛의 결과를 기다린다. */
    if (timeLeft > 0) {
      fireTimer += dt * 1000;
      var interval = stats.fireIntervalMs;
      var guard = 0;
      while (fireTimer >= interval && guard < 4) {
        fireTimer -= interval;
        fireVolley();
        guard++;
      }
      if (fireTimer >= interval) fireTimer = 0;
    }

    /* 유닛 이동 / 게이트 / 기지 도달 / 화면 밖 회수 */
    for (var i = 0; i < units.items.length; i++) {
      var u = units.items[i];
      if (!u.active) continue;
      u.prevY = u.y;
      u.y -= u.speed * dt;
      if (u.champion) {
        /* 반짝이 궤적은 간격을 둬 파티클 상한을 지킨다 */
        u.trailTimer -= dt;
        if (u.trailTimer <= 0) {
          u.trailTimer = 0.09;
          spawnParticle(u.x + (Math.random() - 0.5) * 44, u.y + 30,
            0, 46, 0.5, 4, '#ffd94d', 0);
        }
      }
      u.x += u.vx * dt;
      u.spin += dt * 7;

      checkGateCrossings(u);
      if (!u.active) continue; /* 음수 게이트로 제거됐을 수 있다 */

      if (u.y - unitRadius(u) <= BASE_BOTTOM && u.x >= BASE_LEFT - 6 && u.x <= BASE_RIGHT + 6) {
        baseHp -= u.power;
        baseShake = Math.min(1, baseShake + (u.champion ? 1 : 0.35));
        burst(u.x, BASE_BOTTOM, u.champion ? 34 : 5,
          ['#ffd94d', '#fff3b0', '#ff8a5c'], u.champion ? 230 : 110,
          u.champion ? 0.8 : 0.4, u.champion ? 6 : 4, 220);
        if (audio) audio.hit();
        killUnit(u);
        if (baseHp <= 0) { win(); return; }
        continue;
      }
      if (u.y < -30 || u.x < -30 || u.x > W + 30) {
        killUnit(u); /* 화면 밖 회수 */
      }
    }

    if (timeLeft <= 0 && units.activeCount === 0 && baseHp > 0) {
      lose();
      return;
    }
    emitHud();
  }

  /* ---------------- 그리기 ---------------- */
  function roundRect(x, y, w, h, r) {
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
    grad.addColorStop(0, '#aee7ff');
    grad.addColorStop(0.55, '#d8f6ff');
    grad.addColorStop(1, '#fff3d6');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    /* 태양 */
    ctx.fillStyle = '#ffe066';
    ctx.beginPath();
    ctx.arc(W - 52, 52, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,224,102,0.35)';
    ctx.beginPath();
    ctx.arc(W - 52, 52, 38, 0, Math.PI * 2);
    ctx.fill();

    /* 구름 */
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    clouds.forEach(function (cloud) {
      var s = cloud.scale;
      ctx.beginPath();
      ctx.ellipse(cloud.x, cloud.y, 34 * s, 15 * s, 0, 0, Math.PI * 2);
      ctx.ellipse(cloud.x - 22 * s, cloud.y + 4 * s, 22 * s, 11 * s, 0, 0, Math.PI * 2);
      ctx.ellipse(cloud.x + 24 * s, cloud.y + 4 * s, 24 * s, 12 * s, 0, 0, Math.PI * 2);
      ctx.fill();
    });

    /* 바닥과 대포 레일 */
    ctx.fillStyle = '#8ee08a';
    ctx.fillRect(0, H - 56, W, 56);
    ctx.fillStyle = '#6fce68';
    ctx.fillRect(0, H - 56, W, 8);
    ctx.fillStyle = '#d9c7a7';
    roundRect(18, CANNON_Y + 26, W - 36, 14, 7);
    ctx.fill();
    ctx.fillStyle = '#bfa67f';
    for (var x = 34; x < W - 20; x += 26) {
      ctx.fillRect(x, CANNON_Y + 29, 4, 8);
    }
  }

  function drawBase() {
    var shakeX = baseShake > 0 ? (Math.random() - 0.5) * 6 * baseShake : 0;
    var destroyed = state === 'won';
    ctx.save();
    ctx.translate(shakeX, 0);

    if (destroyed) {
      /* 무너진 기지 잔해 */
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
      ctx.restore();
      return;
    }

    /* 성벽 */
    ctx.fillStyle = stage.baseColor;
    roundRect(BASE_LEFT, BASE_TOP + 22, BASE_RIGHT - BASE_LEFT, BASE_BOTTOM - BASE_TOP - 22, 12);
    ctx.fill();
    /* 망루 */
    [BASE_LEFT + 6, W / 2 - 26, BASE_RIGHT - 58].forEach(function (tx) {
      ctx.fillStyle = stage.baseColor;
      roundRect(tx, BASE_TOP, 52, 52, 10);
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.14)';
      for (var i = 0; i < 3; i++) ctx.fillRect(tx + 4 + i * 17, BASE_TOP - 2, 10, 12);
    });
    /* 문과 창문 */
    ctx.fillStyle = '#5b4a68';
    roundRect(W / 2 - 24, BASE_BOTTOM - 44, 48, 44, 20);
    ctx.fill();
    ctx.fillStyle = '#fff3b0';
    [BASE_LEFT + 24, BASE_RIGHT - 36].forEach(function (wx) {
      roundRect(wx, BASE_TOP + 44, 14, 20, 6);
      ctx.fill();
    });
    /* 깃발 */
    ctx.strokeStyle = '#5b4a68';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(W / 2, BASE_TOP - 2);
    ctx.lineTo(W / 2, BASE_TOP - 30);
    ctx.stroke();
    ctx.fillStyle = '#ff5c7a';
    ctx.beginPath();
    ctx.moveTo(W / 2, BASE_TOP - 30);
    ctx.lineTo(W / 2 + 26, BASE_TOP - 22);
    ctx.lineTo(W / 2, BASE_TOP - 14);
    ctx.closePath();
    ctx.fill();

    /* HP가 줄면 금이 간다 */
    var hpRatio = S.clamp(baseHp / stage.baseHp, 0, 1);
    if (hpRatio < 0.65) {
      ctx.strokeStyle = 'rgba(60,40,70,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(W / 2 - 70, BASE_TOP + 34);
      ctx.lineTo(W / 2 - 58, BASE_TOP + 54);
      ctx.lineTo(W / 2 - 74, BASE_TOP + 72);
      ctx.stroke();
    }
    if (hpRatio < 0.35) {
      ctx.beginPath();
      ctx.moveTo(W / 2 + 84, BASE_TOP + 30);
      ctx.lineTo(W / 2 + 70, BASE_TOP + 52);
      ctx.lineTo(W / 2 + 88, BASE_TOP + 74);
      ctx.stroke();
    }
    ctx.restore();

    /* HP 바 */
    var barW = 240;
    var barX = (W - barW) / 2;
    var barY = BASE_BOTTOM + 10;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    roundRect(barX - 3, barY - 3, barW + 6, 20, 10);
    ctx.fill();
    ctx.fillStyle = '#e8dff2';
    roundRect(barX, barY, barW, 14, 7);
    ctx.fill();
    ctx.fillStyle = hpRatio > 0.35 ? '#51cf66' : '#ff5c7a';
    if (hpRatio > 0) {
      roundRect(barX, barY, Math.max(14, barW * hpRatio), 14, 7);
      ctx.fill();
    }
    ctx.fillStyle = '#43304f';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('적 기지 HP ' + Math.max(0, Math.ceil(baseHp)) + ' / ' + stage.baseHp, W / 2, barY + 7);
    drawChampionGauge(barX, barY + 22, barW);
  }

  /* 챔피언 게이지 바. 100%면 등장하고, 이후에는 출격 완료로 표시된다. */
  function drawChampionGauge(barX, barY, barW) {
    if (!CHAMPION_ENABLED) return;
    var ratio = S.clamp(championGauge / S.CHAMPION_GAUGE_MAX, 0, 1);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    roundRect(barX - 3, barY - 3, barW + 6, 18, 9);
    ctx.fill();
    ctx.fillStyle = '#f3e5c3';
    roundRect(barX, barY, barW, 12, 6);
    ctx.fill();
    if (ratio > 0) {
      var grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      grad.addColorStop(0, '#ffd94d');
      grad.addColorStop(1, '#ff922b');
      ctx.fillStyle = grad;
      roundRect(barX, barY, Math.max(12, barW * ratio), 12, 6);
      ctx.fill();
    }
    ctx.fillStyle = '#7a5200';
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      championSpawned ? '👑 챔피언 출격 완료' : '👑 챔피언 게이지 ' + Math.floor(championGauge) + '%',
      W / 2, barY + 6);
  }

  function drawGatePanel(x, w, y, g, flash) {
    var good = S.isGoodGate(g);
    var grad = ctx.createLinearGradient(0, y - 26, 0, y + 26);
    if (good) {
      grad.addColorStop(0, flash ? 'rgba(81,207,102,0.95)' : 'rgba(81,207,102,0.72)');
      grad.addColorStop(1, flash ? 'rgba(32,201,151,0.95)' : 'rgba(32,201,151,0.55)');
    } else {
      grad.addColorStop(0, flash ? 'rgba(255,92,122,0.95)' : 'rgba(255,92,122,0.72)');
      grad.addColorStop(1, flash ? 'rgba(250,82,82,0.95)' : 'rgba(250,82,82,0.55)');
    }
    ctx.fillStyle = grad;
    roundRect(x, y - 26, Math.max(10, w), 52, 14);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 30px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.25)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 2;
    ctx.fillText(g.label, x + w / 2, y + 1);
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
  }

  function drawGates() {
    stage.rows.forEach(function (row, idx) {
      var divider = S.dividerXAt(row, state === 'menu' ? 0 : elapsed);
      var flash = !!gateFlash[idx];
      drawGatePanel(S.GATE_LEFT_EDGE, divider - S.GATE_LEFT_EDGE - 3, row.y, row.left, flash);
      drawGatePanel(divider + 3, S.GATE_RIGHT_EDGE - divider - 3, row.y, row.right, flash);
      /* 경계 기둥 */
      ctx.fillStyle = '#ffffff';
      roundRect(divider - 3, row.y - 32, 6, 64, 3);
      ctx.fill();
      ctx.fillStyle = '#ffd94d';
      ctx.beginPath();
      ctx.arc(divider, row.y - 36, 7, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  function drawUnit(u) {
    var radius = unitRadius(u);
    var squash = 0.72 + Math.abs(Math.cos(u.spin)) * 0.28;
    var wobble = Math.sin(elapsed * 6 + u.wobbleSeed) * (u.champion ? 0.8 : 1.5);
    if (u.champion) {
      /* 챔피언 후광 */
      var pulse = 1 + Math.sin(elapsed * 5) * 0.06;
      ctx.fillStyle = 'rgba(255,217,77,0.35)';
      ctx.beginPath();
      ctx.arc(u.x + wobble, u.y, radius * 1.35 * pulse, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.save();
    ctx.translate(u.x + wobble, u.y);
    ctx.scale(squash, 1);
    var grad = ctx.createRadialGradient(-radius * 0.3, -radius * 0.35, 2, 0, 0, radius + 2);
    grad.addColorStop(0, '#fff3b0');
    grad.addColorStop(0.6, u.champion ? '#ffc93d' : '#ffd94d');
    grad.addColorStop(1, u.champion ? '#e8890c' : '#f5a623');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = u.champion ? '#b25f00' : '#d98e04';
    ctx.lineWidth = u.champion ? 4 : 2.5;
    ctx.stroke();
    if (u.merges > 0 && !u.champion) {
      /* 합체 링: 합쳐질수록 또렷해진다 */
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, radius - 3.5, 0, Math.PI * 2);
      ctx.stroke();
    }
    /* 웃는 얼굴 (반지름에 비례) */
    var eye = radius * 0.14;
    ctx.fillStyle = '#8a5a00';
    ctx.beginPath();
    ctx.arc(-radius * 0.34, -radius * 0.15, eye, 0, Math.PI * 2);
    ctx.arc(radius * 0.34, -radius * 0.15, eye, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#8a5a00';
    ctx.lineWidth = Math.max(1.8, radius * 0.1);
    ctx.beginPath();
    ctx.arc(0, radius * 0.1, radius * 0.38, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
    ctx.restore();

    if (u.champion) {
      ctx.font = '30px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('👑', u.x + wobble, u.y - radius - 12);
      ctx.fillStyle = '#7a5200';
      ctx.font = '900 13px system-ui, sans-serif';
      ctx.fillText('챔피언 ×' + u.power, u.x, u.y + radius + 13);
    } else if (u.power > stats.damage) {
      ctx.fillStyle = '#43304f';
      ctx.font = 'bold 10px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('×' + u.power, u.x, u.y - radius - 6);
    }
  }

  function drawCannon() {
    var bob = Math.sin(elapsed * 2.4) * 1.5;
    ctx.save();
    ctx.translate(cannonX, CANNON_Y + bob);
    /* 그림자 */
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.beginPath();
    ctx.ellipse(0, 34, 40, 9, 0, 0, Math.PI * 2);
    ctx.fill();
    /* 포신 */
    var kick = recoil * 7;
    var barrelGrad = ctx.createLinearGradient(-16, 0, 16, 0);
    barrelGrad.addColorStop(0, '#4dabf7');
    barrelGrad.addColorStop(0.5, '#74c0fc');
    barrelGrad.addColorStop(1, '#339af0');
    ctx.fillStyle = barrelGrad;
    roundRect(-16, -52 + kick, 32, 52, 12);
    ctx.fill();
    ctx.fillStyle = '#1971c2';
    roundRect(-20, -58 + kick, 40, 14, 7);
    ctx.fill();
    ctx.fillStyle = '#0b3d66';
    ctx.beginPath();
    ctx.ellipse(0, -57 + kick, 12, 5, 0, 0, Math.PI * 2);
    ctx.fill();
    /* 몸통 */
    var bodyGrad = ctx.createRadialGradient(-10, -8, 4, 0, 8, 42);
    bodyGrad.addColorStop(0, '#ffa8c5');
    bodyGrad.addColorStop(1, '#ff5c8a');
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.arc(0, 8, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 3;
    ctx.stroke();
    /* 별 장식 */
    ctx.fillStyle = '#fff3b0';
    ctx.font = '20px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('★', 0, 8);
    /* 바퀴 */
    [-28, 28].forEach(function (wx) {
      ctx.fillStyle = '#43304f';
      ctx.beginPath();
      ctx.arc(wx, 32, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffd94d';
      ctx.beginPath();
      ctx.arc(wx, 32, 5.5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();

    /* 조준 가이드 (플레이 중만, 옅게) */
    if (state === 'playing') {
      ctx.save();
      ctx.strokeStyle = 'rgba(67,48,79,0.16)';
      ctx.lineWidth = 3;
      ctx.setLineDash([2, 12]);
      ctx.beginPath();
      ctx.moveTo(cannonX, CANNON_Y - 66);
      ctx.lineTo(cannonX, BASE_BOTTOM + 34);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawParticles() {
    for (var i = 0; i < particles.items.length; i++) {
      var p = particles.items[i];
      if (!p.active) continue;
      var alpha = S.clamp(p.life / p.maxLife, 0, 1);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * (0.5 + alpha * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function draw() {
    if (!ctx) return;
    var scale = viewScale();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawBackground();
    drawGates();
    drawBase();
    for (var i = 0; i < units.items.length; i++) {
      if (units.items[i].active) drawUnit(units.items[i]);
    }
    drawCannon();
    drawParticles();
    if (championBanner > 0) {
      var alpha = Math.min(1, championBanner / 0.4);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = 'rgba(122,82,0,0.88)';
      roundRect(W / 2 - 150, 212, 300, 44, 22);
      ctx.fill();
      ctx.fillStyle = '#ffe066';
      ctx.font = '900 19px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('👑 자이언트 골드 챔피언 등장!', W / 2, 235);
      ctx.restore();
    }
  }

  /* 단일 rAF 루프 */
  function frame(timestamp) {
    rafId = global.requestAnimationFrame(frame);
    if (!lastTimestamp) lastTimestamp = timestamp;
    var dt = Math.min((timestamp - lastTimestamp) / 1000, 0.05);
    lastTimestamp = timestamp;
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
    /* 메뉴 배경 미리보기 */
    preview: function (stageId) {
      stage = S.getStage(stageId) || S.getStage(1);
      baseHp = stage.baseHp;
      timeLeft = stage.timeLimitSec;
      elapsed = 0;
      state = 'menu';
      championGauge = 0;
      championSpawned = false;
      championBanner = 0;
      units.releaseAll();
      waves = {};
      emitHud();
    },
    start: function (stageId, upgradeLevels) {
      stage = S.getStage(stageId) || S.getStage(1);
      stats = S.statsForUpgrades(upgradeLevels);
      baseHp = stage.baseHp;
      timeLeft = stage.timeLimitSec;
      elapsed = 0;
      fireTimer = stats.fireIntervalMs * 0.55; /* 첫 발은 조금 빨리 */
      cannonX = W / 2;
      cannonTargetX = W / 2;
      continuedOnce = false;
      championGauge = 0;
      championSpawned = false;
      championBanner = 0;
      units.releaseAll();
      particles.releaseAll();
      waves = {};
      gateFlash = {};
      state = 'playing';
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
    /* 패배 후 이어하기: 런당 1회만, 시간 추가 후 재개 */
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
