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
 *
 * BẠN BÈ / NHÓM / CHAT 3 KÊNH (28/11/2026):
 *  - Danh sách bạn lưu ở Firebase (máy học sinh tự đọc/ghi, collection pkm_friends). Máy gửi lên server
 *    danh sách "khoá" bạn của mình (w3:friends) để server biết ai là bạn ai → nhắn riêng chỉ khi 2 bên là bạn.
 *    Khoá = "<tên viết thường>-<lớp>" (giống id hồ sơ pokemonsuper).
 *  - w3:presence: hỏi bạn nào đang online, ở đâu.
 *  - Chat: kênh "world" (cả thế giới, như cũ) · "friend" (nhắn riêng 1 bạn, cả khi ở xa) · "party" (cả nhóm).
 *  - Nhóm tối đa 2 người (chốt 28/11: đánh cùng đỡ lâu): mời / nhận / rời / mời ra (trưởng nhóm). Mất mạng 60 giây mới bị rời nhóm.
 *    Mỗi giây gửi vị trí các bạn cùng nhóm (bản đồ nhỏ + đi theo trưởng nhóm).
 *  - Cùng nhóm đánh quái: w3:coop:* chuyển tiếp lời mời / trạng thái trận giữa các máy cùng nhóm.
 * ============================================================
 */
"use strict";

