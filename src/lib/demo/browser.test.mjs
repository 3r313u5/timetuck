import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { browserFixture } from "./browser-test-fixture.mjs";

const binary = [process.env.TIMETUCK_TEST_CHROMIUM,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].find(file => file && existsSync(file));

const init = `(async () => {
  const { DemoRepository } = await import("/lib/demo/index.ts");
  globalThis.now = "2026-03-30T07:00:00Z";
  globalThis.repository = name => new DemoRepository({ name, clock: () => new Date(now) });
  globalThis.reset = async (name, raw) => {
    if (raw === null) localStorage.removeItem("timetuck.v1");
    else localStorage.setItem("timetuck.v1", raw);
    globalThis.repo = repository(name);
    return await repo.load();
  };
  globalThis.task = (id, estimateMinutes = 60) => ({
    id, title: id, kind: "task", status: "open", certainty: "confirmed",
    categoryId: "profesional", estimateMinutes,
  });
  globalThis.event = (id, start, end) => ({
    id, title: id, kind: "event", status: "open", certainty: "confirmed",
    schedule: { precision: "range", start: start + "Z", end: end + "Z", timeZone: "UTC", endExclusive: true }
  });
  globalThis.request = { day: "2026-03-30", timeZone: "UTC", minimumMinutes: 25, durationMinutes: 60 };
  globalThis.confirm = (commandId, proposal, options = {}) => ({
    commandId, request, proposal, selectedIds: proposal.rows.map(row => row.id),
    acceptedLateIds: [], acceptIncompleteCoverage: false, ...options,
  });
  globalThis.attempt = async fn => {
    try { return await fn(); } catch (error) { return { code: error.code, message: error.message }; }
  };
})()`;

