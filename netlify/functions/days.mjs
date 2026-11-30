import { store, json, authorized, forbidden, istanbulNow, isOffice } from "../lib/common.mjs";
import { watchFromDay, watchDepFromDay } from "../lib/watch.mjs";
import { poll } from "../lib/poll.mjs";
import { notifySales } from "../lib/tg.mjs";
import { guideFromPin, dayForGuide, toursForGuide, sameGuide, guideOfTour } from "../lib/guide.mjs";

// Shared day storage, so every dispatcher and guide sees the same list.
// GET  /api/days                          -> days of the last 7 days, with vehicle assignments and "met" marks
// PUT  /api/day?d=15.10                   -> save a parsed day (body = day JSON)
// PUT  /api/state?d=15.10&kind=assign|met -> save vehicle assignments or guide "met" marks
export default async (req) => {
  const auth = await authorized(req);
  if (!auth.ok) return auth.res;
  const s = store();
  const url = new URL(req.url);
  const path = url.pathname;
  // a guide is known by his PIN; without a valid one he gets nothing
  let me = null;
  if (auth.role === "guide") {
    me = await guideFromPin(s, req);
    if (!me) return json({ error: "Нужен PIN гида", pin: true }, 401);
  }
  // the long archive: compact days (names, hotels, flights) and the excursion programs that already moved to the archive
  if (req.method === "GET" && path === "/api/arch") {
    if (!isOffice(auth)) return forbidden();
    const from = url.searchParams.get("from") || "0000-00-00", to = url.searchParams.get("to") || "9999-99-99";
    const keys = (await s.list({ prefix: "arch/" })).blobs.map((b) => b.key.slice(5)).filter((k) => k >= from && k <= to);
    const days = (await Promise.all(keys.map((k) => s.get("arch/" + k, { type: "json" })))).filter(Boolean);
    const [ta, tma] = await Promise.all(["tours-archive", "tourmarks-archive"].map((x) => s.get("state/00.00/" + x, { type: "json" }).then((v) => v || {})));
    const tours = Object.fromEntries(Object.entries(ta).filter(([, t]) => t && Array.isArray(t.days) && t.days.length && t.days[t.days.length - 1].d >= from && t.days[0].d <= to));
    const tm = Object.fromEntries(Object.entries(tma).filter(([k]) => tours[k.split("|")[0]]));
    return json({ days, tours, tm });
  }
  if (path === "/api/exportlog") {
    if (auth.role !== "admin") return forbidden();
    if (req.method === "GET") return json({ data: (await s.get("state/00.00/exportlog", { type: "json" })) || {} });
    if (req.method === "PUT") {
      const b = (await req.json()) || {};
      const prev = (await s.get("state/00.00/exportlog", { type: "json" })) || {};
      const list = Array.isArray(prev.list) ? prev.list : [];
      list.push({ at: new Date().toISOString(), from: String(b.from || "").slice(0, 10), to: String(b.to || "").slice(0, 10) });
      await s.setJSON("state/00.00/exportlog", { last: list[list.length - 1], list: list.slice(-50) });
      return json({ ok: true });
    }
  }
  if (req.method === "GET" && path === "/api/whoami") return json({ role: auth.role, me });

  // admin cabinet: passwords, guide PINs and the log of changes; only the admin
  // drivers and their PINs: operations and the administrator
  if (path === "/api/drivers") {
    if (!isOffice(auth)) return forbidden();
    if (req.method === "GET") return json({ drivers: (await s.get("state/00.00/drivers", { type: "json" })) || {}, bot: ((await s.get("state/00.00/tg", { type: "json" })) || {}).bot || null });
    if (req.method === "PUT") {
      const body = (await req.json()) || {};
      const log = (await s.get("auth/log", { type: "json" })) || [];
      const who = auth.role === "admin" ? "администратор" : "офис";
      const add = (what) => log.push({ at: new Date().toISOString(), what: what + " (" + who + ")" });
      const r = await saveDrivers(s, body.drivers || {}, add);
      if (r) return r;
      await s.setJSON("auth/log", log.slice(-500));
      return json({ ok: true });
    }
  }
  if (path === "/api/admin") {
    if (auth.role !== "admin") return forbidden();
    const log = (await s.get("auth/log", { type: "json" })) || [];
    if (req.method === "GET") {
      const pw = (await s.get("auth/passwords", { type: "json" })) || {};
      const pins = (await s.get("state/00.00/pins", { type: "json" })) || {};
      const drivers = (await s.get("state/00.00/drivers", { type: "json" })) || {};
      return json({ drivers, passwords: { ops: pw.ops || process.env.OPS_PASSWORD || "", guide: pw.guide || process.env.GUIDE_PASSWORD || "" }, fromEnv: { ops: !pw.ops, guide: !pw.guide }, pins, log: log.slice(-200).reverse() });
    }
    if (req.method === "PUT") {
      const body = (await req.json()) || {};
      const add = (what) => log.push({ at: new Date().toISOString(), what });
      if (body.passwords) {
        const pw = (await s.get("auth/passwords", { type: "json" })) || {};
        for (const k of ["ops", "guide"]) {
          const v = body.passwords[k];
          if (v === undefined) continue;
          const t = String(v || "").trim();
          if (t && t.length < 6) return json({ error: "Пароль — минимум 6 символов" }, 400);
          if (t && process.env.ADMIN_PASSWORD && t === process.env.ADMIN_PASSWORD.trim()) return json({ error: "Пароль не может совпадать с паролем администратора" }, 400);
          if (t) pw[k] = t; else delete pw[k];
          add((k === "ops" ? "Пароль операционного отдела" : "Пароль гидов") + " изменён");
        }
        if (pw.ops && pw.guide && pw.ops === pw.guide) return json({ error: "Пароли офиса и гидов должны отличаться" }, 400);
        await s.setJSON("auth/passwords", pw);
      }
      if (body.pins) {
        const old = (await s.get("state/00.00/pins", { type: "json" })) || {};
        const pins = {};
        const seen = new Set();
        for (const [n, p] of Object.entries(body.pins)) {
          const v = String(p || "").replace(/\D/g, "");
          if (!v) continue;
          if (v.length < 4 || v.length > 8) return json({ error: "PIN — от 4 до 8 цифр: " + n }, 400);
          if (seen.has(v)) return json({ error: "Одинаковый PIN у двух гидов: " + v }, 400);
          seen.add(v); pins[n] = v;
        }
        for (const n of new Set([...Object.keys(old), ...Object.keys(pins)])) {
          if (old[n] && !pins[n]) add("PIN забран: " + n);
          else if (!old[n] && pins[n]) add("PIN выдан: " + n);
          else if (old[n] !== pins[n]) add("PIN изменён: " + n);
        }
        await s.setJSON("state/00.00/pins", pins);
      }
      if (body.drivers) { const r = await saveDrivers(s, body.drivers, add); if (r) return r; }
      await s.setJSON("auth/log", log.slice(-500));
      return json({ ok: true });
    }
  }


  if (req.method === "GET" && path === "/api/days") {
    // Every uploaded day is kept for KEEP_DAYS (15) days after its date, then removed with its marks.
    const keep = Number(process.env.KEEP_DAYS || 15);
    const today = istanbulNow().date;
    const cutoff = Date.parse(today + "T00:00:00Z") - keep * 86400000;
    const { blobs } = await s.list({ prefix: "day/" });
    const archived = new Set((await s.list({ prefix: "arch/" }).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key.slice(5)));
    const days = [];
    for (const b of blobs) {
      const k = b.key.slice(4);
      const d = await s.get("day/" + k, { type: "json" });
      if (!d) continue;
      const iso = isoOf(d, k, today);
      if (!archived.has(iso)) await s.setJSON("arch/" + iso, archOf({ ...d, iso })).catch(() => {});
      if (Date.parse(iso + "T00:00:00Z") < cutoff) {
        await Promise.all(["day/" + k, "state/" + k + "/assign", "state/" + k + "/met", "state/" + k + "/eta", "state/" + k + "/extra", "watch/" + iso, "watchdep/" + iso, "live/" + iso].map((x) => s.delete(x).catch(() => {})));
        continue;
      }
      d.iso = d.iso || iso;
      d.assign = (await s.get("state/" + k + "/assign", { type: "json" })) || d.assign || {};
      d.met = (await s.get("state/" + k + "/met", { type: "json" })) || {};
      d.eta = (await s.get("state/" + k + "/eta", { type: "json" })) || {};
      d.manual = (await s.get("state/" + k + "/extra", { type: "json" })) || {};
      days.push(me ? dayForGuide(d, me) : d);
    }
    days.sort((a, b) => (a.iso < b.iso ? 1 : -1));
    return json({ days, keepDays: keep, role: auth.role, me });
  }

  // one cheap request instead of many: the version tag (etag) of every stored piece of the day and of the
  // shared data; phones download only what has changed since their last check
  if (req.method === "GET" && path === "/api/sync") {
    const dk = url.searchParams.get("d") || "";
    const tags = async (p) => { const o = {}; const { blobs } = await s.list({ prefix: p }); for (const b of blobs) o[b.key.slice(p.length)] = b.etag || ""; return o; };
    const [g, v, dt] = await Promise.all([tags("state/00.00/"), /^\d\d\.\d\d$/.test(dk) ? tags("state/" + dk + "/") : {}, /^\d\d\.\d\d$/.test(dk) ? tags("day/" + dk) : {}]);
    if (dt[""] != null) v.__day = dt[""];
    delete g.pins; if (auth.role !== "admin") { delete g.season; delete g.acct; } if (auth.role === "ops") { delete g.sales; delete g.prices; } delete g["tours-archive"]; delete g["tourmarks-archive"]; delete g["reports-archive"];
    return json({ g, v });
  }

  const d = url.searchParams.get("d") || "";
  if (!/^\d\d\.\d\d$/.test(d)) return json({ error: "Неверная дата" }, 400);

  // GET /api/day?d=dd.mm -> one day with its marks (a phone reloads it when the office uploads a new KAPAK for that day)
  if (req.method === "GET" && path === "/api/day") {
    const day = await s.get("day/" + d, { type: "json" });
    if (!day) return json({ day: null });
    day.iso = day.iso || isoOf(day, d, istanbulNow().date);
    day.assign = (await s.get("state/" + d + "/assign", { type: "json" })) || day.assign || {};
    day.met = (await s.get("state/" + d + "/met", { type: "json" })) || {};
    day.eta = (await s.get("state/" + d + "/eta", { type: "json" })) || {};
    day.manual = (await s.get("state/" + d + "/extra", { type: "json" })) || {};
    return json({ day: me ? dayForGuide(day, me) : day });
  }

  if (req.method === "PUT" && path === "/api/day") {
    if (!isOffice(auth)) return forbidden();
    const body = await req.json();
    if (!body || !Array.isArray(body.arr) || !Array.isArray(body.dep)) return json({ error: "Неверный формат дня" }, 400);
    body.key = d;
    body.savedAt = new Date().toISOString();
    // a new KAPAK for a day that already has marks: transfers are numbered by their place in the file, so the same
    // transfer can get another number — its guide marks move with it (and marks sent by phones with the old copy are translated)
    const old = await s.get("day/" + d, { type: "json" });
    if (old) {
      const map = remapDay(old, body);
      const newIds = new Set([...(body.arr || []), ...(body.dep || [])].map((g) => g && g.id).filter(Boolean));
      const moved = Object.fromEntries(Object.entries(map).filter(([a, b]) => a !== b));
      body.idmap = { ...Object.fromEntries(Object.entries(old.idmap || {}).map(([a, b]) => [a, map[b] || b])), ...moved };
      for (const [a, b] of Object.entries(body.idmap)) if (a === b) delete body.idmap[a];
      const changed = Object.keys(moved).length || [...(old.arr || []), ...(old.dep || [])].some((g) => g && g.id && newIds.has(g.id) && map[g.id] == null);
      if (changed) for (const k of ["met"]) {
        const st = await s.get("state/" + d + "/" + k, { type: "json" });
        if (st) await s.setJSON("state/" + d + "/" + k, moveKeys(st, map, newIds));
      }
    }
    await s.setJSON("day/" + d, body);
    // a small copy (names, hotels, flights) that is kept for a long time, for the hotel reconciliation and the period report
    if (/^\d{4}-\d\d-\d\d$/.test(body.iso || "")) await s.setJSON("arch/" + body.iso, archOf(body)).catch(() => {});
    // The flights in this KAPAK become the list the server follows for that date.
    const watch = watchFromDay(body);
    let started = null;
    if (/^\d{4}-\d\d-\d\d$/.test(body.iso || "")) {
      await s.setJSON("watch/" + body.iso, watch);
      await s.setJSON("watchdep/" + body.iso, watchDepFromDay(body));
      if (body.iso === istanbulNow().date) started = await poll({ force: true }).catch((e) => ({ error: String(e.message || e) }));
    }
    return json({ ok: true, watched: Object.keys(watch).length, poll: started });
  }

  if (req.method === "GET" && path === "/api/state") {
    const kind = url.searchParams.get("kind");
    if (!["assign", "met", "guides", "eta", "settings", "tours", "tourmarks", "extra", "reports", "pins", "prices", "sales", "season", "acct"].includes(kind)) return json({ error: "Неверный тип" }, 400);
    if (kind === "pins" && !isOffice(auth)) return forbidden();
    // sales and the price list: the administrator and the guides (their own buses); operations see nothing
    if ((kind === "sales" || kind === "prices") && auth.role === "ops") return forbidden();
    // the season plan is the director's: administrator only
    if (kind === "season" && auth.role !== "admin") return forbidden();
    // the accounts (income, expenses, taxes, debts): administrator only
    if (kind === "acct" && auth.role !== "admin") return forbidden();
    const data = (await s.get("state/" + d + "/" + kind, { type: "json" })) || {};
    if (me) {
      if (kind === "tours") {
        // the organizers of the guests in his own transfers (yesterday..tomorrow): whose bus they go on — names of buses and guides only
        const fk = (n) => String(n || "").toLocaleUpperCase("tr").replace(/İ/g, "I").replace(/Ş/g, "S").replace(/Ğ/g, "G").replace(/Ü/g, "U").replace(/Ö/g, "O").replace(/Ç/g, "C").replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim().split(" ").sort().join(" ");
        const want = new Set();
        const t0 = Date.parse(istanbulNow().date);
        for (const k of [-1, 0, 1]) {
          const iso = new Date(t0 + k * 864e5).toISOString().slice(0, 10);
          const day = await s.get("day/" + iso.slice(8, 10) + "." + iso.slice(5, 7), { type: "json" }).catch(() => null);
          if (!day) continue;
          const mine = dayForGuide(day, me);
          for (const g of [...(mine.arr || []), ...(mine.dep || [])]) for (const p of g.p || []) if (p && p[1]) want.add(fk(p[1]));
        }
        const orgs = {};
        if (want.size) for (const t of Object.values(data)) { if (!t || !t.gx) continue; for (const x of t.gx) if (x && !x.gone && want.has(fk(x.n))) orgs[fk(x.n)] = { bus: t.bus || "", guide: t.guide || "", kok: t.kok || "" }; }
        return json({ data: toursForGuide(data, me), orgs });
      }
      if (kind === "reports") return json({ data: Object.fromEntries(Object.entries(data).filter(([, r]) => r && sameGuide(r.author, me))) });
      // a guide gets his own phone and only the NAMES of the other guides (to mark who brought a guest)
      if (kind === "guides") return json({ data: Object.fromEntries(Object.entries(data).filter(([n]) => n !== "~off" && sameGuide(n, me))), names: Object.keys(data).filter((n) => n[0] !== "~") });
      if (kind === "sales") {
        // a guide sees the sales of his own buses only
        const T = (await s.get("state/00.00/tours", { type: "json" })) || {};
        const own = new Set(Object.values(T).filter((t) => t && guideOfTour(t, me)).map((t) => t.id));
        return json({ data: Object.fromEntries(Object.entries(data).filter(([, v]) => v && own.has(v.tid))) });
      }
      if (kind === "tourmarks") {
        // other buses' stop times stay (coordination); notes about other buses' guests do not
        const T = (await s.get("state/00.00/tours", { type: "json" })) || {};
        const own = new Set(Object.values(T).filter((t) => t && guideOfTour(t, me)).map((t) => t.id));
        return json({ data: Object.fromEntries(Object.entries(data).filter(([k]) => !k.includes("|gn|") || own.has(k.split("|")[0]))) });
      }
      if (kind === "met" || kind === "extra") {
        const day = (await s.get("day/" + d, { type: "json" })) || {};
        const man = (await s.get("state/" + d + "/extra", { type: "json" })) || {};
        const cut = dayForGuide({ ...day, manual: man, met: kind === "met" ? data : {} }, me);
        return json({ data: kind === "met" ? cut.met : cut.manual });
      }
    }
    return json({ data });
  }

  if (req.method === "PUT" && path === "/api/state") {
    const kind = url.searchParams.get("kind");
    // guides may only save their check-ins (and guest notes, kept with them) and excursion stops
    if (!isOffice(auth) && !["met", "tourmarks", "reports", "sales"].includes(kind)) return forbidden();
    if (kind === "pins") {
      // guide PINs: the office and the administrator; {name: pin} adds or changes one, {name: null} takes it away
      if (!isOffice(auth)) return forbidden();
      const body = (await req.json()) || {};
      const pins = (await s.get("state/00.00/pins", { type: "json" })) || {};
      const log = (await s.get("auth/log", { type: "json" })) || [];
      const who = auth.role === "admin" ? "администратор" : "офис";
      for (const [n, p] of Object.entries(body)) {
        if (p == null || p === "") { if (pins[n]) { delete pins[n]; log.push({ at: new Date().toISOString(), what: `PIN забран: ${n} (${who})` }); } continue; }
        const v = String(p).replace(/\D/g, "");
        if (v.length < 4 || v.length > 8) return json({ error: "PIN — от 4 до 8 цифр: " + n }, 400);
        if (Object.entries(pins).some(([k, x]) => k !== n && String(x) === v)) return json({ error: "Этот PIN уже у другого гида" }, 400);
        log.push({ at: new Date().toISOString(), what: `${pins[n] ? "PIN изменён" : "PIN выдан"}: ${n} (${who})` });
        pins[n] = v;
      }
      await s.setJSON("state/00.00/pins", pins);
      await s.setJSON("auth/log", log.slice(-500));
      return json({ ok: true, pins });
    }
    if (!["assign", "met", "guides", "eta", "settings", "tours", "tourmarks", "extra", "reports", "pins", "prices", "sales", "season", "acct"].includes(kind)) return json({ error: "Неверный тип" }, 400);
    const body = await req.json();
    if (kind === "extra") {
      // guests added by hand on the arrivals board (late booking, moved to another flight); one key per group
      const prev = (await s.get("state/" + d + "/extra", { type: "json" })) || {};
      for (const [k, v] of Object.entries(body || {})) { if (v == null) delete prev[k]; else prev[k] = v; }
      await s.setJSON("state/" + d + "/extra", prev);
      // follow the new flights too (without forcing a poll, so no extra API requests)
      const iso = url.searchParams.get("iso") || "";
      if (/^\d{4}-\d\d-\d\d$/.test(iso)) {
        const add = watchFromDay({ arr: Object.values(prev).filter((g) => g && g.fl), dep: [] });
        if (Object.keys(add).length) {
          const watch = (await s.get("watch/" + iso, { type: "json" })) || {};
          let ch = false;
          for (const [k, w] of Object.entries(add)) if (!watch[k]) { watch[k] = w; ch = true; }
          if (ch) await s.setJSON("watch/" + iso, watch);
        }
      }
      return json({ ok: true });
    }
    if ((kind === "sales" || kind === "prices") && auth.role === "ops") return forbidden();
    if (kind === "prices" && auth.role !== "admin") return forbidden();
    if (kind === "acct") {
      if (auth.role !== "admin") return forbidden();
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Нет данных" }, 400);
      if (JSON.stringify(body).length > 4.5e6) return json({ error: "Слишком много строк: загрузите выгрузку за меньший период" }, 413);
      await s.setJSON("state/00.00/acct", body);
      return json({ ok: true });
    }
    if (kind === "season") {
      if (auth.role !== "admin") return forbidden();
      if (!body || !Array.isArray(body.deps)) return json({ error: "Нет выездов" }, 400);
      await s.setJSON("state/00.00/season", { file: String(body.file || "").slice(0, 200), at: body.at || new Date().toISOString(), deps: body.deps.slice(0, 2000) });
      return json({ ok: true });
    }
    if (kind === "sales" || kind === "prices") {
      // sales: one key per sale; a guide may add or remove sales only for his own buses
      const prev = (await s.get("state/" + d + "/" + kind, { type: "json" })) || {};
      let own = null;const added = [];
      if (me) { const T = (await s.get("state/00.00/tours", { type: "json" })) || {}; own = new Set(Object.values(T).filter((t) => t && guideOfTour(t, me)).map((t) => t.id)); }
      for (const [k, v] of Object.entries(body || {})) {
        if (kind === "sales" && v && typeof v === "object" && !prev[k] && (!own || own.has(v.tid))) added.push({ ...v, id: k, ...(me ? { by: me } : {}) });
        if (own) {
          if (v == null) { if (prev[k] && own.has(prev[k].tid)) delete prev[k]; continue; }
          if (typeof v !== "object" || !own.has(v.tid)) continue;
          prev[k] = { ...v, by: me };
        } else if (v == null) delete prev[k]; else prev[k] = v;
      }
      await s.setJSON("state/" + d + "/" + kind, prev);
      // new sales go to the Telegram chats that subscribed (owner, administrator)
      if (added.length) await notifySales(s, added).catch(() => {});
      return json({ ok: true });
    }
    if (kind === "reports") {
      // incident reports from guides and the office, one key per report; only the office may delete one
      if (me) for (const v of Object.values(body || {})) if (v && typeof v === "object") v.author = me;
      const prev = (await s.get("state/" + d + "/reports", { type: "json" })) || {};
      for (const [k, v] of Object.entries(body || {})) {
        if (v == null) { if (isOffice(auth)) delete prev[k]; continue; }
        if (typeof v !== "object" || String(v.text || "").length > 5000) continue;
        prev[k] = { ...v, by: auth.role, savedAt: prev[k] ? prev[k].savedAt : new Date().toISOString() };
      }
      // reports older than 90 days move to an archive, so the list everyone downloads stays small
      const cut = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
      const old = Object.entries(prev).filter(([, r]) => r && r.date && r.date < cut);
      if (old.length) { const arch = (await s.get("state/" + d + "/reports-archive", { type: "json" })) || {}; for (const [k, r] of old) { arch[k] = r; delete prev[k]; } await s.setJSON("state/" + d + "/reports-archive", arch); }
      await s.setJSON("state/" + d + "/reports", prev);
      return json({ ok: true });
    }
    if (kind === "tours" || kind === "tourmarks") {
      // excursion programs and guide check-ins: one key per bus program / per stop, null removes it,
      // so a guide ticking a stop never overwrites an operator editing another program
      const prev = (await s.get("state/" + d + "/" + kind, { type: "json" })) || {};
      for (const [k, v] of Object.entries(body || {})) { if (v == null) delete prev[k]; else prev[k] = v; }
      // programs that ended more than 30 days ago (and their stop marks) move to an archive
      if (kind === "tours" && d === "00.00") {
        const cut = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
        const old = Object.entries(prev).filter(([k, t]) => k[0] !== "~" && t && Array.isArray(t.days) && t.days.length && t.days[t.days.length - 1].d < cut);
        if (old.length) {
          const [arch, tm, tma] = await Promise.all(["tours-archive", "tourmarks", "tourmarks-archive"].map((x) => s.get("state/00.00/" + x, { type: "json" }).then((v) => v || {})));
          const ids = new Set(old.map(([k]) => k));
          for (const [k, t] of old) { arch[k] = t; delete prev[k]; }
          for (const k of Object.keys(tm)) if (ids.has(k.split("|")[0])) { tma[k] = tm[k]; delete tm[k]; }
          await Promise.all([s.setJSON("state/00.00/tours-archive", arch), s.setJSON("state/00.00/tourmarks", tm), s.setJSON("state/00.00/tourmarks-archive", tma)]);
        }
      }
      await s.setJSON("state/" + d + "/" + kind, prev);
      return json({ ok: true });
    }
    if (kind === "eta") {
      // airport times typed by dispatchers, one key per flight; null removes it
      const prev = (await s.get("state/" + d + "/eta", { type: "json" })) || {};
      for (const [k, v] of Object.entries(body || {})) { if (v == null) delete prev[k]; else prev[k] = v; }
      await s.setJSON("state/" + d + "/eta", prev);
      return json({ ok: true, data: prev });
    }
    if (kind === "met") {
      // merge marks so two guides ticking at once do not overwrite each other; ids of an older KAPAK copy are translated
      const prev = (await s.get("state/" + d + "/met", { type: "json" })) || {};
      // the phone says which copy of the KAPAK it marks on (?v=savedAt); marks on an older copy are translated to today's numbering
      const cur = (await s.get("day/" + d, { type: "json" })) || {};
      const v = url.searchParams.get("v") || "";
      const idmap = v && cur.savedAt && v !== cur.savedAt ? cur.idmap || {} : {};
      for (const [id0, marks] of Object.entries(body || {})) { const id = idmap[id0] || id0; prev[id] = { ...(prev[id] || {}), ...marks }; }
      await s.setJSON("state/" + d + "/met", prev);
    } else {
      await s.setJSON("state/" + d + "/" + kind, body || {});
    }
    return json({ ok: true });
  }

  return json({ error: "Не найдено" }, 404);
};

