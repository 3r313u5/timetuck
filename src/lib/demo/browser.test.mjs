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

const initReorganize = `(async () => {
  const { initialReorganization, reorganizeToday } = await import("/lib/planning/reorganize.ts");
  const { reorganizeOptions } = await import("/lib/planning/reorganize-context.ts");
  const { defaultPlanningPreferences } = await import("/lib/planning-model.ts");
  globalThis.now = "2026-03-31T08:00:00Z";
  globalThis.seedPlan = async name => {
    globalThis.repo = repository(name);
    const schedule = { start: "2026-03-31", precision: "day", timeZone: "UTC", endExclusive: false };
    await repo.replace([{ ...task("A", 20), schedule }, { ...task("B", 20), schedule },
      { ...task("copia", 20), schedule, sourceProvider: "local", externalId: "remota" }]);
    await repo.setPreferences(defaultPlanningPreferences("UTC"));
    const req = { ...request, taskId: "A", day: schedule.start, durationMinutes: 20, minimumMinutes: 10,
      windows: [{ weekday: 2, start: "11:00", end: "11:20" }] };
    const offered = await repo.search(req);
    return (await repo.confirm(confirm("origen", offered, { request: req }))).rows[0].reservationId;
  };
  globalThis.arrange = async (configure = null) => {
    const state = await repo.snapshot();
    const clock = new Date(now);
    const request = initialReorganization(reorganizeOptions(state, clock), clock);
    request.energy = "low";
    request.breakMinutes = 5;
    for (const task of request.tasks) task.split = task.startToday = true;
    configure?.(request);
    return { action: "apply", commandId: "aplicar", request, proposal: reorganizeToday(state, request, clock) };
  };
  globalThis.inverse = { action: "undo", operationId: "aplicar", commandId: "deshacer" };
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

  await Promise.all([a.run(initReorganize), b.run(initReorganize)]);
  await t.test("reorganizar en dos pestañas · previa sin escrituras, división, pausa, recibos e inversa tras recargar", async () => {
    const origin = await a.run('seedPlan("organizar")');
    await b.run('globalThis.repo = repository("organizar")');
    const { cmd, writes } = await a.run(`(async () => {
      const put = IDBObjectStore.prototype.put;
      const writes = [];
      IDBObjectStore.prototype.put = function(...args) { writes.push(this.name); return put.apply(this, args); };
      try {
        await arrange(input => { input.priorityId = "B"; });
        return { cmd: await arrange(), writes };
      } finally { IDBObjectStore.prototype.put = put; }
    })()`);
    assert.deepEqual(writes, []);
    assert.deepEqual(cmd.request.tasks.map(row => row.taskId), ["A", "B"]);
    assert.deepEqual(cmd.proposal.days.map(row => row.minutes), [20, 10, 10, 0, 0, 0]);
    assert.equal(cmd.proposal.pause.start, "2026-03-31T09:20:00.000Z");
    const [one, two] = await Promise.all([
      a.run(`attempt(() => repo.reorganize(${JSON.stringify(cmd)}))`),
      b.run(`attempt(() => repo.reorganize(${JSON.stringify({ ...cmd, commandId: "competidora" })}))`),
    ]);
    assert.deepEqual([one.action ?? one.code, two.action ?? two.code].sort(), ["apply", "reorganization_changed"]);
    const saved = one.action ? one : two;
    cmd.commandId = saved.commandId;
    const inverse = { action: "undo", operationId: saved.commandId, commandId: "inversa" };
    await a.reload();
    await a.run(init);
    await a.run(initReorganize);
    await a.run('globalThis.repo = repository("organizar")');
    const state = await a.run("repo.snapshot()");
    assert.deepEqual(state.reorganization.last, saved);
    assert.equal(state.reservations.length, 5);
    assert.equal(state.reservations.find(row => row.id === origin).revision, 2);
    assert.equal(state.reservations.find(row => row.fixed).taskId, null);
    assert.deepEqual(saved.balances.map(row => row.after), [0, 0]);
    assert.deepEqual(await a.run(`repo.reorganize(${JSON.stringify(cmd)})`), saved);
    const different = { ...cmd, request: { ...cmd.request, minimumMinutes: 5 } };
    assert.equal((await a.run(`attempt(() => repo.reorganize(${JSON.stringify(different)}))`)).code, "command_conflict");
    const restored = await b.run(`repo.reorganize(${JSON.stringify(inverse)})`);
    assert.deepEqual(await a.run(`repo.reorganize(${JSON.stringify(inverse)})`), restored);
    assert.equal(restored.sequence, 2);
    assert.deepEqual(await b.run(`repo.reorganize(${JSON.stringify(cmd)})`), saved);
    const current = await a.run("repo.snapshot()");
    assert.deepEqual(current.reorganization.last, restored);
    assert.deepEqual(current.reservations.map(row => [row.id, row.revision, row.start]), [[origin, 3, "2026-03-31T11:00:00.000Z"]]);
    assert.deepEqual(current.items, state.items);
    assert.equal((await a.run(`attempt(() => repo.reorganize({ ...${JSON.stringify(inverse)}, commandId: "otra" }))`)).code, "reorganization_changed");
  });

  await t.test("reorganizar · cuota al guardar el estado revierte también recibo, pausa e inversa", async () => {
    await a.run('seedPlan("sin-espacio")');
    const before = await a.run("repo.snapshot()");
    await a.run(`globalThis.quota = async cmd => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(...args) {
        if (this.name === "state") throw new DOMException("Sin espacio", "QuotaExceededError");
        return put.apply(this, args);
      };
      try { return await attempt(() => repo.reorganize(cmd)); }
      finally { IDBObjectStore.prototype.put = put; }
    }; void 0`);
    await a.run("arrange().then(cmd => { globalThis.plan = cmd; })");
    assert.equal((await a.run("quota(plan)")).code, "storage_quota");
    assert.deepEqual(await b.run('repository("sin-espacio").snapshot()'), before);
    await a.run("repo.reorganize(plan)");
    const applied = await b.run('repository("sin-espacio").snapshot()');
    assert.equal(applied.reservations.length, 5);
    assert.equal((await a.run("quota(inverse)")).code, "storage_quota");
    assert.deepEqual(await a.run("repo.snapshot()"), applied);
    await a.run("repo.reorganize(inverse)");
    assert.equal((await a.run("repo.snapshot()")).reservations.length, 1);
  });

  await t.test("reorganizar · el reloj y los valores se comprueban después del último put, aún dentro de la transacción", async () => {
    await a.run('seedPlan("ultimo-put")');
    const before = await a.run("repo.snapshot()");
    await a.run(`globalThis.atWrite = async mode => {
      const plan = await arrange();
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        if (this.name === "state") {
          if (mode === "clock") globalThis.now = "2026-03-31T09:00:00Z";
          else {
            value = structuredClone(value);
            value.reservations[0].revision++;
          }
        }
        return put.call(this, value, key);
      };
      try { return await attempt(() => repo.reorganize(plan)); }
      finally {
        IDBObjectStore.prototype.put = put;
        globalThis.now = "2026-03-31T08:00:00Z";
      }
    }; void 0`);
    for (const mode of ["clock", "revision"]) {
      assert.equal((await a.run(`atWrite("${mode}")`)).code, "reorganization_changed");
      assert.deepEqual(await b.run('repository("ultimo-put").snapshot()'), before);
    }
    assert.equal((await a.run("arrange().then(cmd => repo.reorganize(cmd))")).sequence, 1);
  });

  await t.test("reorganizar · otra pestaña edita, se mueve el reloj o cambia una reserva antes de deshacer", async () => {
    const id = await a.run('seedPlan("conflicto")');
    await b.run('globalThis.repo = repository("conflicto")');
    await a.run("arrange().then(cmd => { globalThis.plan = cmd; })");
    await b.run(`repo.update(items => [...items, event("ocupada", "2026-03-31T09:10:00", "2026-03-31T09:40:00")])`);
    assert.equal((await a.run("attempt(() => repo.reorganize(plan))")).code, "reorganization_changed");
    assert.equal((await a.run("repo.snapshot()")).reservations.length, 1);
    await a.run("arrange().then(cmd => { globalThis.plan = cmd; })");
    await a.run('globalThis.now = "2026-03-31T09:05:00Z"');
    assert.equal((await a.run("attempt(() => repo.reorganize(plan))")).code, "reorganization_changed");
    await a.run('globalThis.now = "2026-03-31T08:05:00Z"');
    await a.run("repo.reorganize(plan)");
    await b.run(`repo.updateReservation("${id}", { revision: 2, title: "Cambio posterior" })`);
    const edited = await a.run("repo.snapshot()");
    assert.equal(edited.reorganization.last.changes.find(row => row.after.id === id).after.title, "A");
    assert.equal((await a.run("attempt(() => repo.reorganize(inverse))")).code, "reorganization_changed");
    assert.deepEqual(await b.run("repo.snapshot()"), edited);
  });

  await t.test("reorganizar · declarar una pasada, dejarla sin hora y recuperar su identidad", async () => {
    const id = await a.run('seedPlan("declarar")');
    await a.run('globalThis.now = "2026-03-31T20:00:00Z"');
    await a.run(`repo.update(items => items.map(item => ({ ...item, deadline: "2026-03-31", deadlineZone: "UTC" })))`);
    const saved = await a.run(`(async () => {
      const draft = await arrange(input => {
        input.tasks = [{ taskId: "A", includePending: false, split: false, startToday: false,
          origins: [{ reservationId: "${id}", unstarted: true, allowUnscheduled: true }] }];
      });
      return repo.reorganize(draft);
    })()`);
    assert.deepEqual(saved.balances.map(row => [row.before, row.after]), [[0, 20]]);
    assert.equal((await b.run('repository("declarar").snapshot()')).reorganization.deleted[0].id, id);
    await a.run("repo.reorganize(inverse)");
    const restored = await b.run('repository("declarar").snapshot()');
    assert.deepEqual(restored.reservations.map(row => [row.id, row.revision]), [[id, 3]]);
  });
});
