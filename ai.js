const { Vec3 } = require('vec3');
const { findPath, findPathToDryLand, hasClearDirectGround, isWaterBlock, isPassable } = require('./pathfinder');

const VALID_TARGET_TYPES = new Set(['player', 'hostile', 'mob', 'animal', 'passive']);
const DANGEROUS_PROJECTILES = new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'fireball',
  'small_fireball',
  'breeze_wind_charge',
  'wind_charge',
  'llama_spit',
  'shulker_bullet',
  'wither_skull',
  'dragon_fireball',
  'snowball',
  'egg'
]);
const TYPE_PRIORITY = {
  player: 3.0,
  hostile: 2.5,
  mob: 1.5,
  passive: 0.5,
  animal: 0.4
};

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function normalize2D(x, z) {
  const len = Math.hypot(x, z);
  if (len < 1e-4) return null;
  return { x: x / len, z: z / len };
}

function getEyePos(bot) {
  const eyeHeight = Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62;
  return bot.entity.position.offset(0, eyeHeight, 0);
}

function getEntityAimPos(entity) {
  const h = entity.height || 1.8;
  const aimOffset = clamp(h * 0.72, 0.25, 1.45);
  return entity.position.offset(0, aimOffset, 0);
}

function computeLookAngles(eyePos, targetPos, options = {}) {
  const dx = targetPos.x - eyePos.x;
  const dy = targetPos.y - eyePos.y;
  const dz = targetPos.z - eyePos.z;
  const dist2D = Math.hypot(dx, dz);

  const yaw = dist2D > 1e-4 ? Math.atan2(-dx, -dz) : null;
  const minDistForPitch = options.minDistForPitch ?? 0.65;
  const effectiveDist2D = Math.max(dist2D, minDistForPitch);
  const rawPitch = Math.atan2(dy, effectiveDist2D);
  const maxPitch = options.maxPitch ?? Math.PI * 0.36;
  const pitch = clamp(rawPitch, -maxPitch, maxPitch);

  return { yaw, pitch, dist2D };
}

function distanceFromEyesToEntityBox(eyePos, entity) {
  const w = (entity.width || 0.6) / 2;
  const h = entity.height || 1.8;
  const cx = clamp(eyePos.x, entity.position.x - w, entity.position.x + w);
  const cy = clamp(eyePos.y, entity.position.y, entity.position.y + h);
  const cz = clamp(eyePos.z, entity.position.z - w, entity.position.z + w);
  return Math.hypot(eyePos.x - cx, eyePos.y - cy, eyePos.z - cz);
}

function closestPointOnEntityBox(eyePos, entity) {
  const w = (entity.width || 0.6) / 2;
  const h = entity.height || 1.8;
  return new Vec3(
    clamp(eyePos.x, entity.position.x - w, entity.position.x + w),
    clamp(eyePos.y, entity.position.y, entity.position.y + h),
    clamp(eyePos.z, entity.position.z - w, entity.position.z + w)
  );
}

function sightBlockMatcher(block, iter) {
  if (!block || !block.shapes || block.shapes.length === 0) return false;
  if (block.name.includes('glass') || block.name.includes('leaves') || block.name === 'iron_bars') {
    return false;
  }
  if (block.name.includes('door') || block.name.includes('fence_gate')) {
    const props = typeof block.getProperties === 'function' ? block.getProperties() : null;
    if (props && props.open === true) return false;
  }
  if (block.transparent && !block.name.includes('door')) return false;
  return Boolean(iter.intersect(block.shapes, block.position));
}

function attackBlockMatcher(block, iter) {
  if (!block || !block.shapes || block.shapes.length === 0) return false;
  if (block.name.includes('door') || block.name.includes('fence_gate')) {
    const props = typeof block.getProperties === 'function' ? block.getProperties() : null;
    if (props && props.open === true) return false;
  }
  return Boolean(iter.intersect(block.shapes, block.position));
}

function rayClear(world, from, to, matcher) {
  if (!world || typeof world.raycast !== 'function') return true;
  const delta = to.minus(from);
  const dist = delta.norm();
  if (dist < 0.15) return true;
  const hit = world.raycast(from, delta.scaled(1 / dist), dist - 0.1, matcher);
  return hit === null;
}

function hasSightLine(bot, eyePos, entity) {
  const aimPos = getEntityAimPos(entity);
  if (rayClear(bot.world, eyePos, aimPos, sightBlockMatcher)) return true;
  const headPos = entity.position.offset(0, (entity.height || 1.8) * 0.92, 0);
  return rayClear(bot.world, eyePos, headPos, sightBlockMatcher);
}

function hasAttackLineOfSight(bot, eyePos, entity) {
  const aimPos = getEntityAimPos(entity);
  if (rayClear(bot.world, eyePos, aimPos, attackBlockMatcher)) return true;
  const boxPoint = closestPointOnEntityBox(eyePos, entity);
  return rayClear(bot.world, eyePos, boxPoint, attackBlockMatcher);
}

function isValidCombatTarget(bot, entity) {
  if (!entity || entity === bot.entity || entity.isValid === false) return false;
  if (!entity.position || !Number.isFinite(entity.position.x)) return false;
  if (!VALID_TARGET_TYPES.has(entity.type)) return false;
  if (entity.type === 'player') {
    if (entity.username && entity.username === bot.username) return false;
    const playerInfo = entity.username ? bot.players?.[entity.username] : null;
    if (playerInfo && playerInfo.gamemode === 3) return false; // spectator
  }
  return true;
}

function getEntityDisplayName(entity) {
  return entity.username || entity.displayName || entity.name || `entity#${entity.id}`;
}

function canSeeEntity(bot, eyePos, entity, maxSightDist = 28) {
  const aimPos = getEntityAimPos(entity);
  const dx = aimPos.x - eyePos.x;
  const dy = aimPos.y - eyePos.y;
  const dz = aimPos.z - eyePos.z;
  const dist3D = Math.hypot(dx, dy, dz);
  if (dist3D > maxSightDist) return false;

  // Within close proximity (5.5 blocks), peripheral awareness applies (360°),
  // otherwise require being inside ~150° forward cone.
  if (dist3D > 5.5) {
    const dist2D = Math.hypot(dx, dz);
    if (dist2D > 1e-4) {
      const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
      const lookX = -Math.sin(yaw);
      const lookZ = -Math.cos(yaw);
      const dot = (dx / dist2D) * lookX + (dz / dist2D) * lookZ;
      if (dot < 0.25) return false; // outside ~150° FOV
    }
  }

  return hasSightLine(bot, eyePos, entity);
}