// old transfer id -> new id when a KAPAK is uploaded again: the same kind, flight and hotel (and time, then names) is the same transfer
function remapDay(old, neu) {
  const map = {};
  const N = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const names = (g) => new Set((g.p || []).map((p) => (Array.isArray(p) ? N(p[1]) : "")).filter(Boolean));
  for (const kind of ["arr", "dep"]) {
    const used = new Set();
    const O = old[kind] || [], W = neu[kind] || [];
    const tries = [
      (a, b) => N(a.fl) === N(b.fl) && N(a.h) === N(b.h) && String(a.t || "") === String(b.t || ""),
      (a, b) => N(a.fl) === N(b.fl) && N(a.h) === N(b.h),
      (a, b) => { const A = names(a), B = names(b); if (!A.size || !B.size) return false; let n = 0; A.forEach((x) => { if (B.has(x)) n++; }); return n / Math.min(A.size, B.size) >= 0.5; },
    ];
    for (const t of tries) for (const a of O) {
      if (!a || !a.id || Object.prototype.hasOwnProperty.call(map, a.id)) continue;
      const b = W.find((b) => b && b.id && !used.has(b.id) && t(a, b));
      if (b) { used.add(b.id); map[a.id] = b.id; }
    }
  }
  return map;
}
// rename the keys of a day state ({groupId: …}) by the map, all at once (a→b and b→c do not collide)
// (map holds every matched transfer, also those that kept their id; a transfer that is gone from the new KAPAK loses its marks
//  only if its id now belongs to another transfer — hand-added groups and the like keep theirs)
function moveKeys(st, map, newIds) {
  const out = {};
  for (const [k, v] of Object.entries(st)) {
    if (Object.prototype.hasOwnProperty.call(map, k)) out[map[k]] = v;
    else if (!newIds.has(k)) out[k] = v;
  }
  return out;
}