module.exports = function attachWorld3D(io, ctx) {
  const { onlineUsers, statusOf } = ctx;
  const filter = typeof ctx.filterProfanity === "function" ? ctx.filterProfanity : (t => t);
  const CHAT_MAX_LEN = 80;
  const CHAT_GAP_MS = 1500;                        // chống gửi dồn: tối thiểu 1,5 giây/tin
  const CHAT_PER_MIN = 20;                         // và tối đa 20 tin/phút/người

  const MAPS = ["2", "3", "4", "5", "6", "world"]; // "world" = thế giới mở (3d-game.html), còn lại = bản đồ cũ theo lớp
  // Thế giới mở: chung 1 phòng cho mọi lớp, NỐI VÒNG 960 m; chỉ gửi vị trí của người ở gần (đỡ tải mạng)
  const WORLD_SIZE = 960, AOI_R = 110, WORLD_MAX = 400;
  const wwrap = v => { const m = (v + WORLD_SIZE / 2) % WORLD_SIZE; return (m < 0 ? m + WORLD_SIZE : m) - WORLD_SIZE / 2; };
  const wnear = (a, b) => Math.hypot(wwrap(a.x - b.x), wwrap(a.z - b.z)) < AOI_R;
  const TICK_MS = Number(process.env.W3_TICK_MS) || 150;
  const ROOM_MAX = Number(process.env.W3_ROOM_MAX) || 150;
  const FX_PER_SEC = Number(process.env.W3_FX_PER_SEC) || 6;
  const MOVE_MIN_GAP_MS = 60;
  const COORD = 3000;                              // map 3D nằm gọn trong ±3000
  const MAX_PKM_ID = 2000;
  const FX_KINDS = new Set(["start", "skill", "throw", "end"]);
  const SKILL_RE = /^[a-z_]{2,32}$/;

  const keyOf = (name, cls) => `${String(name || "").toLowerCase().trim()}-${cls || "0"}`;
  const byKey = new Map();    // khoá bạn bè -> member (đang ở thế giới 3D)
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
    look: m.look || null, act: m.act || null,
  });
  // Ngoại hình nhân vật 3D: chỉ nhận vài số nhỏ (giới tính, màu da, màu tóc, kiểu tóc)
  // trang phục: { ô: hạng 1..6 } — chỉ nhận 8 ô đã biết
  const GEAR_SLOTS = ["helmet", "armor", "cloak", "gloves", "belt", "shoes", "earring", "weapon"];
  const cleanEq = e => {
    const o = {};
    if (e && typeof e === "object") for (const k of GEAR_SLOTS) { const n = num(e[k], 0, 6, 0) | 0; if (n) o[k] = n; }
    return o;
  };
  const cleanLook = l => (l && typeof l === "object") ? {
    g: l.g === "f" ? "f" : "m", skin: num(l.skin, 0, 7, 0) | 0, hair: num(l.hair, 0, 11, 0) | 0, style: num(l.style, 0, 5, 0) | 0,
    eq: cleanEq(l.eq),
  } : null;
  const ACT_RE = /^[a-z_]{2,16}$/;
  const counts = () => Object.fromEntries(MAPS.map(k => [k, rooms.get(k) ? rooms.get(k).size : 0]));

  function removeMember(m, notify = true) {
    const w = rooms.get(m.room);
    if (w) { w.delete(m.playerId); if (w.size === 0) rooms.delete(m.room); }
    if (memberOf.get(m.playerId) === m) memberOf.delete(m.playerId);
    if (byKey.get(m.key) === m) byKey.delete(m.key);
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

  // ───────── NHÓM (tối đa 3) ─────────
  const PARTY_MAX = 2, PARTY_INV_MS = 30000, PARTY_OFF_MS = 60000;
  const parties = new Map();  // id -> { id, leader: pid, members: [pid], invAt: Map(pid->t), off: Map(pid->t), names: Map(pid->{name,cls}) }
  const partyOf = new Map();  // pid -> party id
  let nextParty = 1;
  const partyOfPid = pid => { const id = partyOf.get(pid); return id ? parties.get(id) : null; };
  const keyOfPid = pid => { const x = memberOf.get(pid); if (x) return x.key; const u = onlineUsers.get(pid); return u ? keyOf(u.name, u.className) : String(pid); };
  function newParty(pid) {
    const P = { id: nextParty++, leader: pid, members: [pid], invAt: new Map(), off: new Map() };
    parties.set(P.id, P); partyOf.set(pid, P.id);
    return P;
  }
  function partyState(P) {
    return {
      id: P.id, leader: keyOfPid(P.leader), max: PARTY_MAX,
      members: P.members.map(pid => {
        const x = memberOf.get(pid), u = onlineUsers.get(pid);
        return x ? { key: x.key, name: x.name, cls: x.className, sid: x.sid, pkmId: x.pkmId, on: true, w: x.room === "world", x: r1(x.x), z: r1(x.z), st: x.lastStatus }
          : { key: keyOfPid(pid), name: u ? u.name : String(pid).split("|").pop(), cls: u ? u.className : null, on: false };
      }),
      pending: [...P.invAt.keys()].length,
    };
  }
  function pushParty(P) {
    const st = partyState(P);
    for (const pid of P.members) { const x = memberOf.get(pid); if (x) io.to(x.socketId).emit("w3:party", st); }
  }
  function noteParty(P, text) { for (const pid of P.members) { const x = memberOf.get(pid); if (x) io.to(x.socketId).emit("w3:party:note", { text }); } }
  function leaveParty(pid, why) {
    const P = partyOfPid(pid); if (!P) return;
    P.members = P.members.filter(p => p !== pid); partyOf.delete(pid); P.off.delete(pid);
    const x = memberOf.get(pid);
    if (x) io.to(x.socketId).emit("w3:party", null);
    const name = x ? x.name : String(pid).split("|").pop();
    if (x && why === "kicked") io.to(x.socketId).emit("w3:party:note", { text: "Bạn đã được mời ra khỏi nhóm." });
    if (P.members.length < 2) {
      // còn 1 người → giải tán
      for (const p of P.members) { partyOf.delete(p); const y = memberOf.get(p); if (y) { io.to(y.socketId).emit("w3:party", null); io.to(y.socketId).emit("w3:party:note", { text: `${name} đã rời nhóm — nhóm giải tán.` }); } }
      parties.delete(P.id);
      return;
    }
    if (P.leader === pid) P.leader = P.members[0];
    noteParty(P, why === "off" ? `${name} mất kết nối, đã rời nhóm.` : why === "kicked" ? `${name} đã ra khỏi nhóm.` : `${name} đã rời nhóm.`);
    pushParty(P);
  }
  /** Vào lại thế giới 3D (đổi map / mạng chập chờn) → gửi lại trạng thái nhóm */
  function partyRejoin(m) { const P = partyOfPid(m.playerId); if (P) { P.off.delete(m.playerId); pushParty(P); } }

  io.on("connection", socket => {
    // Vào map 3D của 1 lớp. ack({ ok, map, you, members, counts })
    safe(socket, "w3:join", (d, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      d = d || {};
      const pid = socket.data.playerId;
      const user = pid && onlineUsers.get(pid);
      if (!user || user.socketId !== socket.id) return reply({ ok: false, reason: "no_hello" });
      const key = str(d.map, 8);
      if (!MAPS.includes(key)) return reply({ ok: false, reason: "no_map" });
      const old = memberOf.get(pid);
      const w0 = rooms.get(key);
      if (w0 && w0.size >= (key === "world" ? WORLD_MAX : ROOM_MAX) && !(old && old.room === key)) return reply({ ok: false, reason: "full" });
      if (old) removeMember(old);
      const m = {
        sid: nextSid++, playerId: pid, name: user.name, className: user.className,
        pkmId: num(d.pkmId, 0, MAX_PKM_ID, 25), look: cleanLook(d.look), act: null,
        x: num(d.x, -COORD, COORD, 0), z: num(d.z, -COORD, COORD, 0), ry: num(d.ry, -10, 10, 0),
        room: key, socketId: socket.id, dirty: false, lastMoveAt: 0,
        lastStatus: statusOf(user), fight: null, fxWin: 0, fxCount: 0,
      };
      let w = rooms.get(key);
      if (!w) { w = new Map(); rooms.set(key, w); }
      m.key = keyOf(m.name, m.className);
      m.friends = old && old.friends ? old.friends : new Set();
      w.set(pid, m); memberOf.set(pid, m); byKey.set(m.key, m);
      socket.join(sockRoom(key));
      socket.to(sockRoom(key)).emit("w3:enter", pub(m));
      reply({ ok: true, map: key, you: pub(m), members: [...w.values()].filter(x => x !== m).map(pub), counts: counts(), key: m.key });
      partyRejoin(m);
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

    // Đổi ngoại hình nhân vật
    safe(socket, "w3:look", d => {
      const m = me(socket); if (!m || !d) return;
      const now = Date.now();
      if (now - (m.lookAt || 0) < 1000) return;
      m.lookAt = now; m.look = cleanLook(d);
      socket.to(sockRoom(m.room)).emit("w3:look", { sid: m.sid, look: m.look });
    });

    // Hoạt động (nhảy, ngồi, hát…): chỉ gửi cho người ở gần (thế giới chung) — giới hạn 2 lần/giây
    safe(socket, "w3:act", d => {
      const m = me(socket); if (!m || !d) return;
      const now = Date.now();
      if (now - (m.actAt || 0) < 450) return;
      m.actAt = now;
      const a = typeof d.a === "string" && ACT_RE.test(d.a) ? d.a : null;
      m.act = a;
      const msg = { sid: m.sid, a };
      const w = rooms.get(m.room); if (!w) return;
      if (m.room === "world") { for (const x of w.values()) if (x !== m && wnear(x, m)) io.to(x.socketId).emit("w3:act", msg); }
      else socket.to(sockRoom(m.room)).emit("w3:act", msg);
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

    // Chat 3 kênh: ch = "world" (mặc định, cả map/thế giới) · "friend" (to = sid hoặc toKey, chỉ khi 2 bên là bạn) · "party"
    safe(socket, "w3:chat", d => {
      const m = me(socket); if (!m || !d) return;
      const now = Date.now();
      if (now - (m.chatAt || 0) < CHAT_GAP_MS) return socket.emit("w3:chat_err", { reason: "fast" });
      if (now - (m.chatWin || 0) > 60000) { m.chatWin = now; m.chatN = 0; }
      if (++m.chatN > CHAT_PER_MIN) return socket.emit("w3:chat_err", { reason: "limit" });
      const raw = str(d.text, CHAT_MAX_LEN).replace(/[\u0000-\u001f]/g, " ");
      if (!raw) return;
      const msg = { sid: m.sid, key: m.key, name: m.name, cls: m.className, text: filter(raw), t: now, ch: "world" };
      const toSid = Number(d.to) || 0, toKey = str(d.toKey, 60);
      if (d.ch === "party") {
        const P = partyOfPid(m.playerId);
        if (!P) return socket.emit("w3:chat_err", { reason: "no_party" });
        m.chatAt = now; msg.ch = "party";
        for (const pid of P.members) { const x = memberOf.get(pid); if (x) io.to(x.socketId).emit("w3:chat", msg); }
      } else if (toSid || toKey || d.ch === "friend") {
        const target = toKey ? byKey.get(toKey) : [...memberOf.values()].find(x => x.sid === toSid);
        if (!target) return socket.emit("w3:chat_err", { reason: "gone" });
        if (!m.friends.has(target.key) || !target.friends.has(m.key)) return socket.emit("w3:chat_err", { reason: "not_friend" });
        m.chatAt = now;
        Object.assign(msg, { ch: "friend", to: target.sid, toKey: target.key, toName: target.name });
        io.to(target.socketId).emit("w3:chat", msg);
        socket.emit("w3:chat", msg);
      } else { m.chatAt = now; io.to(sockRoom(m.room)).emit("w3:chat", msg); }
    });

    // ── Bạn bè: danh sách khoá bạn (máy tự đọc từ Firebase rồi báo lên) ──
    safe(socket, "w3:friends", d => {
      const m = me(socket); if (!m || !d || !Array.isArray(d.keys)) return;
      m.friends = new Set(d.keys.slice(0, 40).map(k => str(k, 60)).filter(Boolean));
    });
    // Ai trong danh sách đang online, ở đâu. ack([{ key, on, where, sid, st, x, z }])
    safe(socket, "w3:presence", (d, ack) => {
      if (typeof ack !== "function" || !d || !Array.isArray(d.keys)) return;
      const keys = d.keys.slice(0, 40).map(k => str(k, 60));
      const online2d = new Map();
      for (const u of onlineUsers.values()) if (u.connected) online2d.set(keyOf(u.name, u.className), u);
      ack(keys.map(k => {
        const x = byKey.get(k);
        if (x) return { key: k, on: true, where: x.room === "world" ? "3d" : "map", sid: x.sid, st: x.lastStatus, x: r1(x.x), z: r1(x.z), name: x.name };
        const u = online2d.get(k);
        return u ? { key: k, on: true, where: "2d", st: statusOf(u) } : { key: k, on: false };
      }));
    });
    // Báo nhanh cho bạn ấy (nếu đang online) là có lời mời / đã đồng ý — máy bên kia đọc lại Firebase
    safe(socket, "w3:friend:ping", d => {
      const m = me(socket); if (!m || !d) return;
      const now = Date.now(); if (now - (m.pingAt || 0) < 800) return; m.pingAt = now;
      const t = byKey.get(str(d.toKey, 60));
      if (t) io.to(t.socketId).emit("w3:friend:ping", { fromKey: m.key, name: m.name, cls: m.className, kind: ["req", "acc", "del"].includes(d.kind) ? d.kind : "req" });
    });

    // ── Nhóm ──
    safe(socket, "w3:party:invite", (d, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      const m = me(socket); if (!m || !d) return reply({ ok: false, reason: "no_join" });
      const t = d.toKey ? byKey.get(str(d.toKey, 60)) : [...memberOf.values()].find(x => x.sid === Number(d.to));
      if (!t || t === m) return reply({ ok: false, reason: "gone" });
      let P = partyOfPid(m.playerId);
      if (P && P.members.includes(t.playerId)) return reply({ ok: false, reason: "already" });
      if (P && P.members.length >= PARTY_MAX) return reply({ ok: false, reason: "full" });
      if (!P) P = newParty(m.playerId);
      const now = Date.now();
      if (now - (P.invAt.get(t.playerId) || 0) < 5000) return reply({ ok: false, reason: "fast" });
      P.invAt.set(t.playerId, now);
      io.to(t.socketId).emit("w3:party:invite", { id: P.id, from: m.name, fromCls: m.className, fromKey: m.key, size: P.members.length });
      pushParty(P);
      reply({ ok: true });
    });
    safe(socket, "w3:party:answer", (d, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      const m = me(socket); if (!m || !d) return reply({ ok: false });
      const P = parties.get(Number(d.id));
      const inv = P && P.invAt.get(m.playerId);
      if (!P || !inv || Date.now() - inv > PARTY_INV_MS) return reply({ ok: false, reason: "expired" });
      P.invAt.delete(m.playerId);
      const leader = memberOf.get(P.leader);
      if (!d.yes) { if (leader) io.to(leader.socketId).emit("w3:party:note", { text: `${m.name} chưa vào nhóm lúc này.` }); return reply({ ok: true }); }
      if (P.members.length >= PARTY_MAX) return reply({ ok: false, reason: "full" });
      const old = partyOfPid(m.playerId); if (old && old !== P) leaveParty(m.playerId, "left");
      P.members.push(m.playerId); partyOf.set(m.playerId, P.id); P.off.delete(m.playerId);
      noteParty(P, `${m.name} đã vào nhóm!`);
      pushParty(P);
      reply({ ok: true });
    });
    safe(socket, "w3:party:leave", () => { const m = me(socket); if (m) leaveParty(m.playerId, "left"); });
    safe(socket, "w3:party:kick", d => {
      const m = me(socket); const P = m && partyOfPid(m.playerId); if (!P || P.leader !== m.playerId || !d) return;
      const t = byKey.get(str(d.key, 60)); const pid = t ? t.playerId : P.members.find(p => keyOfPid(p) === str(d.key, 60));
      if (pid && pid !== m.playerId && P.members.includes(pid)) leaveParty(pid, "kicked");
    });
    safe(socket, "w3:party:lead", d => {
      const m = me(socket); const P = m && partyOfPid(m.playerId); if (!P || P.leader !== m.playerId || !d) return;
      const t = byKey.get(str(d.key, 60)); if (t && P.members.includes(t.playerId)) { P.leader = t.playerId; noteParty(P, `${t.name} giờ là trưởng nhóm.`); pushParty(P); }
    });

    // ── Cùng nhóm đánh quái: chuyển tiếp nguyên gói (đã giới hạn cỡ) cho các bạn cùng nhóm ──
    safe(socket, "w3:coop", d => {
      const m = me(socket); const P = m && partyOfPid(m.playerId); if (!P || !d || typeof d !== "object") return;
      const now = Date.now();
      if (now - (m.coopWin || 0) > 1000) { m.coopWin = now; m.coopN = 0; }
      if (++m.coopN > 12) return;
      let js; try { js = JSON.stringify(d); } catch (e) { return; }
      if (js.length > 2500) return;
      const toKey = str(d.toKey, 60);
      for (const pid of P.members) {
        if (pid === m.playerId) continue;
        const x = memberOf.get(pid); if (!x || (toKey && x.key !== toKey)) continue;
        io.to(x.socketId).emit("w3:coop", { ...d, fromKey: m.key, fromSid: m.sid, fromName: m.name });
      }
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
        const movedM = [];
        for (const m of w.values()) {
          if (!m.dirty) continue;
          m.dirty = false;
          moved.push([m.sid, r1(m.x), r1(m.z), r1(m.ry)]); movedM.push(m);
        }
        if (!moved.length) continue;
        if (key !== "world") { io.to(sockRoom(key)).volatile.emit("w3:tick", moved); continue; }
        // thế giới mở: mỗi người chỉ nhận vị trí của người ở gần
        for (const r of w.values()) {
          const mine = [];
          for (let i = 0; i < movedM.length; i++) if (movedM[i] !== r && wnear(movedM[i], r)) mine.push(moved[i]);
          if (mine.length) io.to(r.socketId).volatile.emit("w3:tick", mine);
        }
      }
    } catch (e) { console.error("[w3 tick]", e); }
  }, TICK_MS);

  // Thế giới mở: 2 giây/lần gửi lại vị trí mọi người ở gần (người đứng yên vẫn hiện đúng chỗ khi mình đi tới)
  setInterval(() => {
    try {
      const w = rooms.get("world"); if (!w || w.size < 2) return;
      for (const r of w.values()) {
        const near = [];
        for (const m of w.values()) if (m !== r && wnear(m, r)) near.push([m.sid, r1(m.x), r1(m.z), r1(m.ry)]);
        if (near.length) io.to(r.socketId).volatile.emit("w3:tick", near);
      }
    } catch (e) { console.error("[w3 aoi]", e); }
  }, 2000);

  // 1 giây/lần: cập nhật trạng thái (rảnh / đang đấu…) + dọn người đã offline
  setInterval(() => {
    try {
      for (const m of [...memberOf.values()]) {
        const u = onlineUsers.get(m.playerId);
        if (!u || !u.connected) { removeMember(m); continue; }
        const st = statusOf(u);
        if (st !== m.lastStatus) { m.lastStatus = st; io.to(sockRoom(m.room)).emit("w3:status", { sid: m.sid, status: st }); }
      }
      // nhóm: mất kết nối quá 60 giây thì rời nhóm; lời mời quá 30 giây thì huỷ; gửi vị trí các bạn cùng nhóm
      const now = Date.now();
      for (const P of [...parties.values()]) {
        for (const [pid, t] of P.invAt) if (now - t > PARTY_INV_MS) P.invAt.delete(pid);
        for (const pid of [...P.members]) {
          if (memberOf.get(pid)) { P.off.delete(pid); continue; }
          if (!P.off.has(pid)) { P.off.set(pid, now); pushParty(P); }
          else if (now - P.off.get(pid) > PARTY_OFF_MS) leaveParty(pid, "off");
        }
        if (!parties.has(P.id)) continue;
        if (P.members.length === 1 && !P.invAt.size) { partyOf.delete(P.members[0]); const y = memberOf.get(P.members[0]); if (y) io.to(y.socketId).emit("w3:party", null); parties.delete(P.id); continue; }
        const pos = P.members.map(pid => memberOf.get(pid)).filter(Boolean).map(x => [x.key, r1(x.x), r1(x.z), x.room === "world" ? 1 : 0, x.sid, x.lastStatus || "idle"]);
        for (const pid of P.members) { const x = memberOf.get(pid); if (x && pos.length > 1) io.to(x.socketId).volatile.emit("w3:party:pos", pos); }
      }
    } catch (e) { console.error("[w3 status]", e); }
  }, 1000);
};
