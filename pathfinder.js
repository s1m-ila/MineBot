const { Vec3 } = require('vec3');

const HAZARD_BLOCKS = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'cactus',
  'sweet_berry_bush',
  'magma_block',
  'powder_snow',
  'wither_rose',
  'campfire',
  'soul_campfire',
  'pointed_dripstone',
  'cobweb'
]);

const WATER_BLOCKS = new Set(['water', 'flowing_water']);

class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(node) {
    const arr = this.items;
    arr.push(node);
    let idx = arr.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (arr[parent].f <= arr[idx].f) break;
      const tmp = arr[parent];
      arr[parent] = arr[idx];
      arr[idx] = tmp;
      idx = parent;
    }
  }

  pop() {
    const arr = this.items;
    if (arr.length === 0) return null;
    const top = arr[0];
    const last = arr.pop();
    if (arr.length > 0) {
      arr[0] = last;
      let idx = 0;
      const len = arr.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && arr[left].f < arr[smallest].f) smallest = left;
        if (right < len && arr[right].f < arr[smallest].f) smallest = right;
        if (smallest === idx) break;
        const tmp = arr[idx];
        arr[idx] = arr[smallest];
        arr[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

function isHazardBlock(block) {
  if (!block) return false;
  return HAZARD_BLOCKS.has(block.name) || block.name.includes('lava');
}

function isWaterBlock(block) {
  if (!block) return false;
  return WATER_BLOCKS.has(block.name);
}

function isOpenDoorOrGate(block) {
  if (!block) return false;
  if (!block.name.includes('door') && !block.name.includes('fence_gate')) return false;
  const props = typeof block.getProperties === 'function' ? block.getProperties() : null;
  return Boolean(props && props.open === true);
}

function getBlockTopY(block) {
  if (!block) return null;
  if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') return 0;
  if (isWaterBlock(block)) return 0;
  if (isOpenDoorOrGate(block)) return 0;

  if (Array.isArray(block.shapes)) {
    if (block.shapes.length === 0) return 0;
    let maxY = 0;
    for (const s of block.shapes) {
      if (s[4] > maxY) maxY = s[4];
    }
    return maxY;
  }

  return block.boundingBox === 'block' ? 1 : 0;
}

function isPassable(block) {
  if (!block) return false;
  if (isHazardBlock(block)) return false;
  if (isWaterBlock(block)) return true;
  if (isOpenDoorOrGate(block)) return true;
  const topY = getBlockTopY(block);
  return topY !== null && topY <= 0.15;
}

function isFenceOrWall(block) {
  if (!block) return false;
  if (block.name.includes('fence_gate')) return !isOpenDoorOrGate(block);
  return block.name.includes('fence') || block.name.endsWith('_wall') || block.name === 'iron_bars';
}

function isWalkableSupport(block) {
  if (!block) return false;
  if (isHazardBlock(block)) return false;
  if (isFenceOrWall(block)) return false;
  const topY = getBlockTopY(block);
  return topY !== null && topY >= 0.45 && topY <= 1.05;
}

/**
 * Evaluates whether the bot's feet can occupy block cell (x, y, z).
 * Returns null if invalid, or { swim: boolean, standY: number } if valid.
 */
function evalStandCell(blockAt, x, y, z) {
  const feet = blockAt(new Vec3(x, y, z));
  const head = blockAt(new Vec3(x, y + 1, z));
  if (!feet || !head) return null;
  if (isHazardBlock(feet) || isHazardBlock(head)) return null;

  // Case 1: standing inside water (swim node)
  if (isWaterBlock(feet) && isPassable(head)) {
    const below = blockAt(new Vec3(x, y - 1, z));
    if (isHazardBlock(below)) return null;
    return { swim: true, standY: y };
  }

  // Case 2: standing on a half-slab / stairs occupying cell y
  const feetTop = getBlockTopY(feet);
  if (feetTop !== null && feetTop >= 0.45 && feetTop <= 0.85 && !isFenceOrWall(feet)) {
    const aboveHead = blockAt(new Vec3(x, y + 2, z));
    if (isPassable(head) && isPassable(aboveHead)) {
      return { swim: false, standY: y + feetTop };
    }
  }

  // Case 3: normal ground block at y - 1, passable at y and y + 1
  if (isPassable(feet) && isPassable(head)) {
    const ground = blockAt(new Vec3(x, y - 1, z));
    if (isWalkableSupport(ground)) {
      return { swim: false, standY: y - 1 + getBlockTopY(ground) };
    }
  }

  return null;
}

function findNearestStandY(blockAt, pos) {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  for (const dy of [0, 1, -1, -2, 2]) {
    const cell = evalStandCell(blockAt, bx, by + dy, bz);
    if (cell) return { x: bx, y: by + dy, z: bz, ...cell };
  }
  return null;
}

const CARDINALS = [
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 }
];

const DIAGONALS = [
  { dx: 1, dz: 1 },
  { dx: 1, dz: -1 },
  { dx: -1, dz: 1 },
  { dx: -1, dz: -1 }
];

function nodeKey(x, y, z) {
  return `${x},${y},${z}`;
}

function heuristic(x, y, z, gx, gy, gz) {
  const dx = Math.abs(x - gx);
  const dz = Math.abs(z - gz);
  const dy = Math.abs(y - gy);
  const minXZ = Math.min(dx, dz);
  const maxXZ = Math.max(dx, dz);
  // Octile horizontal distance + vertical penalty
  return (maxXZ - minXZ) + minXZ * 1.4142 + dy * 1.35;
}

/**
 * 3D Grid A* pathfinder with best-effort partial path fallback.
 */
function findPath(blockAt, startPos, goalPos, options = {}) {
  const maxNodes = options.maxNodes ?? 1800;
  const goalRadius = options.goalRadius ?? 1.6;
  const allowPartial = options.allowPartial ?? true;
  const allowParkour = options.allowParkour ?? true;
  const avoidWater = options.avoidWater ?? true;
  const blockedKeys = options.blockedKeys || null;

  const startNodeInfo = findNearestStandY(blockAt, startPos);
  if (!startNodeInfo) {
    return { status: 'none', path: [], bestDist: Infinity };
  }

  const gx = Math.floor(goalPos.x);
  const gy = Math.floor(goalPos.y);
  const gz = Math.floor(goalPos.z);

  const open = new MinHeap();
  const nodes = new Map();
  const closed = new Set();

  const startH = heuristic(startNodeInfo.x, startNodeInfo.y, startNodeInfo.z, gx, gy, gz);
  const startNode = {
    x: startNodeInfo.x,
    y: startNodeInfo.y,
    z: startNodeInfo.z,
    standY: startNodeInfo.standY,
    swim: startNodeInfo.swim,
    jump: false,
    g: 0,
    h: startH,
    f: startH * 1.05,
    parent: null
  };

  const startK = nodeKey(startNode.x, startNode.y, startNode.z);
  nodes.set(startK, startNode);
  open.push(startNode);

  let bestNode = startNode;
  let explored = 0;

  while (open.size > 0 && explored < maxNodes) {
    const cur = open.pop();
    const curK = nodeKey(cur.x, cur.y, cur.z);
    if (closed.has(curK)) continue;
    closed.add(curK);
    explored++;

    const distToGoal = Math.hypot(
      cur.x + 0.5 - goalPos.x,
      cur.standY - goalPos.y,
      cur.z + 0.5 - goalPos.z
    );
    if (distToGoal <= goalRadius) {
      return {
        status: 'success',
        path: reconstructPath(cur),
        bestDist: distToGoal
      };
    }

    if (cur.h < bestNode.h) {
      bestNode = cur;
    }

    const pushNeighbor = (nx, ny, nz, stepCost, isJump) => {
      const nk = nodeKey(nx, ny, nz);
      if (closed.has(nk)) return;
      if (blockedKeys && blockedKeys.has(nk)) return;
      const cell = evalStandCell(blockAt, nx, ny, nz);
      if (!cell) return;

      // Fear of water: never intentionally enter water from dry land.
      // If already in water, heavily penalize staying in water so paths exit to dry land ASAP.
      if (avoidWater && cell.swim) {
        if (!cur.swim) return;
      }

      const waterPenalty = cell.swim ? (avoidWater ? 12.0 : 2.4) : 0;
      const ng = cur.g + stepCost + waterPenalty;
      const existing = nodes.get(nk);
      if (existing && ng >= existing.g) return;

      const h = heuristic(nx, ny, nz, gx, gy, gz);
      const nextNode = {
        x: nx,
        y: ny,
        z: nz,
        standY: cell.standY,
        swim: cell.swim,
        jump: isJump,
        g: ng,
        h,
        f: ng + h * 1.08,
        parent: cur
      };
      nodes.set(nk, nextNode);
      open.push(nextNode);
    };

    const headroomAboveCur = isPassable(blockAt(new Vec3(cur.x, cur.y + 2, cur.z)));

    // 1. Cardinal moves: flat, step up (+1), drop down (-1..-3), 1-block gap jump
    for (const dir of CARDINALS) {
      const nx = cur.x + dir.dx;
      const nz = cur.z + dir.dz;

      // Flat
      const flatCell = evalStandCell(blockAt, nx, cur.y, nz);
      if (flatCell) {
        const needsJump = flatCell.standY - cur.standY > 0.55;
        pushNeighbor(nx, cur.y, nz, needsJump ? 1.4 : 1.0, needsJump);
      }

      // Step up (+1)
      if (headroomAboveCur) {
        const upCell = evalStandCell(blockAt, nx, cur.y + 1, nz);
        if (upCell) {
          const needsJump = upCell.standY - cur.standY > 0.55;
          pushNeighbor(nx, cur.y + 1, nz, needsJump ? 1.55 : 1.15, needsJump);
        }
      }

      // Step down (-1..-3)
      const destFeet = blockAt(new Vec3(nx, cur.y, nz));
      const destHead = blockAt(new Vec3(nx, cur.y + 1, nz));
      const skipWaterDrop = avoidWater && !cur.swim && (isWaterBlock(destFeet) || isWaterBlock(destHead));
      if (!skipWaterDrop && isPassable(destFeet) && isPassable(destHead)) {
        for (let drop = 1; drop <= 3; drop++) {
          const midBlock = blockAt(new Vec3(nx, cur.y - drop + 1, nz));
          if (!isPassable(midBlock)) break;
          if (avoidWater && !cur.swim && isWaterBlock(midBlock)) break;
          const dropCell = evalStandCell(blockAt, nx, cur.y - drop, nz);
          if (dropCell) {
            pushNeighbor(nx, cur.y - drop, nz, 1.0 + drop * 0.35, false);
            break;
          }
        }
      }

      // 1-block gap parkour jump
      if (
        allowParkour &&
        !cur.swim &&
        !flatCell &&
        headroomAboveCur &&
        !skipWaterDrop &&
        isPassable(destFeet) &&
        isPassable(destHead) &&
        isPassable(blockAt(new Vec3(nx, cur.y + 2, nz))) &&
        !isWalkableSupport(blockAt(new Vec3(nx, cur.y - 1, nz))) &&
        !(avoidWater && isWaterBlock(blockAt(new Vec3(nx, cur.y - 1, nz))))
      ) {
        const jx = cur.x + dir.dx * 2;
        const jz = cur.z + dir.dz * 2;
        pushNeighbor(jx, cur.y, jz, 2.8, true);
      }
    }

    // 2. Diagonal flat moves with strict corner-clearance checks
    for (const dir of DIAGONALS) {
      const nx = cur.x + dir.dx;
      const nz = cur.z + dir.dz;

      const s1f = blockAt(new Vec3(cur.x + dir.dx, cur.y, cur.z));
      const s1h = blockAt(new Vec3(cur.x + dir.dx, cur.y + 1, cur.z));
      const s2f = blockAt(new Vec3(cur.x, cur.y, cur.z + dir.dz));
      const s2h = blockAt(new Vec3(cur.x, cur.y + 1, cur.z + dir.dz));
      if (!isPassable(s1f) || !isPassable(s1h) || !isPassable(s2f) || !isPassable(s2h)) {
        continue;
      }
      if (
        avoidWater &&
        !cur.swim &&
        (isWaterBlock(s1f) || isWaterBlock(s1h) || isWaterBlock(s2f) || isWaterBlock(s2h))
      ) {
        continue;
      }

      const s1g = blockAt(new Vec3(cur.x + dir.dx, cur.y - 1, cur.z));
      const s2g = blockAt(new Vec3(cur.x, cur.y - 1, cur.z + dir.dz));
      if (isHazardBlock(s1g) || isHazardBlock(s2g)) continue;

      const diagCell = evalStandCell(blockAt, nx, cur.y, nz);
      if (diagCell) {
        const needsJump = diagCell.standY - cur.standY > 0.55;
        pushNeighbor(nx, cur.y, nz, needsJump ? 1.9 : 1.4142, needsJump);
      }
    }
  }

  if (allowPartial && bestNode && bestNode !== startNode) {
    const bestDist = Math.hypot(
      bestNode.x + 0.5 - goalPos.x,
      bestNode.standY - goalPos.y,
      bestNode.z + 0.5 - goalPos.z
    );
    return {
      status: 'partial',
      path: reconstructPath(bestNode),
      bestDist
    };
  }

  return { status: 'none', path: [], bestDist: Infinity };
}

function reconstructPath(endNode) {
  const out = [];
  let cur = endNode;
  while (cur) {
    out.push({
      x: cur.x,
      y: cur.y,
      z: cur.z,
      standY: cur.standY,
      swim: cur.swim,
      jump: cur.jump
    });
    cur = cur.parent;
  }
  out.reverse();
  // Drop start node if path has multiple nodes so bot moves immediately toward next cell
  if (out.length > 1) out.shift();
  return out;
}

/**
 * Fast check whether straight-line flat ground steering between fromPos and toPos is clear.
 */
function hasClearDirectGround(blockAt, fromPos, toPos) {
  const dx = toPos.x - fromPos.x;
  const dz = toPos.z - fromPos.z;
  const dist2D = Math.hypot(dx, dz);
  if (Math.abs(toPos.y - fromPos.y) > 0.6) return false;
  if (dist2D < 0.2) return true;
  if (dist2D > 6.5) return false;

  const baseY = Math.floor(fromPos.y + 0.1);
  const steps = Math.ceil(dist2D * 2.5);
  const seen = new Set();

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const sx = fromPos.x + dx * t;
    const sz = fromPos.z + dz * t;
    // Check a small lateral width around the bot's 0.6 hitbox
    for (const ox of [-0.25, 0.25]) {
      for (const oz of [-0.25, 0.25]) {
        const bx = Math.floor(sx + ox);
        const bz = Math.floor(sz + oz);
        const k = `${bx},${bz}`;
        if (seen.has(k)) continue;
        seen.add(k);

        const cell = evalStandCell(blockAt, bx, baseY, bz);
        if (!cell || cell.swim || Math.abs(cell.standY - fromPos.y) > 0.55) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Finds the shortest path from a water cell to the nearest dry land cell.
 * Uses BFS so the bot exits water as quickly as possible.
 */
function findPathToDryLand(blockAt, startPos, options = {}) {
  const maxNodes = options.maxNodes ?? 600;
  const blockedKeys = options.blockedKeys || null;

  const startInfo = findNearestStandY(blockAt, startPos);
  if (!startInfo) {
    return { status: 'none', path: [] };
  }
  if (!startInfo.swim) {
    return { status: 'dry', path: [] };
  }

  const startNode = {
    x: startInfo.x,
    y: startInfo.y,
    z: startInfo.z,
    standY: startInfo.standY,
    swim: true,
    jump: false,
    parent: null
  };

  const queue = [startNode];
  const visited = new Set([nodeKey(startNode.x, startNode.y, startNode.z)]);
  let explored = 0;

  while (queue.length > 0 && explored < maxNodes) {
    const cur = queue.shift();
    explored++;

    const tryPush = (nx, ny, nz, isJump) => {
      const nk = nodeKey(nx, ny, nz);
      if (visited.has(nk)) return null;
      if (blockedKeys && blockedKeys.has(nk)) return null;
      const cell = evalStandCell(blockAt, nx, ny, nz);
      if (!cell) return null;

      const nextNode = {
        x: nx,
        y: ny,
        z: nz,
        standY: cell.standY,
        swim: cell.swim,
        jump: isJump || (!cell.swim && cell.standY - cur.standY > 0.35),
        parent: cur
      };
      visited.add(nk);
      if (!cell.swim) return nextNode;
      queue.push(nextNode);
      return null;
    };

    const headroomAboveCur = isPassable(blockAt(new Vec3(cur.x, cur.y + 2, cur.z)));

    // Swim straight up toward the surface if underwater
    if (cur.swim && isWaterBlock(blockAt(new Vec3(cur.x, cur.y + 1, cur.z)))) {
      const found = tryPush(cur.x, cur.y + 1, cur.z, true);
      if (found) return { status: 'success', path: reconstructPath(found) };
    }

    for (const dir of CARDINALS) {
      const nx = cur.x + dir.dx;
      const nz = cur.z + dir.dz;

      // Prefer dry land at same level or +1 riverbank
      const flat = tryPush(nx, cur.y, nz, false);
      if (flat) return { status: 'success', path: reconstructPath(flat) };

      if (headroomAboveCur) {
        const up = tryPush(nx, cur.y + 1, nz, true);
        if (up) return { status: 'success', path: reconstructPath(up) };
      }

      const down = tryPush(nx, cur.y - 1, nz, false);
      if (down) return { status: 'success', path: reconstructPath(down) };
    }
  }

  return { status: 'none', path: [] };
}

module.exports = {
  findPath,
  findPathToDryLand,
  hasClearDirectGround,
  isHazardBlock,
  isWaterBlock,
  isPassable,
  isWalkableSupport,
  evalStandCell
};