// The compact copy of a day: per transfer the hotel, flight, PAX and names
function archOf(d) {
  const g = (x) => ({ h: String(x.h || ""), fl: String(x.fl || ""), pax: Number(x.pax) || (x.p || []).length, n: (x.p || []).map((p) => (Array.isArray(p) ? p[1] : "")).filter(Boolean) });
  return { iso: d.iso, arr: (d.arr || []).map(g), dep: (d.dep || []).map(g), h2h: (d.h2hList || []).map((x) => ({ from: x.from || "", h: x.h || "", pax: Number(x.pax) || 0 })) };
}

// The day's own ISO date, or a guess from "dd.mm" (this year, or last year if that would be far in the future).
function isoOf(d, k, today) {
  if (/^\d{4}-\d\d-\d\d$/.test(d.iso || "")) return d.iso;
  const [dd, mm] = k.split(".");
  let y = Number(today.slice(0, 4));
  let iso = `${y}-${mm}-${dd}`;
  if (Date.parse(iso) - Date.parse(today) > 60 * 86400000) iso = `${y - 1}-${mm}-${dd}`;
  return iso;
}

export const config = { path: ["/api/days", "/api/day", "/api/arch", "/api/exportlog", "/api/state", "/api/sync", "/api/whoami", "/api/admin", "/api/drivers"] };

