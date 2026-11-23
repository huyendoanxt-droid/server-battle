/**
 * ============================================================
 * PKM WORLD 3D SERVER — bản đồ 3D theo lớp (module phụ cho server.js)
 * ============================================================
 * Dành cho trang 3d-map.html. KHÔNG đụng thế giới 2D (pkm_world_server.js)
 * và KHÔNG đụng logic thách đấu / trận đấu trong server.js — thách đấu 1 vs 1
 * vẫn đi qua "challenge:send" như cũ.
 *
 * Mỗi bản đồ lớp (2–6) là 1 phòng. Server chỉ giữ: ai đang ở map nào, đứng ở
 * đâu (x, z), quay hướng nào, Pokémon đi cùng (id), trạng thái (rảnh/đang đấu),
 * và trận đánh quái đang diễn ra (để người vào sau vẫn thấy).
 * Quái hoang dã là RIÊNG từng máy — server chỉ chuyển tiếp "cảnh đánh quái"
 * (bắt đầu / ra chiêu / ném bóng / kết thúc) cho người cùng map xem.
 *
 * CÁCH GẮN: trong server.js, ngay cạnh dòng require("./pkm_world_server"), thêm:
 *     require("./pkm_world3d_server")(io, { onlineUsers, statusOf });
 *
 * TẢI: vị trí gom lại mỗi W3_TICK_MS (mặc định 150ms), chỉ gửi người vừa di
 * chuyển, gửi kiểu volatile (mạng yếu thì bỏ gói cũ). Sự kiện đánh quái bị
 * giới hạn W3_FX_PER_SEC (mặc định 6) gói/giây/người.
 * Biến môi trường: W3_TICK_MS, W3_ROOM_MAX (mặc định 150), W3_FX_PER_SEC
 * ============================================================
 */
"use strict";

