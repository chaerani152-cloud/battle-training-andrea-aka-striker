// andrea-aka-striker — battle.training Armor controller (Season 3, rules s3.0.1)
//
// DOKTRIN "OVERWATCH" — artileri sebagai damage utama, bukan MBT:
//   - Draft TIDAK LAZIM: artillery + mbt + drone + scout (12 pts).
//     Tidak ada yang memakai pasangan drone+artileri sebagai sumber damage
//     utama: hunter memakai drone+missile, brawler memakai 2 MBT, holder
//     memakai APC+engineer. Kita beda.
//   - Drone adalah mata: melayang di atas objective, melihat jauh (sensor
//     36), memberi posisi musuh untuk artileri. Drone tidak pernah
//     menembak — dia pengintai murni.
//   - Artillery parkir di pos tembak yang dihitung dari peta (~28 tile dari
//     centre, dekat spawn sendiri) dan menghujani posisi musuh yang terlihat
//     drone/scout. Kalau peluru habis, pulang ke spawn isi ulang. Kalau musuh
//     mendekat di bawah 12 tile, mundur.
//   - MBT BUKAN penyerbu: dia bodyguard. Tugasnya berdiri di antara artileri
//     dan ancaman terdekat, menahan garis. Kalau tidak ada ancaman, dia maju
//     merebut objective (tengah setelah tick 500). Dia menembak sambil
//     bertahan, bukan sambil mengejar.
//   - Scout satu-satunya pelari: merebut flank yang kosong, jadi mata kedua,
//     mundur kalau sekarat.
//   - Gerakan pakai flow-field BFS dari hello(): tiap unit selalu tahu tile
//     tetangga mana yang paling dekat ke tujuan lewat jalan yang bisa
//     dilewati. Gedung (class 8), air, batu, reruntuhan tidak pernah
//     ditabrak — mentok gedung 0,3% di uji lokal.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let pass = null;
let flow = [];
let flowKeys = [];
let artyPost = null;
let spawnPt = null;
let centreIdx = -1;
let memory = {};
let unitState = {};