function selectBestVisibleTarget(bot, maxSightDist = 28) {
  const eyePos = getEyePos(bot);
  const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const lookX = -Math.sin(yaw);
  const lookZ = -Math.cos(yaw);

  let bestEntity = null;
  let bestScore = -Infinity;

  for (const entity of Object.values(bot.entities)) {
    if (!isValidCombatTarget(bot, entity)) continue;
    if (!canSeeEntity(bot, eyePos, entity, maxSightDist)) continue;

    const aimPos = getEntityAimPos(entity);
    const dx = aimPos.x - eyePos.x;
    const dy = aimPos.y - eyePos.y;
    const dz = aimPos.z - eyePos.z;
    const dist3D = Math.hypot(dx, dy, dz);
    const dist2D = Math.hypot(dx, dz);

    const alignment = dist2D > 1e-4 ? (dx / dist2D) * lookX + (dz / dist2D) * lookZ : 1;
    const priority = TYPE_PRIORITY[entity.type] ?? 0;

    // Higher score = better target: prefers priority types, closer targets, centered in view
    const score = priority * 8 - dist3D + alignment * 2.5;
    if (score > bestScore) {
      bestScore = score;
      bestEntity = entity;
    }
  }

  return bestEntity;
}

const UUID_REGEX = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function normalizeUuid(str) {
  return String(str).toLowerCase().replace(/-/g, '');
}

function parseForcedTargetList(input) {
  const tokens = Array.isArray(input)
    ? input.map((v) => String(v).trim()).filter(Boolean)
    : String(input || '')
        .split(/[\s,]+/)
        .map((v) => v.trim())
        .filter(Boolean);

  const names = new Set();
  const uuids = new Set();
  const raw = [];
  const seenKeys = new Set();

  for (const token of tokens) {
    if (UUID_REGEX.test(token)) {
      const norm = normalizeUuid(token);
      if (!seenKeys.has(`u:${norm}`)) {
        seenKeys.add(`u:${norm}`);
        uuids.add(norm);
        raw.push(token);
      }
    } else {
      const norm = token.toLowerCase();
      if (!seenKeys.has(`n:${norm}`)) {
        seenKeys.add(`n:${norm}`);
        names.add(norm);
        raw.push(token);
      }
    }
  }

  return { names, uuids, raw, size: names.size + uuids.size };
}

function entityMatchesForcedTargets(bot, entity, forced) {
  if (!forced || forced.size === 0 || !entity) return false;
  if (entity.username && forced.names.has(entity.username.toLowerCase())) {
    return true;
  }
  if (entity.uuid && forced.uuids.has(normalizeUuid(entity.uuid))) {
    return true;
  }
  if (entity.username && bot?.players?.[entity.username]?.uuid) {
    const playerUuid = bot.players[entity.username].uuid;
    if (forced.uuids.has(normalizeUuid(playerUuid))) {
      return true;
    }
  }
  return false;
}

function selectBestForcedTarget(bot, forced) {
  if (!forced || forced.size === 0 || !bot?.entity?.position) return null;
  const eyePos = getEyePos(bot);
  const candidates = new Set(Object.values(bot.entities || {}));
  if (bot.players) {
    for (const player of Object.values(bot.players)) {
      if (player && player.entity) candidates.add(player.entity);
    }
  }

  let bestEntity = null;
  let bestDist = Infinity;

  for (const entity of candidates) {
    if (!isValidCombatTarget(bot, entity)) continue;
    if (!entityMatchesForcedTargets(bot, entity, forced)) continue;

    const aimPos = getEntityAimPos(entity);
    const dist = Math.hypot(
      aimPos.x - eyePos.x,
      aimPos.y - eyePos.y,
      aimPos.z - eyePos.z
    );
    if (dist < bestDist) {
      bestDist = dist;
      bestEntity = entity;
    }
  }

  return bestEntity;
}

function getWeaponCooldownMs(bot) {
  const held = bot.heldItem;
  if (!held || !held.name) return 520;
  if (held.name.includes('_sword')) return 625;
  if (held.name.includes('_axe')) return 1000;
  if (held.name.includes('_pickaxe')) return 835;
  if (held.name.includes('_shovel')) return 1000;
  if (held.name === 'trident') return 910;
  return 520;
}