test("IndexedDB de la demo en Chromium", { skip: !binary && "Indica TIMETUCK_TEST_CHROMIUM", timeout: 45_000 }, async t => {
  const browser = await browserFixture(binary);
  t.after(() => browser.close());
  const a = await browser.tab();
  const b = await browser.tab();
  await Promise.all([a.run(init), b.run(init)]);

  await t.test("migra agenda ausente, vacía, válida y dañada, y conserva la original", async () => {
    assert.ok((await a.run('reset("sample", null)')).length > 0);
    assert.equal(await a.run('localStorage.getItem("timetuck.v1")'), null);
    assert.deepEqual(await a.run('reset("empty", \'{"version":1,"items":[]}\')'), []);
    assert.equal(await a.run(`(async () => {
      globalThis.raw = JSON.stringify({ version: 1, items: [{ ...task("legado"),
        deadline: "2026-03-30", schedule: { precision: "range", start: "2026-03-30T10:00:00Z",
          end: "2026-03-30T10:30:00Z", timeZone: "UTC", endExclusive: true } }] });
      return (await reset("valid", raw))[0].deadlineZone;
    })()`), "Europe/Madrid");
    assert.equal(await a.run('localStorage.getItem("timetuck.v1") === raw'), true);
    assert.equal(await a.run(`(async () => {
      await repo.update(items => [{ ...items[0], title: "editado" }]);
      return localStorage.getItem("timetuck.v1") === raw;
    })()`), true);
    assert.equal((await a.run('attempt(() => reset("corrupt", "{roto"))')).code, "legacy_invalid");
    assert.deepEqual(await a.run("repo.replace([])"), []);
    assert.equal(await a.run('localStorage.getItem("timetuck.v1")'), "{roto");
    assert.deepEqual(await b.run('repository("corrupt").load()'), []);
    assert.equal((await a.run('attempt(() => reset("future", \'{"version":2,"items":[]}\'))')).code, "legacy_invalid");
    assert.equal(await a.run('localStorage.getItem("timetuck.v1")'), '{"version":2,"items":[]}');
    assert.deepEqual(await b.run('repository("empty").load()'), []);
    assert.equal((await b.run('repository("valid").load()'))[0].title, "editado");
    const unknownDatabase = await a.run(`(async () => {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("unknown-db", 2);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => { request.result.close(); resolve(); };
      });
      return attempt(() => repository("unknown-db").load());
    })()`);
    assert.equal(unknownDatabase.code, "storage_version");
  });

  await t.test("dos pestañas serializan confirmación y temporizador, con recibos tras recarga", async () => {
    await a.run('reset("shared", \'{"version":1,"items":[]}\')');
    await b.run('globalThis.repo = repository("shared")');
    await b.run(`globalThis.change = new Promise(resolve => {
      const unsubscribe = repo.subscribe(async () => { unsubscribe(); resolve((await repo.snapshot()).preferences.timeZone); });
    }); void 0`);
    await a.run(`repo.setPreferences({ timeZone: "UTC", windows: [{ weekday: 1, start: "09:00", end: "18:00" }] })`);
    assert.equal(await b.run("change"), "UTC");
    const search = "repo.search(request).then(value => { globalThis.proposal = value; })";
    await Promise.all([a.run(search), b.run(search)]);
    const [first, second] = await Promise.all([
      a.run('repo.confirm(confirm("a", proposal))'), b.run('repo.confirm(confirm("b", proposal))'),
    ]);
    assert.deepEqual([first.rows[0].status, second.rows[0].status].sort(), ["aplicada", "ocupada"]);
    const savedCommand = await a.run('confirm("a", proposal)');
    assert.equal((await a.run('attempt(() => repo.confirm(confirm("a", proposal, { acceptedLateIds: ["otra"] })))')).code, "command_conflict");
    assert.equal((await a.run('attempt(() => repo.confirm(confirm("inventada", { ...proposal, warnings: ["retocada"] })))')).code, "invalid");

    const start = (title, commandId) => ({ action: "start", title, commandId, timeZone: "UTC", categoryId: null });
    const cmdA = start("A", "start-a");
    const cmdB = start("B", "start-b");
    const [timerA] = await Promise.all([
      a.run(`repo.trackingCommand(${JSON.stringify(cmdA)})`), b.run(`repo.trackingCommand(${JSON.stringify(cmdB)})`),
    ]);
    await a.reload();
    await a.run(init);
    await a.run('globalThis.repo = repository("shared")');
    const snapshot = await a.run("repo.snapshot()");
    assert.equal(snapshot.reservations.length, 1);
    assert.equal(snapshot.sources.length, 0);
    const { measurements } = await a.run("repo.trackingList()");
    assert.equal(measurements.length, 2);
    assert.equal(measurements.filter(row => row.state === "running").length, 1);
    assert.equal(measurements.flatMap(row => row.segments).filter(segment => segment.end === null).length, 1);
    assert.deepEqual(await a.run(`repo.trackingCommand(${JSON.stringify(cmdA)})`), timerA);
    assert.deepEqual(await a.run(`repo.confirm(${JSON.stringify(savedCommand)})`), first);
    assert.equal((await a.run(`attempt(() => repo.trackingCommand({ ...${JSON.stringify(cmdA)}, commandId: "missing", taskId: "ausente" }))`)).code,
      "not_found");
  });

  await t.test("confirma subconjuntos, conserva orígenes y reutiliza una propuesta tras recargar", async () => {
    await a.run(`(async () => {
      globalThis.repo = repository("partial");
      await repo.replace([{ ...task("A"), deadline: "2026-03-30T10:00:00Z" },
        { ...task("B"), deadline: "2026-03-31T17:00:00Z" }, task("C"),
        event("cita", "2026-03-30T10:00:00", "2026-03-30T11:00:00")]);
      const search = { ...request, taskId: "B" };
      const block = await repo.search(search);
      await repo.confirm(confirm("sembrar", block, { request: search }));
      globalThis.replan = { day: request.day, timeZone: "UTC", minimumMinutes: 25, taskIds: ["A", "C"] };
      globalThis.plan = await repo.replan(replan);
    })()`);
    const command = await a.run('confirm("partial", plan, { request: replan })');
    assert.equal(command.proposal.rows.length, 3);
    const partial = await a.run(`repo.confirm(confirm("solo-a", plan, { request: replan,
      selectedIds: plan.rows.filter(row => row.taskId === "A").map(row => row.id),
    }))`);
    assert.equal(partial.rows[0].status, "dependencia");
    await b.run(`repository("partial").update(items => [...items,
      event("nueva", "2026-03-30T11:00:00", "2026-03-30T12:00:00")])`);
    await a.reload();
    await a.run(init);
    const result = await a.run(`repository("partial").confirm(${JSON.stringify(command)})`);
    const statuses = Object.fromEntries(command.proposal.rows.map(row => [row.taskId, result.rows.find(r => r.id === row.id).status]));
    assert.deepEqual(statuses, { A: "dependencia", B: "ocupada", C: "aplicada" });
    const { reservations } = await a.run('repository("partial").snapshot()');
    assert.equal(reservations.find(row => row.taskId === "B").start, "2026-03-30T09:00:00.000Z");
  });

  await t.test("continuación manual y aceptación tardía explícita", async () => {
    const data = await a.run(`(async () => {
      globalThis.repo = repository("late");
      await repo.replace([{ ...task("A"), deadline: "2026-03-30T09:00:00Z" }]);
      const input = { ...request, taskId: "A" };
      const first = await repo.search(input);
      const [period] = first.lateSearches;
      const invalid = await attempt(() => repo.search({ ...input, lateFrom: "2026-04-14T09:00:00Z" }));
      const next = { ...input, lateFrom: period.until, taskId: period.taskId, reservationId: period.reservationId };
      const proposal = await repo.search(next);
      const [late] = proposal.manualAlternatives;
      const selection = { request: next, selectedIds: [late.id] };
      const missing = await repo.confirm(confirm("sin-excepcion", proposal, selection));
      const accepted = await repo.confirm(confirm("con-excepcion", proposal, { ...selection, acceptedLateIds: [late.id] }));
      return { invalid, missing, accepted, ordinary: proposal.rows.length, after: late.after.start, until: period.until };
    })()`);
    assert.equal(data.invalid.code, "invalid");
    assert.equal(data.ordinary, 0);
    assert.ok(data.after >= data.until);
    assert.equal(data.missing.rows[0].status, "vencida");
    assert.equal(data.accepted.rows[0].status, "aplicada");
  });

  await t.test("continuar un movimiento conserva ID, duración y vencimiento, y revalida la revisión", async () => {
    const data = await a.run(`(async () => {
      globalThis.repo = repository("late-move");
      await repo.replace([task("B")]);
      const input = { ...request, taskId: "B" };
      const offered = await repo.search(input);
      const result = await repo.confirm(confirm("original", offered, { request: input }));
      const id = result.rows[0].reservationId;
      const deadline = "2026-03-30T09:00:00Z";
      await repo.update(items => [{ ...items[0], deadline }]);
      const plan = await repo.replan({ day: request.day, timeZone: request.timeZone, minimumMinutes: 25, taskIds: [] });
      const [period] = plan.lateSearches;
      const lateInput = { ...input, lateFrom: period.until, reservationId: period.reservationId };
      const late = await repo.search(lateInput);
      const [row] = late.manualAlternatives;
      const selection = { request: lateInput, selectedIds: [row.id], acceptedLateIds: [row.id] };
      const pinned = await repo.updateReservation(id, { revision: row.reservationRevision, fixed: true, commandId: "pin" });
      const stale = await repo.confirm(confirm("obsoleta", late, selection));
      const unpinned = await repo.updateReservation(id, { revision: pinned.revision, fixed: false });
      const renewed = await repo.search(lateInput);
      const [current] = renewed.manualAlternatives;
      const moved = await repo.confirm(confirm("movida", renewed, {
        request: lateInput, selectedIds: [current.id], acceptedLateIds: [current.id],
      }));
      const snapshot = await repo.snapshot();
      return { result, stale, moved, snapshot, id, deadline, revision: unpinned.revision };
    })()`);
    assert.equal(data.stale.rows[0].status, "obsoleta");
    assert.equal(data.moved.rows[0].status, "aplicada");
    assert.equal(data.moved.rows[0].reservationId, data.id);
    assert.equal(data.snapshot.reservations.length, 1);
    assert.equal(data.snapshot.reservations[0].revision, data.revision + 1);
    assert.equal(data.snapshot.items[0].deadline, data.deadline);
    const duration = interval => Date.parse(interval.end) - Date.parse(interval.start);
    assert.equal(duration(data.result.rows[0].after), duration(data.moved.rows[0].after));
  });

  await t.test("la cuota revierte estado y recibo y deja el último commit disponible", async () => {
    await a.run(`(async () => {
      globalThis.repo = repository("quota");
      await repo.replace([task("guardada")]);
      const proposal = await repo.search(request);
      globalThis.command = confirm("quota", proposal);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === "state") throw new DOMException("Cuota simulada", "QuotaExceededError");
        return put.apply(this, args);
      };
      try { globalThis.failure = await attempt(() => repo.confirm(command)); }
      finally { IDBObjectStore.prototype.put = put; }
    })()`);
    const failure = await a.run("failure");
    assert.equal(failure.code, "storage_quota");
    assert.match(failure.message, /última versión guardada/);
    const state = await b.run('repository("quota").snapshot()');
    assert.equal(state.items[0].id, "guardada");
    assert.deepEqual(state.reservations, []);
    assert.equal((await a.run("repo.confirm(command)")).rows[0].status, "aplicada");
  });

  await t.test("borrar referencias conserva el informe y la sugerencia de las mediciones", async () => {
    const data = await a.run(`(async () => {
      globalThis.repo = repository("history");
      await repo.replace([task("B")]);
      const input = { ...request, taskId: "B" };
      const proposal = await repo.search(input);
      const result = await repo.confirm(confirm("history", proposal, { request: input }));
      const id = result.rows[0].reservationId;
      const record = { action: "manual", title: "B", categoryId: "profesional", timeZone: "UTC", day: request.day };
      await repo.trackingCommand({ ...record, commandId: "linked", reservationId: id, title: "", categoryId: null, minutes: 20 });
      await repo.trackingCommand({ ...record, commandId: "second", minutes: 30 });
      await repo.trackingCommand({ ...record, commandId: "third", minutes: 100 });
      await repo.replace([]);
      const [independent] = (await repo.snapshot()).reservations;
      await repo.deleteReservation(id, independent.revision, "delete");
      return {
        independent, report: await repo.trackingReport(request.day, "UTC"),
        suggestion: await repo.trackingSuggestion("B", "profesional"),
        measurements: (await repo.trackingList()).measurements,
      };
    })()`);
    assert.equal(data.independent.taskId, null);
    assert.equal(data.independent.title, "B");
    assert.deepEqual(data.report.categories, [{ categoryId: "profesional", reservedMinutes: 0, trackedMinutes: 150 }]);
    assert.deepEqual(data.suggestion, { minutes: 30, samples: 3 });
    assert.ok(data.measurements.every(row => row.reservationId === null && row.taskId === null));
  });
});