// drivers with the tracking app: {id: {name, veh, phone, pin}}; PIN — 6 digits, different for everyone.
// Returns an error response, or nothing when saved.
async function saveDrivers(s, drivers, add) {
  const old = (await s.get("state/00.00/drivers", { type: "json" })) || {};
  const D = {}; const seen = new Set();
  for (const [id, d] of Object.entries(drivers || {})) {
    if (!d || !String(d.name || "").trim()) continue;
    const pin = String(d.pin || "").replace(/\D/g, "");
    if (pin.length !== 6) return json({ error: "PIN водителя — 6 цифр: " + d.name }, 400);
    if (seen.has(pin)) return json({ error: "Одинаковый PIN у двух водителей: " + pin }, 400);
    seen.add(pin);
    D[id] = { name: String(d.name).trim().slice(0, 60), veh: String(d.veh || "").trim().slice(0, 30), phone: String(d.phone || "").trim().slice(0, 30), pin };
  }
  for (const id of new Set([...Object.keys(old), ...Object.keys(D)])) {
    if (old[id] && !D[id]) { add("Водитель удалён: " + old[id].name); await s.delete("loc/" + id).catch(() => {}); }
    else if (!old[id]) add("Водитель добавлен: " + D[id].name + (D[id].veh ? " · " + D[id].veh : ""));
    else if (old[id].pin !== D[id].pin) add("PIN водителя изменён: " + D[id].name);
  }
  await s.setJSON("state/00.00/drivers", D);
}