function createHunterAI(bot, options = {}) {
  const sightRange = options.sightRange ?? 28;
  const attackReach = options.attackReach ?? 2.85;
  const tickMs = options.tickMs ?? 50;

  let running = false;
  let loopPromise = null;

  const memory = {
    targetId: null,
    name: '',
    lastPos: null,
    lastSeenAt: 0,
    lostSince: 0,
    path: [],
    pathIndex: 0,
    lastPathGoal: null,
    lastRepathAt: 0,
    lastUnreachableLogAt: 0
  };

  const roam = {
    goal: null,
    path: [],
    pathIndex: 0,
    lastRepathAt: 0,
    pauseUntil: 0,
    preferredYaw: null,
    scanYawOffset: 0,
    nextScanChangeAt: 0
  };

  const flee = {
    until: 0,
    path: [],
    pathIndex: 0,
    lastRepathAt: 0,
    threatDir: null,
    threatPos: null,
    lastDamageAt: 0
  };

  const tempBlocked = new Map();
  const trapEscape = {
    until: 0,
    yaw: 0,
    dirX: 0,
    dirZ: 0,
    attempts: 0,
    lastCheckPos: null,
    lastCheckAt: 0
  };

  const waterEscape = {
    active: false,
    path: [],
    pathIndex: 0,
    lastRepathAt: 0,
    lastProgressPos: null,
    lastProgressAt: 0,
    fallbackYaw: null,
    blocked: new Map()
  };

  let lastKnownHealth = Number.isFinite(bot.health) ? bot.health : null;
  let attackCooldownUntil = 0;
  let lastProgressCheckAt = 0;
  let lastProgressPos = null;
  let lastMoveCommandDir = null;
  let strafeEscapeUntil = 0;
  let strafeEscapeDir = 'left';
  let jumpCooldownUntil = 0;
  let forcedTargets = parseForcedTargetList(options.forcedTargets || []);

  function hasForcedTargets() {
    return forcedTargets.size > 0;
  }

  function setForcedTargets(input) {
    forcedTargets = parseForcedTargetList(input);
    if (hasForcedTargets()) {
      clearFlee();
      if (memory.targetId !== null) {
        const tracked = bot.entities[memory.targetId];
        if (!tracked || !entityMatchesForcedTargets(bot, tracked, forcedTargets)) {
          clearTargetMemory(`Сброс текущей цели (${memory.name}) — задана принудительная охота.`);
        }
      }
      clearRoam();
    }
    return forcedTargets.raw.slice();
  }

  function clearTargetMemory(reasonText) {
    if (memory.targetId !== null && reasonText) {
      console.log(`[AI] ${reasonText}`);
    }
    memory.targetId = null;
    memory.name = '';
    memory.lastPos = null;
    memory.lastSeenAt = 0;
    memory.lostSince = 0;
    memory.path = [];
    memory.pathIndex = 0;
    memory.lastPathGoal = null;
    memory.lastRepathAt = 0;
  }

  function clearRoam() {
    roam.goal = null;
    roam.path = [];
    roam.pathIndex = 0;
    roam.lastRepathAt = 0;
    roam.pauseUntil = 0;
  }

  function clearFlee() {
    flee.until = 0;
    flee.path = [];
    flee.pathIndex = 0;
    flee.lastRepathAt = 0;
    flee.threatDir = null;
    flee.threatPos = null;
  }

  function clearTrapEscape() {
    trapEscape.until = 0;
    trapEscape.attempts = 0;
    trapEscape.lastCheckPos = null;
    trapEscape.lastCheckAt = 0;
  }

  function clearWaterEscape() {
    waterEscape.active = false;
    waterEscape.path = [];
    waterEscape.pathIndex = 0;
    waterEscape.lastRepathAt = 0;
    waterEscape.lastProgressPos = null;
    waterEscape.lastProgressAt = 0;
    waterEscape.fallbackYaw = null;
    waterEscape.blocked.clear();
  }

  function getActiveWaterBlockedKeys(now) {
    if (waterEscape.blocked.size === 0) return null;
    for (const [k, exp] of waterEscape.blocked.entries()) {
      if (now >= exp) waterEscape.blocked.delete(k);
    }
    return waterEscape.blocked.size > 0 ? new Set(waterEscape.blocked.keys()) : null;
  }

  function isBotInWater(myPos) {
    if (bot.entity.isInWater) return true;
    const feetBlock = bot.blockAt(myPos);
    if (isWaterBlock(feetBlock)) return true;
    const shinBlock = bot.blockAt(myPos.offset(0, 0.25, 0));
    return isWaterBlock(shinBlock);
  }

  function isWaterAhead(myPos, dirX, dirZ, dist = 0.9) {
    const dir = normalize2D(dirX, dirZ);
    if (!dir) return false;
    const tx = Math.floor(myPos.x + dir.x * dist);
    const ty = Math.floor(myPos.y + 0.1);
    const tz = Math.floor(myPos.z + dir.z * dist);
    const b0 = bot.blockAt(new Vec3(tx, ty, tz));
    if (isWaterBlock(b0)) return true;
    if (isPassable(b0)) {
      const b1 = bot.blockAt(new Vec3(tx, ty - 1, tz));
      if (isWaterBlock(b1)) return true;
      if (isPassable(b1)) {
        const b2 = bot.blockAt(new Vec3(tx, ty - 2, tz));
        if (isWaterBlock(b2)) return true;
      }
    }
    return false;
  }

  function getActiveBlockedKeys(now) {
    if (tempBlocked.size === 0) return null;
    for (const [k, exp] of tempBlocked.entries()) {
      if (now >= exp) tempBlocked.delete(k);
    }
    return tempBlocked.size > 0 ? new Set(tempBlocked.keys()) : null;
  }

  function markTrapCellAhead(myPos, dirX, dirZ, now) {
    const bx = Math.floor(myPos.x + dirX * 0.9);
    const by = Math.floor(myPos.y);
    const bz = Math.floor(myPos.z + dirZ * 0.9);
    const curX = Math.floor(myPos.x);
    const curZ = Math.floor(myPos.z);
    if (bx === curX && bz === curZ) return;
    const expiresAt = now + 8000;
    tempBlocked.set(`${bx},${by},${bz}`, expiresAt);
    tempBlocked.set(`${bx},${by + 1},${bz}`, expiresAt);
  }

  function triggerTrapTurnaround(myPos, now, blockedDir) {
    // Never trigger trap turnaround while in water — let water escape swim out uninterrupted
    if (waterEscape.active || isBotInWater(myPos)) return;

    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const bx = blockedDir ? blockedDir.x : -Math.sin(yaw);
    const bz = blockedDir ? blockedDir.z : -Math.cos(yaw);

    markTrapCellAhead(myPos, bx, bz, now);

    // Default: turn 180 degrees away from blocked direction; if still boxed in, rotate +/-90 deg
    let escapeYaw = Math.atan2(bx, bz); // atan2(-(-bx), -(-bz)) = opposite yaw
    if (trapEscape.attempts > 0) {
      const sideOffset = trapEscape.attempts % 2 === 1 ? Math.PI / 2 : -Math.PI / 2;
      escapeYaw = normalizeAngle(trapEscape.yaw + sideOffset);
    }

    trapEscape.until = now + 950;
    trapEscape.yaw = escapeYaw;
    trapEscape.dirX = -Math.sin(escapeYaw);
    trapEscape.dirZ = -Math.cos(escapeYaw);
    trapEscape.attempts += 1;
    trapEscape.lastCheckPos = myPos.clone();
    trapEscape.lastCheckAt = now;

    clearRoam();
    roam.preferredYaw = escapeYaw;
    memory.path = [];
    memory.pathIndex = 0;
    memory.lastRepathAt = 0;
    flee.path = [];
    flee.pathIndex = 0;
    flee.lastRepathAt = 0;

    console.log('[AI] Команда идти не дала движения — разворачиваюсь (защита от ловушки)!');
  }

  function clearMovementControls() {
    if (!bot) return;
    bot.setControlState('forward', false);
    bot.setControlState('back', false);
    bot.setControlState('left', false);
    bot.setControlState('right', false);
    bot.setControlState('sprint', false);
    bot.setControlState('jump', false);
  }

  function findNearbyEnemy(maxDist) {
    const myPos = bot.entity?.position;
    if (!myPos) return null;
    let closest = null;
    let closestDist = maxDist;
    for (const entity of Object.values(bot.entities)) {
      if (!isValidCombatTarget(bot, entity)) continue;
      const d = myPos.distanceTo(entity.position);
      if (d <= closestDist) {
        closestDist = d;
        closest = entity;
      }
    }
    return closest;
  }

  function findIncomingProjectile(myPos, maxDist = 7.0) {
    let best = null;
    let bestDist = maxDist;
    for (const entity of Object.values(bot.entities)) {
      if (!entity || entity.isValid === false || !entity.position) continue;
      if (entity.type !== 'projectile' && !DANGEROUS_PROJECTILES.has(entity.name)) continue;
      const d = myPos.distanceTo(entity.position);
      if (d > bestDist) continue;
      if (entity.velocity) {
        const vx = entity.velocity.x;
        const vz = entity.velocity.z;
        const speed2D = Math.hypot(vx, vz);
        if (speed2D > 0.05) {
          const toBotX = myPos.x - entity.position.x;
          const toBotZ = myPos.z - entity.position.z;
          const approaching = toBotX * vx + toBotZ * vz > 0;
          if (!approaching) continue;
        }
      }
      bestDist = d;
      best = entity;
    }
    return best;
  }

  function estimateThreatFromDamage(source) {
    const myPos = bot.entity?.position;
    if (!myPos) return { threatDir: null, threatPos: null };

    if (source && source !== bot.entity && source.position && Number.isFinite(source.position.x)) {
      const dir = normalize2D(source.position.x - myPos.x, source.position.z - myPos.z);
      return { threatDir: dir, threatPos: source.position.clone() };
    }

    // Check nearby projectiles (arrows / fireballs / tridents)
    let nearestProj = null;
    let nearestProjDist = 9.0;
    for (const entity of Object.values(bot.entities)) {
      if (!entity || !entity.position) continue;
      if (entity.type !== 'projectile' && !DANGEROUS_PROJECTILES.has(entity.name)) continue;
      const d = myPos.distanceTo(entity.position);
      if (d < nearestProjDist) {
        nearestProjDist = d;
        nearestProj = entity;
      }
    }

    if (nearestProj) {
      const vel = nearestProj.velocity;
      if (vel && Math.hypot(vel.x, vel.z) > 0.05) {
        // Projectile flew from -vel toward bot
        const dir = normalize2D(-vel.x, -vel.z);
        const estPos = dir ? myPos.offset(dir.x * 14, 0, dir.z * 14) : nearestProj.position.clone();
        return { threatDir: dir, threatPos: estPos };
      }
      const dir = normalize2D(nearestProj.position.x - myPos.x, nearestProj.position.z - myPos.z);
      return { threatDir: dir, threatPos: nearestProj.position.clone() };
    }

    // Fallback: knockback pushes away from attacker, so threat is opposite to bot velocity
    const bVel = bot.entity.velocity;
    if (bVel && Math.hypot(bVel.x, bVel.z) > 0.04) {
      const dir = normalize2D(-bVel.x, -bVel.z);
      const estPos = dir ? myPos.offset(dir.x * 14, 0, dir.z * 14) : null;
      return { threatDir: dir, threatPos: estPos };
    }

    return { threatDir: null, threatPos: null };
  }

  function pickSmartFleePath(myPos, threatDir, threatPos) {
    const awayAngle = threatDir ? Math.atan2(-threatDir.z, -threatDir.x) : null;
    const angles = awayAngle !== null
      ? [0, 0.55, -0.55, 1.05, -1.05, 1.57, -1.57, 2.35, -2.35].map((off) => awayAngle + off)
      : [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (i * Math.PI) / 4);

    const blockedKeys = getActiveBlockedKeys(Date.now());
    let bestPath = null;
    let bestScore = -Infinity;

    for (const ang of angles) {
      const gx = Math.floor(myPos.x + Math.cos(ang) * 13);
      const gz = Math.floor(myPos.z + Math.sin(ang) * 13);
      const res = findPath((p) => bot.blockAt(p), myPos, new Vec3(gx + 0.5, myPos.y, gz + 0.5), {
        maxNodes: 750,
        goalRadius: 2.0,
        allowPartial: true,
        allowParkour: true,
        blockedKeys
      });
      if (res.path.length < 2) continue;

      const last = res.path[res.path.length - 1];
      const endPos = new Vec3(last.x + 0.5, last.standY, last.z + 0.5);
      const distMoved = Math.hypot(endPos.x - myPos.x, endPos.z - myPos.z);
      let score = distMoved * 1.2;

      if (threatDir) {
        const moveDir = normalize2D(endPos.x - myPos.x, endPos.z - myPos.z);
        if (moveDir) {
          const awayDot = -(moveDir.x * threatDir.x + moveDir.z * threatDir.z);
          score += awayDot * 10;
        }
        // Slight zigzag preference to avoid running straight down an arrow line
        score += Math.abs(Math.sin(ang - awayAngle)) * 2.5;
      }

      if (threatPos) {
        const exposed = rayClear(bot.world, endPos.offset(0, 1.5, 0), threatPos.offset(0, 1.5, 0), sightBlockMatcher);
        if (!exposed) {
          score += 18; // Big bonus for breaking line-of-sight behind wall/cover
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPath = res.path;
      }
    }

    if (bestPath) {
      flee.path = bestPath;
      flee.pathIndex = 0;
      flee.lastRepathAt = Date.now();
      return true;
    }
    return false;
  }

  function handleSelfDamage(source) {
    if (!running || !bot || !bot.entity || !bot.entity.position) return;
    const now = Date.now();
    if (now - flee.lastDamageAt < 140) return;
    flee.lastDamageAt = now;

    // If we are already locked onto this exact melee/close source, keep fighting it
    if (memory.targetId !== null && source && source.id === memory.targetId) {
      return;
    }

    // If hit by a forced target, don't flee — lock on and hunt it
    if (hasForcedTargets() && source && isValidCombatTarget(bot, source) && entityMatchesForcedTargets(bot, source, forcedTargets)) {
      return;
    }

    const myPos = bot.entity.position;
    const nearby = findNearbyEnemy(6.5);
    const sourceIsClose = source && source.position && isValidCombatTarget(bot, source) && myPos.distanceTo(source.position) <= 6.5;

    // Only trigger smart flee when hit and nobody is nearby (e.g. arrows / ranged attacks)
    if (!nearby && !sourceIsClose) {
      const { threatDir, threatPos } = estimateThreatFromDamage(source);
      const wasFleeing = now < flee.until;
      flee.until = now + 4500;
      flee.threatDir = threatDir;
      flee.threatPos = threatPos;
      clearRoam();

      if (bot.blockAt(myPos)) {
        pickSmartFleePath(myPos, threatDir, threatPos);
      }
      if (!wasFleeing) {
        console.log('[AI] Получен урон (рядом никого нет) — умно убегаю за укрытие!');
      }
    }
  }

  function onEntityHurt(entity, source) {
    if (entity === bot.entity) {
      handleSelfDamage(source);
    }
  }

  function onHealthUpdate() {
    const h = bot.health;
    if (!Number.isFinite(h)) return;
    if (lastKnownHealth !== null && h < lastKnownHealth && h > 0) {
      handleSelfDamage(null);
    }
    lastKnownHealth = h;
  }

  function onEntityDead(entity) {
    if (entity && memory.targetId === entity.id) {
      const msg = hasForcedTargets()
        ? `Принудительная цель ${memory.name} убита! Продолжаю поиск...`
        : `Цель ${memory.name} убита!`;
      clearTargetMemory(msg);
    }
  }

  function onEntityGone(entity) {
    if (!entity || memory.targetId !== entity.id) return;
    const now = Date.now();
    const myPos = bot.entity?.position;
    if (myPos && memory.lastPos && myPos.distanceTo(memory.lastPos) < 6.5 && now - memory.lastSeenAt < 2500) {
      const msg = hasForcedTargets()
        ? `Принудительная цель ${memory.name} уничтожена/исчезла! Продолжаю поиск...`
        : `Цель ${memory.name} уничтожена!`;
      clearTargetMemory(msg);
    } else if (memory.lostSince === 0) {
      memory.lostSince = now;
    }
  }

  function steerAlongVector(dx, dz, allowSprint) {
    const dist2D = Math.hypot(dx, dz);
    if (dist2D < 0.05) {
      bot.setControlState('forward', false);
      bot.setControlState('back', false);
      bot.setControlState('left', false);
      bot.setControlState('right', false);
      bot.setControlState('sprint', false);
      return;
    }

    const nx = dx / dist2D;
    const nz = dz / dist2D;
    lastMoveCommandDir = { x: nx, z: nz };
    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const forwardX = -Math.sin(yaw);
    const forwardZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    const forwardDot = nx * forwardX + nz * forwardZ;
    const rightDot = nx * rightX + nz * rightZ;

    bot.setControlState('forward', forwardDot > 0.35);
    bot.setControlState('back', forwardDot < -0.35);
    bot.setControlState('right', rightDot > 0.35);
    bot.setControlState('left', rightDot < -0.35);
    bot.setControlState('sprint', Boolean(allowSprint && forwardDot > 0.72 && Math.abs(rightDot) < 0.5));
  }

  function stepLook(desiredYaw, desiredPitch, mode = 'nav') {
    const curYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const curPitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;

    const inCombat = mode === true || mode === 'combat';
    const isCalm = mode === 'calm';
    const maxYawStep = inCombat ? 0.48 : isCalm ? 0.075 : 0.22;
    const maxPitchStep = inCombat ? 0.35 : isCalm ? 0.055 : 0.14;

    let nextYaw = curYaw;
    if (desiredYaw !== null && Number.isFinite(desiredYaw)) {
      const diffYaw = normalizeAngle(desiredYaw - curYaw);
      const yawStep = Math.abs(diffYaw) <= maxYawStep ? diffYaw : Math.sign(diffYaw) * maxYawStep;
      nextYaw = curYaw + yawStep;
    }

    let nextPitch = curPitch;
    if (desiredPitch !== null && Number.isFinite(desiredPitch)) {
      const clampedPitch = clamp(desiredPitch, -Math.PI * 0.36, Math.PI * 0.36);
      const diffPitch = clampedPitch - curPitch;
      const pitchStep = Math.abs(diffPitch) <= maxPitchStep ? diffPitch : Math.sign(diffPitch) * maxPitchStep;
      nextPitch = curPitch + pitchStep;
    }

    if (Math.abs(nextYaw - curYaw) > 1e-4 || Math.abs(nextPitch - curPitch) > 1e-4) {
      bot.look(nextYaw, nextPitch, true).catch(() => {});
    }
  }

  function triggerJump(now) {
    if (!bot.entity.onGround && !bot.entity.isInWater) return;
    if (now < jumpCooldownUntil) return;
    bot.setControlState('jump', true);
    jumpCooldownUntil = now + 450;
    setTimeout(() => {
      if (bot && running && !waterEscape.active) bot.setControlState('jump', false);
    }, 240);
  }

  function advanceWaypoints(pathObj, myPos) {
    while (pathObj.pathIndex < pathObj.path.length) {
      const wp = pathObj.path[pathObj.pathIndex];
      const distXZ = Math.hypot(wp.x + 0.5 - myPos.x, wp.z + 0.5 - myPos.z);
      const dy = Math.abs(wp.standY - myPos.y);
      if (distXZ < 0.48 && dy < 1.25) {
        pathObj.pathIndex++;
      } else {
        break;
      }
    }
  }

  function followPath(pathObj, myPos, now, allowSprint) {
    advanceWaypoints(pathObj, myPos);
    if (pathObj.pathIndex >= pathObj.path.length) {
      clearMovementControls();
      return null;
    }

    const wp = pathObj.path[pathObj.pathIndex];
    const wpPos = new Vec3(wp.x + 0.5, wp.standY, wp.z + 0.5);

    // Smooth lookahead along straight flat segments
    let steerPos = wpPos;
    if (!wp.jump && pathObj.pathIndex + 1 < pathObj.path.length) {
      const nextWp = pathObj.path[pathObj.pathIndex + 1];
      if (!nextWp.jump && Math.abs(nextWp.standY - wp.standY) < 0.2) {
        const nextPos = new Vec3(nextWp.x + 0.5, nextWp.standY, nextWp.z + 0.5);
        if (hasClearDirectGround((p) => bot.blockAt(p), myPos, nextPos)) {
          steerPos = nextPos;
        }
      }
    }

    if (now < strafeEscapeUntil) {
      bot.setControlState('forward', true);
      bot.setControlState('back', false);
      bot.setControlState('left', strafeEscapeDir === 'left');
      bot.setControlState('right', strafeEscapeDir === 'right');
      bot.setControlState('sprint', false);
      triggerJump(now);
    } else {
      const dx = steerPos.x - myPos.x;
      const dz = steerPos.z - myPos.z;
      const sharpTurnAhead = wp.jump || (pathObj.pathIndex + 1 < pathObj.path.length && pathObj.path[pathObj.pathIndex + 1].jump);
      steerAlongVector(dx, dz, allowSprint && !sharpTurnAhead);

      if (wp.swim && myPos.y < wp.standY + 0.1) {
        bot.setControlState('jump', true);
      } else {
        if (now >= jumpCooldownUntil) {
          bot.setControlState('jump', false);
        }
        if (wp.jump) {
          const distXZ = Math.hypot(wpPos.x - myPos.x, wpPos.z - myPos.z);
          if (distXZ < 1.65) {
            triggerJump(now);
          }
        }
      }
    }

    const lookIdx = Math.min(pathObj.pathIndex + 2, pathObj.path.length - 1);
    const lookWp = pathObj.path[lookIdx];
    return new Vec3(lookWp.x + 0.5, lookWp.standY, lookWp.z + 0.5);
  }

  function handleStuckCheck(myPos, now, isTryingToMove, onStuck) {
    if (waterEscape.active || isBotInWater(myPos)) {
      lastProgressPos = myPos.clone();
      lastProgressCheckAt = now;
      return;
    }
    if (!isTryingToMove || !lastProgressPos) {
      lastProgressPos = myPos.clone();
      lastProgressCheckAt = now;
      return;
    }
    if (now - lastProgressCheckAt < 550) return;

    const movedXZ = Math.hypot(myPos.x - lastProgressPos.x, myPos.z - lastProgressPos.z);
    lastProgressPos = myPos.clone();
    lastProgressCheckAt = now;

    if (movedXZ < 0.12) {
      triggerTrapTurnaround(myPos, now, lastMoveCommandDir);
      if (onStuck) onStuck();
    } else {
      trapEscape.attempts = 0;
    }
  }

  function pickNewRoamGoal(myPos) {
    const blockedKeys = getActiveBlockedKeys(Date.now());
    const prefYaw = roam.preferredYaw;
    roam.preferredYaw = null;
    const prefPolar = prefYaw !== null
      ? Math.atan2(-Math.cos(prefYaw), -Math.sin(prefYaw))
      : null;

    const ranges = [
      { minDist: 5, span: 5, minNodes: 2 },
      { minDist: 3, span: 4, minNodes: 1 }
    ];
    for (const cfg of ranges) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const angle = (prefPolar !== null && attempt < 6)
          ? prefPolar + (Math.random() - 0.5) * 1.9
          : Math.random() * Math.PI * 2;
        const dist = cfg.minDist + Math.random() * cfg.span;
        const gx = Math.floor(myPos.x + Math.cos(angle) * dist);
        const gz = Math.floor(myPos.z + Math.sin(angle) * dist);
        const candidate = new Vec3(gx + 0.5, myPos.y, gz + 0.5);
        const res = findPath((p) => bot.blockAt(p), myPos, candidate, {
          maxNodes: 700,
          goalRadius: 1.5,
          allowPartial: true,
          allowParkour: false,
          blockedKeys
        });
        if (res.path.length >= cfg.minNodes) {
          const last = res.path[res.path.length - 1];
          roam.goal = new Vec3(last.x + 0.5, last.standY, last.z + 0.5);
          roam.path = res.path;
          roam.pathIndex = 0;
          roam.lastRepathAt = Date.now();
          return true;
        }
      }
    }
    return false;
  }

  async function tick() {
    if (!bot || !bot.entity || !bot.entity.position) return;
    const myPos = bot.entity.position;
    if (!bot.blockAt(myPos)) return; // chunk not loaded yet

    const now = Date.now();
    const eyePos = getEyePos(bot);

    // -2. Fear of water: panic-escape to nearest dry land WITHOUT triggering trap turnaround
    if (isBotInWater(myPos)) {
      if (!waterEscape.active) {
        waterEscape.active = true;
        waterEscape.path = [];
        waterEscape.pathIndex = 0;
        waterEscape.lastRepathAt = 0;
        waterEscape.lastProgressPos = myPos.clone();
        waterEscape.lastProgressAt = now;
        waterEscape.fallbackYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
        waterEscape.blocked.clear();
        strafeEscapeUntil = 0;
        clearRoam();
        clearFlee();
        clearTrapEscape();
        console.log('[AI] Я в воде! Срочно выбираюсь на сушу!');
      }

      // Keep dry-land stuck detector reset while swimming
      lastProgressPos = myPos.clone();
      lastProgressCheckAt = now;

      if (waterEscape.pathIndex >= waterEscape.path.length || now - waterEscape.lastRepathAt > 1500) {
        const res = findPathToDryLand((p) => bot.blockAt(p), myPos, {
          maxNodes: 600,
          blockedKeys: getActiveWaterBlockedKeys(now)
        });
        waterEscape.lastRepathAt = now;
        waterEscape.path = res.path;
        waterEscape.pathIndex = 0;
      }

      // Advance intermediate water waypoints, but keep steering onto the final dry bank until actually dry
      while (waterEscape.pathIndex < waterEscape.path.length) {
        const wp = waterEscape.path[waterEscape.pathIndex];
        const isFinalDry = !wp.swim && waterEscape.pathIndex === waterEscape.path.length - 1;
        if (isFinalDry) break;
        const distXZ = Math.hypot(wp.x + 0.5 - myPos.x, wp.z + 0.5 - myPos.z);
        const dy = Math.abs(wp.standY - myPos.y);
        if (distXZ < 0.5 && dy < 1.25) {
          waterEscape.pathIndex++;
        } else {
          break;
        }
      }

      if (waterEscape.pathIndex < waterEscape.path.length) {
        const wp = waterEscape.path[waterEscape.pathIndex];
        const dx = wp.x + 0.5 - myPos.x;
        const dz = wp.z + 0.5 - myPos.z;
        const climbingOut = !wp.swim || wp.standY > myPos.y + 0.1 || wp.jump;
        // Disable sprint when climbing onto a bank so we don't enter horizontal swim-dive pose
        steerAlongVector(dx, dz, !climbingOut);
        bot.setControlState('jump', true);

        const lookIdx = Math.min(waterEscape.pathIndex + 1, waterEscape.path.length - 1);
        const lookWp = waterEscape.path[lookIdx];
        const ldx = lookWp.x + 0.5 - eyePos.x;
        const ldz = lookWp.z + 0.5 - eyePos.z;
        const yaw = Math.hypot(ldx, ldz) > 0.15 ? Math.atan2(-ldx, -ldz) : bot.entity.yaw;
        stepLook(yaw, climbingOut ? -0.1 : -0.02, 'combat');
      } else {
        // Fallback if surrounded by deep water or tall walls: float up and swim along fallbackYaw
        const fbYaw = waterEscape.fallbackYaw ?? (Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0);
        waterEscape.fallbackYaw = fbYaw;
        stepLook(fbYaw, -0.05, 'combat');
        bot.setControlState('forward', true);
        bot.setControlState('back', false);
        bot.setControlState('left', false);
        bot.setControlState('right', false);
        bot.setControlState('sprint', false);
        bot.setControlState('jump', true);
      }

      // Dedicated 3D water progress check (never invokes trapEscape or blacklists shore in tempBlocked)
      if (!waterEscape.lastProgressPos) {
        waterEscape.lastProgressPos = myPos.clone();
        waterEscape.lastProgressAt = now;
      } else if (now - waterEscape.lastProgressAt >= 1400) {
        const moved3D = myPos.distanceTo(waterEscape.lastProgressPos);
        waterEscape.lastProgressPos = myPos.clone();
        waterEscape.lastProgressAt = now;
        if (moved3D < 0.18) {
          if (waterEscape.pathIndex < waterEscape.path.length) {
            const stuckWp = waterEscape.path[waterEscape.pathIndex];
            waterEscape.blocked.set(`${stuckWp.x},${stuckWp.y},${stuckWp.z}`, now + 3500);
          }
          waterEscape.path = [];
          waterEscape.pathIndex = 0;
          waterEscape.lastRepathAt = 0;
          waterEscape.fallbackYaw = normalizeAngle((waterEscape.fallbackYaw ?? 0) + Math.PI / 2);
        }
      }
      return;
    } else if (waterEscape.active) {
      clearWaterEscape();
      clearTrapEscape();
      lastProgressPos = myPos.clone();
      lastProgressCheckAt = now;
      bot.setControlState('jump', false);
      console.log('[AI] Выбрался на сушу!');
    }

    // -1. Trap protection: bot sent move command but did not move -> turn around & back out
    if (now < trapEscape.until) {
      if (isWaterAhead(myPos, trapEscape.dirX, trapEscape.dirZ)) {
        const sideOffset = trapEscape.attempts % 2 === 1 ? Math.PI / 2 : -Math.PI / 2;
        trapEscape.yaw = normalizeAngle(trapEscape.yaw + sideOffset);
        trapEscape.dirX = -Math.sin(trapEscape.yaw);
        trapEscape.dirZ = -Math.cos(trapEscape.yaw);
        trapEscape.attempts += 1;
      }
      stepLook(trapEscape.yaw, 0, 'combat');
      steerAlongVector(trapEscape.dirX, trapEscape.dirZ, false);
      lastProgressPos = myPos.clone();
      lastProgressCheckAt = now;

      if (trapEscape.lastCheckPos && now - trapEscape.lastCheckAt >= 500) {
        const movedXZ = Math.hypot(
          myPos.x - trapEscape.lastCheckPos.x,
          myPos.z - trapEscape.lastCheckPos.z
        );
        trapEscape.lastCheckPos = myPos.clone();
        trapEscape.lastCheckAt = now;
        if (movedXZ < 0.1) {
          // Boxed in behind as well: rotate 90 degrees and hop to find open exit
          const sideOffset = trapEscape.attempts % 2 === 1 ? Math.PI / 2 : -Math.PI / 2;
          trapEscape.yaw = normalizeAngle(trapEscape.yaw + sideOffset);
          trapEscape.dirX = -Math.sin(trapEscape.yaw);
          trapEscape.dirZ = -Math.cos(trapEscape.yaw);
          trapEscape.attempts += 1;
          triggerJump(now);
        }
      }
      return;
    }

    // 0. Smart Flee mode (taking ranged / arrow damage with nobody nearby)
    if (now < flee.until) {
      const closeThreat = findNearbyEnemy(4.2);
      const forcedVisible = hasForcedTargets() ? selectBestForcedTarget(bot, forcedTargets) : null;
      if (forcedVisible || (closeThreat && canSeeEntity(bot, eyePos, closeThreat, 4.5))) {
        clearFlee();
      } else {
        // Active projectile sidestep/jump if an arrow is currently flying toward the bot
        const incoming = findIncomingProjectile(myPos, 7.0);
        if (incoming && now >= strafeEscapeUntil) {
          strafeEscapeDir = strafeEscapeDir === 'left' ? 'right' : 'left';
          strafeEscapeUntil = now + 260;
          triggerJump(now);
        }

        if (flee.pathIndex >= flee.path.length || now - flee.lastRepathAt > 1200) {
          pickSmartFleePath(myPos, flee.threatDir, flee.threatPos);
        }

        const fleeLook = followPath(flee, myPos, now, true);
        if (fleeLook) {
          const pathLookPos = new Vec3(
            fleeLook.x,
            eyePos.y + clamp((fleeLook.y + 1.5 - eyePos.y) * 0.3, -0.25, 0.25),
            fleeLook.z
          );
          const angles = computeLookAngles(eyePos, pathLookPos, { minDistForPitch: 1.0, maxPitch: 0.22 });
          stepLook(angles.yaw, angles.pitch, 'nav');

          handleStuckCheck(myPos, now, true, () => {
            pickSmartFleePath(myPos, flee.threatDir, flee.threatPos);
          });
        } else {
          clearMovementControls();
          pickSmartFleePath(myPos, flee.threatDir, flee.threatPos);
        }
        return;
      }
    } else if (flee.path.length > 0) {
      clearFlee();
    }

    // 1. Target memory & acquisition
    let targetEntity = null;
    if (memory.targetId !== null) {
      const tracked = bot.entities[memory.targetId];
      const matchesForced = !hasForcedTargets() || (tracked && entityMatchesForcedTargets(bot, tracked, forcedTargets));
      if (tracked && isValidCombatTarget(bot, tracked) && matchesForced) {
        targetEntity = tracked;
        memory.lastPos = tracked.position.clone();
        memory.lostSince = 0;
        if (hasSightLine(bot, eyePos, tracked)) {
          memory.lastSeenAt = now;
        }
      } else if (hasForcedTargets() && tracked && !matchesForced) {
        clearTargetMemory(`Сброс текущей цели (${memory.name}) — не в списке принудительных целей.`);
      } else {
        // Entity disappeared from bot.entities: either died or left tracking range
        if (memory.lostSince === 0) memory.lostSince = now;
        if (now - memory.lostSince > 3500 || (memory.lastPos && myPos.distanceTo(memory.lastPos) < 2.2)) {
          const msg = hasForcedTargets()
            ? `Принудительная цель ${memory.name} потеряна / мертва. Продолжаю поиск...`
            : `Цель ${memory.name} потеряна / мертва.`;
          clearTargetMemory(msg);
        }
      }
    }

    if (memory.targetId === null) {
      const seenTarget = hasForcedTargets()
        ? selectBestForcedTarget(bot, forcedTargets)
        : selectBestVisibleTarget(bot, sightRange);
      if (seenTarget) {
        memory.targetId = seenTarget.id;
        memory.name = getEntityDisplayName(seenTarget);
        memory.lastPos = seenTarget.position.clone();
        memory.lastSeenAt = now;
        memory.lostSince = 0;
        memory.path = [];
        memory.pathIndex = 0;
        memory.lastRepathAt = 0;
        clearRoam();
        targetEntity = seenTarget;
        const prefix = hasForcedTargets() ? 'Обнаружена принудительная цель' : 'Увидел и запомнил цель';
        console.log(`[AI] ${prefix}: ${memory.name} (dist=${myPos.distanceTo(seenTarget.position).toFixed(1)})`);
      }
    }

    // 2. Chase & Combat mode (locked target or investigating lastPos)
    if (memory.targetId !== null && memory.lastPos) {
      const goalPos = targetEntity ? targetEntity.position : memory.lastPos;
      const sightToTarget = targetEntity ? hasSightLine(bot, eyePos, targetEntity) : false;
      const boxDist = targetEntity ? distanceFromEyesToEntityBox(eyePos, targetEntity) : Infinity;
      const attackLOS = targetEntity && boxDist <= attackReach ? hasAttackLineOfSight(bot, eyePos, targetEntity) : false;

      // 2a. Melee range engagement
      if (targetEntity && boxDist <= attackReach && attackLOS) {
        const aimPos = getEntityAimPos(targetEntity);
        const angles = computeLookAngles(eyePos, aimPos, { minDistForPitch: 0.65, maxPitch: Math.PI * 0.36 });

        // Keep comfortable spacing so we don't clip inside target & look straight down
        const dist2D = Math.hypot(targetEntity.position.x - myPos.x, targetEntity.position.z - myPos.z);
        let meleeMoving = false;
        if (dist2D < 0.85) {
          const bx = myPos.x - targetEntity.position.x;
          const bz = myPos.z - targetEntity.position.z;
          if (!isWaterAhead(myPos, bx, bz)) {
            steerAlongVector(bx, bz, false);
            meleeMoving = true;
          } else {
            clearMovementControls();
          }
        } else if (boxDist > 2.25) {
          const fx = targetEntity.position.x - myPos.x;
          const fz = targetEntity.position.z - myPos.z;
          if (!isWaterAhead(myPos, fx, fz)) {
            steerAlongVector(fx, fz, false);
            meleeMoving = true;
          } else {
            clearMovementControls();
          }
        } else {
          clearMovementControls();
        }

        stepLook(angles.yaw, angles.pitch, true);

        const curYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
        const curPitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
        const yawErr = angles.yaw !== null ? Math.abs(normalizeAngle(angles.yaw - curYaw)) : 0;
        const pitchErr = Math.abs(angles.pitch - curPitch);

        if (now >= attackCooldownUntil && yawErr < 0.32 && pitchErr < 0.38) {
          try {
            if (angles.yaw !== null) {
              await bot.look(curYaw + normalizeAngle(angles.yaw - curYaw), angles.pitch, true);
            }
            bot.attack(targetEntity);
            attackCooldownUntil = now + getWeaponCooldownMs(bot);
          } catch (_) {}
        }

        handleStuckCheck(myPos, now, meleeMoving);
        return;
      }

      // 2b. Direct flat ground pursuit when very close and clear
      if (
        targetEntity &&
        sightToTarget &&
        myPos.distanceTo(goalPos) <= 5.5 &&
        hasClearDirectGround((p) => bot.blockAt(p), myPos, goalPos)
      ) {
        const dx = goalPos.x - myPos.x;
        const dz = goalPos.z - myPos.z;
        steerAlongVector(dx, dz, true);

        const aimPos = getEntityAimPos(targetEntity);
        const angles = computeLookAngles(eyePos, aimPos, { minDistForPitch: 0.7, maxPitch: Math.PI * 0.35 });
        stepLook(angles.yaw, angles.pitch, true);
        handleStuckCheck(myPos, now, true, () => {
          memory.lastRepathAt = 0;
        });
        return;
      }

      // 2c. Full A* Pathfinding pursuit (maximum reachable approach)
      const goalMovedDist = memory.lastPathGoal ? memory.lastPathGoal.distanceTo(goalPos) : Infinity;
      const needRepath =
        memory.pathIndex >= memory.path.length ||
        now - memory.lastRepathAt > 650 ||
        (goalMovedDist > 1.4 && now - memory.lastRepathAt > 280);

      if (needRepath) {
        const res = findPath((p) => bot.blockAt(p), myPos, goalPos, {
          maxNodes: 1800,
          goalRadius: 1.75,
          allowPartial: true,
          allowParkour: true,
          blockedKeys: getActiveBlockedKeys(now)
        });
        memory.lastRepathAt = now;
        memory.lastPathGoal = goalPos.clone();
        if (res.path.length > 0) {
          memory.path = res.path;
          memory.pathIndex = 0;
        } else {
          memory.path = [];
          memory.pathIndex = 0;
          if (now - memory.lastUnreachableLogAt > 4000) {
            console.log(`[AI] Цель ${memory.name} труднодоступна (bestDist=${res.bestDist.toFixed(1)}), ищу обход...`);
            memory.lastUnreachableLogAt = now;
          }
        }
      }

      const lookWaypoint = followPath(memory, myPos, now, true);
      if (lookWaypoint) {
        if (targetEntity && (sightToTarget || myPos.distanceTo(goalPos) < 6.5)) {
          const aimPos = getEntityAimPos(targetEntity);
          const angles = computeLookAngles(eyePos, aimPos, { minDistForPitch: 0.7, maxPitch: Math.PI * 0.35 });
          stepLook(angles.yaw, angles.pitch, true);
        } else {
          // Navigating around obstacles: look ahead along path at eye height (never in floor/sky)
          const pathLookPos = new Vec3(lookWaypoint.x, eyePos.y + clamp((lookWaypoint.y + 1.5 - eyePos.y) * 0.35, -0.35, 0.35), lookWaypoint.z);
          const angles = computeLookAngles(eyePos, pathLookPos, { minDistForPitch: 1.0, maxPitch: 0.28 });
          stepLook(angles.yaw, angles.pitch, false);
        }
        handleStuckCheck(myPos, now, true, () => {
          memory.lastRepathAt = 0;
          memory.path = [];
        });
      } else {
        // Reached closest reachable point to an elevated/walled-off target: face target cleanly and wait/recheck
        clearMovementControls();
        if (targetEntity) {
          const aimPos = getEntityAimPos(targetEntity);
          const angles = computeLookAngles(eyePos, aimPos, { minDistForPitch: 0.7, maxPitch: Math.PI * 0.35 });
          stepLook(angles.yaw, angles.pitch, true);
        }
      }
      return;
    }

    // 3. Calm Free-Roam Patrol mode (no target: never swings/attacks, walks calmly)
    if (now < roam.pauseUntil) {
      clearMovementControls();
      if (now >= roam.nextScanChangeAt) {
        roam.scanYawOffset = (Math.random() - 0.5) * 0.9;
        roam.nextScanChangeAt = now + 1200 + Math.random() * 1200;
      }
      const baseYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
      stepLook(baseYaw + roam.scanYawOffset * 0.15, 0, 'calm');
      return;
    }

    if (!roam.goal || roam.pathIndex >= roam.path.length || now - roam.lastRepathAt > 8000) {
      if (!pickNewRoamGoal(myPos)) {
        clearMovementControls();
        const curYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
        stepLook(curYaw + 0.08, 0, 'calm');
        return;
      }
    }

    const lookWaypoint = followPath(roam, myPos, now, false);
    if (lookWaypoint) {
      if (now >= roam.nextScanChangeAt) {
        roam.scanYawOffset = (Math.random() - 0.5) * 0.45;
        roam.nextScanChangeAt = now + 2000 + Math.random() * 2000;
      }
      const dx = lookWaypoint.x - eyePos.x;
      const dz = lookWaypoint.z - eyePos.z;
      const baseYaw = Math.hypot(dx, dz) > 0.2 ? Math.atan2(-dx, -dz) : bot.entity.yaw;
      stepLook(baseYaw + roam.scanYawOffset, 0, 'calm');

      handleStuckCheck(myPos, now, true, () => {
        clearRoam();
      });
    } else {
      clearMovementControls();
      clearRoam();
      roam.pauseUntil = hasForcedTargets() ? now + 150 : now + 700 + Math.random() * 900;
    }
  }

  function onBotDeath() {
    clearMovementControls();
    clearTargetMemory('Бот погиб, сброс текущей цели.');
    clearRoam();
    clearFlee();
    clearTrapEscape();
    clearWaterEscape();
    tempBlocked.clear();
    lastKnownHealth = null;
  }

  function start() {
    if (running) return;
    running = true;
    lastKnownHealth = Number.isFinite(bot.health) ? bot.health : null;
    bot.on('entityDead', onEntityDead);
    bot.on('entityGone', onEntityGone);
    bot.on('entityHurt', onEntityHurt);
    bot.on('health', onHealthUpdate);
    bot.on('death', onBotDeath);

    loopPromise = (async () => {
      while (running && bot) {
        try {
          await tick();
        } catch (err) {
          console.error('[AI Ошибка]', err.message);
        }
        await new Promise((r) => setTimeout(r, tickMs));
      }
    })();
  }

  function stop() {
    running = false;
    bot.removeListener('entityDead', onEntityDead);
    bot.removeListener('entityGone', onEntityGone);
    bot.removeListener('entityHurt', onEntityHurt);
    bot.removeListener('health', onHealthUpdate);
    bot.removeListener('death', onBotDeath);
    clearMovementControls();
    clearTargetMemory();
    clearRoam();
    clearFlee();
    clearTrapEscape();
    clearWaterEscape();
    tempBlocked.clear();
  }

  return {
    start,
    stop,
    isRunning: () => running,
    getTargetId: () => memory.targetId,
    isFleeing: () => Date.now() < flee.until,
    isTurningAround: () => Date.now() < trapEscape.until,
    isEscapingWater: () => waterEscape.active,
    setForcedTargets,
    getForcedTargets: () => forcedTargets.raw.slice(),
    clearForcedTargets: () => setForcedTargets([])
  };
}

module.exports = {
  createHunterAI,
  computeLookAngles,
  distanceFromEyesToEntityBox,
  normalizeAngle,
  getEntityAimPos,
  isValidCombatTarget,
  canSeeEntity,
  selectBestVisibleTarget,
  parseForcedTargetList,
  entityMatchesForcedTargets,
  selectBestForcedTarget
};