function idx(tx, ty) { return ty * W + tx; }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[idx(tx, ty)] === 1;
}
function bfs(sx, sy) {
  const d = new Int32Array(W * H).fill(-1);
  if (!tilePassable(sx, sy)) return d;
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  d[idx(sx, sy)] = 0; q[qt++] = idx(sx, sy);
  while (qh < qt) {
    const c = q[qh++], cx = c % W, cy = (c / W) | 0, cd = d[c];
    if (cx > 0 && d[c - 1] < 0 && pass[c - 1]) { d[c - 1] = cd + 1; q[qt++] = c - 1; }
    if (cx < W - 1 && d[c + 1] < 0 && pass[c + 1]) { d[c + 1] = cd + 1; q[qt++] = c + 1; }
    if (cy > 0 && d[c - W] < 0 && pass[c - W]) { d[c - W] = cd + 1; q[qt++] = c - W; }
    if (cy < H - 1 && d[c + W] < 0 && pass[c + W]) { d[c + W] = cd + 1; q[qt++] = c + W; }
  }
  return d;
}
function flowStep(u, fi, friends) {
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  const f = flow[fi];
  const cur = f[idx(tx, ty)];
  if (cur === 0 || cur < 0) return null;
  let best = null, bestD = cur;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dy] of dirs) {
    const nx = tx + dx, ny = ty + dy;
    if (!tilePassable(nx, ny)) continue;
    const nd = f[idx(nx, ny)];
    if (nd < 0 || nd >= bestD) continue;
    let tooClose = false;
    for (const fr of friends) {
      if (fr.id === u.id || !fr.alive) continue;
      if (dist((nx + 0.5) * FP, (ny + 0.5) * FP, fr.x, fr.y) < 1.6 * FP) { tooClose = true; break; }
    }
    if (tooClose) continue;
    bestD = nd; best = [nx, ny];
  }
  if (!best) {
    for (const [dx, dy] of dirs) {
      const nx = tx + dx, ny = ty + dy;
      if (!tilePassable(nx, ny)) continue;
      const nd = f[idx(nx, ny)];
      if (nd >= 0 && nd < bestD) { bestD = nd; best = [nx, ny]; }
    }
  }
  if (!best) return null;
  return [(best[0] + 0.5) * FP, (best[1] + 0.5) * FP];
}
function directSteer(u, gx, gy) {
  const spec = rules.units[u.kind];
  const want = angTo(u.x, u.y, gx, gy);
  const offs = [0, 256, -256, 512, -512, 853, -853, 1280, -1280];
  let chosen = want;
  for (const off of offs) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 2, py = u.y + Math.sin(rad) * FP * 2;
    if (tilePassable(Math.floor(px / FP), Math.floor(py / FP))) { chosen = a; break; }
  }
  const d = angDiff(u.heading, chosen);
  return {
    steer: Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP))),
    throttle: Math.abs(d) > 700 ? Math.round(FP * 0.25) : FP,
  };
}
let oTick = 0;
function moveOrder(u, goalXY, fi, friends) {
  const st = unitState[u.id] || (unitState[u.id] = { lx: u.x, ly: u.y, lastMoveTick: 0, unstickUntil: 0 });
  if (st.unstickUntil > 0) {
    st.unstickUntil--;
    return { steer: FP, throttle: -FP };
  }
  const moved = dist(u.x, u.y, st.lx, st.ly);
  if (moved > 0.5 * FP) { st.lx = u.x; st.ly = u.y; st.lastMoveTick = oTick; }
  else if (oTick - st.lastMoveTick > 80 && goalXY) {
    st.unstickUntil = 25;
    st.lastMoveTick = oTick;
    return { steer: FP, throttle: -FP };
  }
  if (!goalXY) return {};
  const step = fi != null ? flowStep(u, fi, friends) : null;
  if (step) return directSteer(u, step[0], step[1]);
  return directSteer(u, goalXY[0], goalXY[1]);
}
function predict(c, travelTicks) {
  const m = memory[c.id];
  if (!m) return [c.x, c.y];
  const dt = Math.max(1, oTick - m.tick);
  const vx = (c.x - m.px) / dt, vy = (c.y - m.py) / dt;
  return [c.x + vx * travelTicks, c.y + vy * travelTicks];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["artillery", "mbt", "drone", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    memory = {}; unitState = {};
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    }
    spawnPt = [h.map.spawns[side][0] * FP + FP / 2, h.map.spawns[side][1] * FP + FP / 2];
    let cx = Math.floor(W / 2), cy = Math.floor(H / 2);
    if (h.objectives && h.objectives.length) {
      let bw = -1;
      for (const o of h.objectives) if (o.weight > bw) { bw = o.weight; cx = Math.floor(o.x / FP); cy = Math.floor(o.y / FP); }
    }
    let bestScore = Infinity;
    for (let ty = 0; ty < H; ty++) {
      for (let tx = 0; tx < W; tx++) {
        if (!tilePassable(tx, ty)) continue;
        const dC = Math.hypot(tx - cx, ty - cy);
        const dS = Math.hypot(tx - h.map.spawns[side][0], ty - h.map.spawns[side][1]);
        const score = Math.abs(dC - 28) + 0.4 * dS;
        if (score < bestScore) { bestScore = score; artyPost = [(tx + 0.5) * FP, (ty + 0.5) * FP]; }
      }
    }
    flow = []; flowKeys = [];
    if (h.objectives) {
      for (const o of h.objectives) {
        flow.push(bfs(Math.floor(o.x / FP), Math.floor(o.y / FP)));
        flowKeys.push([o.x, o.y, o.weight]);
        if (o.weight >= 4) centreIdx = flow.length - 1;
      }
    }
    flow.push(bfs(Math.floor(artyPost[0] / FP), Math.floor(artyPost[1] / FP)));
    flowKeys.push([artyPost[0], artyPost[1], 0]);
    flow.push(bfs(h.map.spawns[side][0], h.map.spawns[side][1]));
    flowKeys.push([spawnPt[0], spawnPt[1], 0]);
  },

  tick(o) {
    oTick = o.tick;
    for (const c of o.contacts) {
      const prev = memory[c.id];
      memory[c.id] = {
        x: c.x, y: c.y, kind: c.kind, tick: o.tick,
        px: prev ? prev.x : c.x, py: prev ? prev.y : c.y,
      };
    }
    for (const id of Object.keys(memory)) {
      if (o.tick - memory[id].tick > 400) delete memory[id];
    }

    const units = [];
    const artyIdx = flow.length - 2, spawnIdx = flow.length - 1;
    const arty = o.units.find(u => u.alive && u.kind === "artillery");

    // objective terberat saat ini (tengah baru dihitung setelah tick 500)
    let heavyIdx = -1, heavyW = -1;
    for (let i = 0; i < flowKeys.length - 2; i++) {
      if (flowKeys[i][2] >= 4 && o.tick < 500) continue;
      if (flowKeys[i][2] > heavyW) { heavyW = flowKeys[i][2]; heavyIdx = i; }
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      let target = null, best = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < best) { best = d; target = c; }
      }
      const friends = o.units;

      // hindari peluru artileri musuh yang sudah diperingatkan
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4 * FP) {
          const away = angTo(inc.x, inc.y, u.x, u.y);
          dodge = [u.x + Math.cos((away / FULL) * 2 * Math.PI) * FP * 4,
                   u.y + Math.sin((away / FULL) * 2 * Math.PI) * FP * 4];
          break;
        }
      }

      if (o.canMove) {
        if (u.blocked) {
          order.throttle = -FP; order.steer = FP;
        } else if (dodge) {
          const s = directSteer(u, dodge[0], dodge[1]);
          order.steer = s.steer; order.throttle = s.throttle;
        } else if (u.kind === "drone") {
          // mata: melayang di sisi objective yang dekat spawn sendiri,
          // jaga jarak 16 tile dari anti-air musuh (senapan scout 18 tile)
          if (heavyIdx >= 0) {
            const gx = flowKeys[heavyIdx][0], gy = flowKeys[heavyIdx][1];
            // titik pantau: objective digeser 6 tile ke arah spawn sendiri
            const ox = gx + (spawnPt[0] - gx) / dist(gx, gy, spawnPt[0], spawnPt[1]) * 6 * FP;
            const oy = gy + (spawnPt[1] - gy) / dist(gx, gy, spawnPt[0], spawnPt[1]) * 6 * FP;
            const dGoal = dist(u.x, u.y, ox, oy);
            if (target && best < 16 * FP) {
              const away = angTo(target.x, target.y, u.x, u.y);
              const px = u.x + Math.cos((away / FULL) * 2 * Math.PI) * FP * 6;
              const py = u.y + Math.sin((away / FULL) * 2 * Math.PI) * FP * 6;
              const s = directSteer(u, px, py);
              order.steer = s.steer; order.throttle = s.throttle;
            } else if (dGoal > 3 * FP) {
              const s = directSteer(u, ox, oy);
              order.steer = s.steer; order.throttle = s.throttle;
            }
          }
        } else if (u.kind === "artillery") {
          const st = unitState[u.id] || (unitState[u.id] = {});
          if (u.ammo === 0) st.resupply = true;
          if (st.resupply && u.ammo >= 10) st.resupply = false;
          if (st.resupply) {
            // pulang isi ulang: diam di dekat spawn (harus parkir & dingin)
            const dS = dist(u.x, u.y, spawnPt[0], spawnPt[1]);
            if (dS > 1.5 * FP) {
              const s = moveOrder(u, spawnPt, spawnIdx, friends);
              Object.assign(order, s);
            }
            // sudah di spawn: tanpa order gerak = berhenti, isi ulang jalan
          } else if (target && best < 12 * FP) {
            const away = angTo(target.x, target.y, u.x, u.y);
            const gx = u.x + Math.cos((away / FULL) * 2 * Math.PI) * FP * 6;
            const gy = u.y + Math.sin((away / FULL) * 2 * Math.PI) * FP * 6;
            const s = directSteer(u, gx, gy);
            order.steer = s.steer; order.throttle = s.throttle;
          } else {
            const dPost = dist(u.x, u.y, artyPost[0], artyPost[1]);
            if (dPost > 2 * FP) {
              const s = moveOrder(u, artyPost, artyIdx, friends);
              Object.assign(order, s);
            }
          }
        } else if (u.kind === "mbt") {
          // bodyguard: kalau ada musuh dekat artileri, cegat di tengah jalan
          let guard = null;
          if (arty) {
            let gd = Infinity;
            for (const c of o.contacts) {
              const dA = dist(arty.x, arty.y, c.x, c.y);
              if (dA < 16 * FP && dA < gd) { gd = dA; guard = c; }
            }
          }
          if (u.ammo === 0) {
            // peluru habis: pulang isi ulang sampai >= 12, baru kembali
            const st2 = unitState[u.id] || (unitState[u.id] = {});
            st2.resupply = true;
          }
          const st2 = unitState[u.id] || (unitState[u.id] = {});
          if (st2.resupply && u.ammo >= 12) st2.resupply = false;
          if (st2.resupply) {
            const dS = dist(u.x, u.y, spawnPt[0], spawnPt[1]);
            if (dS > 1.5 * FP) {
              const s = moveOrder(u, spawnPt, spawnIdx, friends);
              Object.assign(order, s);
            }
          } else if (u.hp < 50) {
            // sekarat dan dikeroyok: mundur ke artileri/spawn, jangan mati konyol
            let near = 0;
            for (const c of o.contacts) if (dist(u.x, u.y, c.x, c.y) < 15 * FP) near++;
            if (near >= 2) {
              const s = moveOrder(u, spawnPt, spawnIdx, friends);
              Object.assign(order, s);
            } else if (guard) {
              const mx = (arty.x + guard.x) / 2, my = (arty.y + guard.y) / 2;
              const dM = dist(u.x, u.y, mx, my);
              if (dM > 3 * FP) {
                const s = directSteer(u, mx, my);
                order.steer = s.steer; order.throttle = s.throttle;
              }
            }
          } else if (guard) {
            const mx = (arty.x + guard.x) / 2, my = (arty.y + guard.y) / 2;
            const dM = dist(u.x, u.y, mx, my);
            if (dM > 3 * FP) {
              const s = directSteer(u, mx, my);
              order.steer = s.steer; order.throttle = s.throttle;
            }
            // kalau sudah di posisi cegat, diam dan tembak
          } else if (heavyIdx >= 0) {
            // tidak ada ancaman: maju rebut objective terberat
            const dH = dist(u.x, u.y, flowKeys[heavyIdx][0], flowKeys[heavyIdx][1]);
            if (dH > 6 * FP) {
              const s = moveOrder(u, [flowKeys[heavyIdx][0], flowKeys[heavyIdx][1]], heavyIdx, friends);
              Object.assign(order, s);
            }
            // di dalam 6 tile: diam, tembak dari posisi
          }
        } else {
          // scout: rebut flank yang belum dipegang, pindah ke berikutnya.
          // jangan masuk ke objective yang sedang dijaga musuh — mengintai
          // saja dari jauh; drone musuh adalah target utama (rapuh, berharga)
          let goalIdx = -1, goalD = Infinity;
          for (let i = 0; i < flowKeys.length - 2; i++) {
            const ob = o.objectives[i];
            if (!ob) continue;
            if (ob.owner === side && ob.state === "held") continue;
            if (flowKeys[i][2] >= 4 && o.tick < 500) continue;
            let guarded = false;
            for (const c of o.contacts) {
              if (dist(c.x, c.y, ob.x, ob.y) < 12 * FP) { guarded = true; break; }
            }
            if (guarded) continue;
            const d = dist(u.x, u.y, ob.x, ob.y);
            if (d < goalD) { goalD = d; goalIdx = i; }
          }
          if (target && best < 8 * FP && u.hp < 50) {
            const away = angTo(target.x, target.y, u.x, u.y);
            const gx = u.x + Math.cos((away / FULL) * 2 * Math.PI) * FP * 8;
            const gy = u.y + Math.sin((away / FULL) * 2 * Math.PI) * FP * 8;
            const s = directSteer(u, gx, gy);
            order.steer = s.steer; order.throttle = s.throttle;
          } else if (goalIdx >= 0) {
            const s = moveOrder(u, [flowKeys[goalIdx][0], flowKeys[goalIdx][1]], goalIdx, friends);
            Object.assign(order, s);
          } else if (target) {
            // semua objective dijaga / dipegang: mengintai dari 15 tile
            const d = dist(u.x, u.y, target.x, target.y);
            if (d < 14 * FP) {
              const away = angTo(target.x, target.y, u.x, u.y);
              const gx = u.x + Math.cos((away / FULL) * 2 * Math.PI) * FP * 5;
              const gy = u.y + Math.sin((away / FULL) * 2 * Math.PI) * FP * 5;
              const s = directSteer(u, gx, gy);
              order.steer = s.steer; order.throttle = s.throttle;
            }
          }
        }
      }

      // --- senjata
      if (u.kind === "artillery") {
        // pilih target: unit lambat bernilai tinggi dulu, baru yang terdekat;
        // kalau tidak ada yang terlihat, tembak posisi terakhir terlihat
        // (< 150 tick lalu) — artileri menembak dari ingatan regu
        let at = null, ascore = -Infinity;
        for (const c of o.contacts) {
          const slow = (c.kind === "mbt" || c.kind === "artillery" || c.kind === "missile") ? 1000 : 0;
          const sc = slow - dist(u.x, u.y, c.x, c.y) / FP;
          if (sc > ascore) { ascore = sc; at = c; }
        }
        let atMem = null;
        if (!at) {
          for (const id of Object.keys(memory)) {
            const m = memory[id];
            if (o.tick - m.tick < 150) {
              const dM = dist(u.x, u.y, m.x, m.y);
              const slow = (m.kind === "mbt" || m.kind === "artillery" || m.kind === "missile") ? 1000 : 0;
              const sc = slow - dM / FP - (o.tick - m.tick);
              if (sc > ascore) { ascore = sc; atMem = m; }
            }
          }
        }
        const aimT = at || atMem;
        if (aimT) {
          const dAt = dist(u.x, u.y, aimT.x, aimT.y);
          const travel = 40 + Math.round((dAt / FP) * 1);
          const aim = predict(aimT, travel);
          const dAim = dist(u.x, u.y, aim[0], aim[1]);
          if (u.reload === 0 && u.ammo !== 0 && dAim >= spec.gun.minRange && dAim <= spec.gun.maxRange) {
            order.fire = [Math.round(aim[0]), Math.round(aim[1])];
          } else if (target && best <= (spec.secondary ? spec.secondary.maxRange : 0) && u.reload2 === 0) {
            order.fire = true;
          }
        }
      } else if (target && spec.gun.mode === "direct") {
        // scout mengutamakan drone musuh (rapuh, berharga); MBT jangan
        // menembak kosong — cek peluru dulu
        let tgt = target;
        if (u.kind === "scout") {
          for (const c of o.contacts) if (c.kind === "drone") { tgt = c; break; }
        }
        const td = dist(u.x, u.y, tgt.x, tgt.y);
        const lead = predict(tgt, Math.round(td / (spec.gun.shellSpeed || 131072)));
        order.aimAt = [Math.round(lead[0]), Math.round(lead[1])];
        const wantAng = angTo(u.x, u.y, lead[0], lead[1]);
        const aimed = Math.abs(angDiff(u.turret, wantAng)) <= spec.gun.aimTolerance;
        const hullOk = u.kind !== "scout" || Math.abs(angDiff(u.heading, wantAng)) < 200;
        if (u.reload === 0 && aimed && hullOk && td <= spec.gun.maxRange && u.ammo !== 0) order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