module.exports = function attachWorld3D(io, ctx) {
  const { onlineUsers, statusOf } = ctx;

  const MAPS = ["2", "3", "4", "5", "6"];          // phải khớp REGIONS trong 3d-data.js
  const TICK_MS = Number(process.env.W3_TICK_MS) || 150;
  const ROOM_MAX = Number(process.env.W3_ROOM_MAX) || 150;
  const FX_PER_SEC = Number(process.env.W3_FX_PER_SEC) || 6;
  const MOVE_MIN_GAP_MS = 60;
  const COORD = 3000;                              // map 3D nằm gọn trong ±3000
  const MAX_PKM_ID = 2000;
  const FX_KINDS = new Set(["start", "skill", "throw", "end"]);
  const SKILL_RE = /^[a-z_]{2,32}$/;

  const rooms = new Map();    // mapKey -> Map(playerId -> member)
  const memberOf = new Map(); // playerId -> member
  let nextSid = 1;

  const str = (v, max, d = "") => { const s = typeof v === "string" ? v.trim().slice(0, max) : ""; return s || d; };
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const r1 = n => Math.round(n * 10) / 10;
  function safe(socket, ev, fn) {
    socket.on(ev, function (...args) {
      try { return fn.apply(this, args); } catch (e) { console.error(`[w3 ${ev}]`, e); }
    });
  }
  const sockRoom = key => "w3:" + key;
  const pub = m => ({
    sid: m.sid, playerId: m.playerId, name: m.name, className: m.className, pkmId: m.pkmId,
    x: r1(m.x), z: r1(m.z), ry: r1(m.ry), status: m.lastStatus, fight: m.fight || null,
  });
  const counts = () => Object.fromEntries(MAPS.map(k => [k, rooms.get(k) ? rooms.get(k).size : 0]));

  function removeMember(m, notify = true) {
    const w = rooms.get(m.room);
    if (w) { w.delete(m.playerId); if (w.size === 0) rooms.delete(m.room); }
    if (memberOf.get(m.playerId) === m) memberOf.delete(m.playerId);
    const sock = io.sockets.sockets.get(m.socketId);
    if (sock) sock.leave(sockRoom(m.room));
    if (notify) io.to(sockRoom(m.room)).emit("w3:leave", { sid: m.sid });
  }
  const me = socket => { const m = memberOf.get(socket.data.playerId); return m && m.socketId === socket.id ? m : null; };

  // Làm sạch 1 gói "cảnh đánh quái"
  function cleanFx(d) {
    if (!d || !FX_KINDS.has(d.k)) return null;
    const o = { k: d.k };
    if (d.k === "start") {
      o.wid = num(d.wid, 1, MAX_PKM_ID, 1);          // loài quái
      o.x = num(d.x, -COORD, COORD, 0); o.z = num(d.z, -COORD, COORD, 0);
      o.stars = num(d.stars, 1, 5, 1);
      o.kind = ["quick", "battle", "lesson", "boss", "pvp"].includes(d.kind) ? d.kind : "quick";
      o.label = str(d.label, 40);
    } else if (d.k === "skill") {
      o.skill = SKILL_RE.test(d.skill) ? d.skill : "tackle";
      o.by = d.by === "wild" ? "wild" : "me";        // ai ra chiêu: mình hay con quái
      o.hit = !!d.hit;
    } else if (d.k === "throw") {
      o.ok = !!d.ok; o.fled = !!d.fled;
    } else if (d.k === "end") {
      o.res = ["win", "lose", "flee", "caught", "fled"].includes(d.res) ? d.res : "win";
    }
    return o;
  }

  io.on("connection", socket => {
    // Vào map 3D của 1 lớp. ack({ ok, map, you, members, counts })
    safe(socket, "w3:join", (d, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      d = d || {};
      const pid = socket.data.playerId;
      const user = pid && onlineUsers.get(pid);
      if (!user || user.socketId !== socket.id) return reply({ ok: false, reason: "no_hello" });
      const key = str(d.map, 4);
      if (!MAPS.includes(key)) return reply({ ok: false, reason: "no_map" });
      const old = memberOf.get(pid);
      const w0 = rooms.get(key);
      if (w0 && w0.size >= ROOM_MAX && !(old && old.room === key)) return reply({ ok: false, reason: "full" });
      if (old) removeMember(old);
      const m = {
        sid: nextSid++, playerId: pid, name: user.name, className: user.className,
        pkmId: num(d.pkmId, 0, MAX_PKM_ID, 25),
        x: num(d.x, -COORD, COORD, 0), z: num(d.z, -COORD, COORD, 0), ry: num(d.ry, -10, 10, 0),
        room: key, socketId: socket.id, dirty: false, lastMoveAt: 0,
        lastStatus: statusOf(user), fight: null, fxWin: 0, fxCount: 0,
      };
      let w = rooms.get(key);
      if (!w) { w = new Map(); rooms.set(key, w); }
      w.set(pid, m); memberOf.set(pid, m);
      socket.join(sockRoom(key));
      socket.to(sockRoom(key)).emit("w3:enter", pub(m));
      reply({ ok: true, map: key, you: pub(m), members: [...w.values()].filter(x => x !== m).map(pub), counts: counts() });
    });

    safe(socket, "w3:leave", () => { const m = me(socket); if (m) removeMember(m); });

    safe(socket, "w3:move", d => {
      const m = me(socket); if (!m || !d) return;
      const now = Date.now();
      if (now - m.lastMoveAt < MOVE_MIN_GAP_MS) return;
      m.lastMoveAt = now;
      m.x = num(d.x, -COORD, COORD, m.x); m.z = num(d.z, -COORD, COORD, m.z); m.ry = num(d.ry, -10, 10, m.ry);
      m.dirty = true;
    });

    safe(socket, "w3:avatar", d => {
      const m = me(socket); if (!m || !d) return;
      m.pkmId = num(d.pkmId, 0, MAX_PKM_ID, m.pkmId);
      io.to(sockRoom(m.room)).emit("w3:avatar", { sid: m.sid, pkmId: m.pkmId });
    });

    // Cảnh đánh quái (cách B): chỉ chuyển tiếp cho người cùng map, có giới hạn tần suất
    safe(socket, "w3:fx", d => {
      const m = me(socket); if (!m) return;
      const now = Date.now();
      if (now - m.fxWin > 1000) { m.fxWin = now; m.fxCount = 0; }
      if (++m.fxCount > FX_PER_SEC) return;
      const o = cleanFx(d); if (!o) return;
      if (o.k === "start") m.fight = { wid: o.wid, x: o.x, z: o.z, stars: o.stars, kind: o.kind, label: o.label };
      if (o.k === "end") m.fight = null;
      socket.to(sockRoom(m.room)).emit("w3:fx", { sid: m.sid, ...o });
    });

    // Số người trên từng map (nút chọn lớp)
    safe(socket, "w3:counts", (d, ack) => { if (typeof ack === "function") ack({ counts: counts() }); });

    socket.on("disconnect", () => {
      try { const m = memberOf.get(socket.data.playerId); if (m && m.socketId === socket.id) removeMember(m); }
      catch (e) { console.error("[w3 disconnect]", e); }
    });
  });

  // Gom vị trí, gửi theo từng map
  setInterval(() => {
    try {
      for (const [key, w] of rooms) {
        const moved = [];
        for (const m of w.values()) {
          if (!m.dirty) continue;
          m.dirty = false;
          moved.push([m.sid, r1(m.x), r1(m.z), r1(m.ry)]);
        }
        if (moved.length) io.to(sockRoom(key)).volatile.emit("w3:tick", moved);
      }
    } catch (e) { console.error("[w3 tick]", e); }
  }, TICK_MS);

  // 1 giây/lần: cập nhật trạng thái (rảnh / đang đấu…) + dọn người đã offline
  setInterval(() => {
    try {
      for (const m of [...memberOf.values()]) {
        const u = onlineUsers.get(m.playerId);
        if (!u || !u.connected) { removeMember(m); continue; }
        const st = statusOf(u);
        if (st !== m.lastStatus) { m.lastStatus = st; io.to(sockRoom(m.room)).emit("w3:status", { sid: m.sid, status: st }); }
      }
    } catch (e) { console.error("[w3 status]", e); }
  }, 1000);
};
