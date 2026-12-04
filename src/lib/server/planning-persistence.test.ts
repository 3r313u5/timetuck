import test from "node:test";
import assert from "node:assert/strict";
import { createPgliteExecutor } from "./db.ts";
import type { SqlExecutor } from "./db.ts";
import type { AppContext } from "./context.ts";
import { MemoryCacheStore } from "./redis.ts";
import { ensureSchema, MIGRATIONS } from "./migrations.ts";
import { withAccountTransaction, withCommandReceipt } from "./account-transaction.ts";
import { createItem, updateItem, getItem, deleteItem, listItems, replaceItems } from "./repositories.ts";
import { defaultPlanningPreferences } from "../planning-model.ts";

const userInsert = `INSERT INTO users(id,email,password_hash,display_name,role,default_zone,ai_quota_tier,
  daily_ai_limit,daily_voice_limit,created_at,updated_at) VALUES($1,$1,'fixture',$1,'user',$2,'demo',10,5,now(),now())`;
async function seedOldSchema(db: SqlExecutor) {
  await db.transaction(async tx => {
    await tx.query("CREATE TABLE schema_migrations(id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)");
    for (const migration of MIGRATIONS.slice(0, 2)) {
      for (const statement of migration.statements) await tx.query(statement);
      await tx.query("INSERT INTO schema_migrations VALUES($1,now())", [migration.id]);
    }
    await tx.query(userInsert, ["ana","Asia/Tokyo"]);
    await tx.query(userInsert, ["bea","Invalida/Heredada"]);
    await tx.query(`INSERT INTO life_categories(id,user_id,slug,label,color_token,icon,created_at)
      VALUES('cat','ana','cat','Categoría','sky','work',now())`);
    await tx.query(`INSERT INTO category_rules(id,user_id,category_id,match_field,match_type,pattern,created_at)
      VALUES('rule','ana','cat','title','contains','preparar',now())`);
    await tx.query(`INSERT INTO calendar_connections(id,user_id,provider,external_account_id,account_email,
      encrypted_tokens,scopes,created_at,updated_at) VALUES('con','ana','google','external','fixture','fixture','',now(),now())`);
    await tx.query(`INSERT INTO calendar_sources(id,user_id,connection_id,external_id,name,access_role,selected,
      sync_cursor,created_at,updated_at) VALUES('src','ana','con','cal','Trabajo','writer',TRUE,'cursor',now(),now())`);
    await tx.query(`INSERT INTO agenda_items(id,user_id,title,kind,status,certainty,deadline,category_id,
        category_locked,schedule_precision,schedule_start,schedule_end,schedule_zone,created_at,updated_at)
      VALUES('t','ana','Preparar','task','open','confirmed','2026-03-29','cat',TRUE,'range',
        '2026-03-27T09:00:00Z','2026-03-27T09:30:00Z','UTC',now(),now()),
        ('u','bea','Tarea B','task','open','confirmed','2026-04-01T22:00:00Z',NULL,FALSE,NULL,NULL,NULL,NULL,now(),now())`);
    await tx.query(`INSERT INTO agenda_items(id,user_id,title,kind,status,certainty,source_provider,source_id,external_id,
      sync_status,conflict_remote_json,created_at,updated_at)
      VALUES('google','ana','Reunión','event','open','forecast','google','src','externo','conflict','{"title":"Otro"}',now(),now()),
        ('copy','ana','Desconectado','event','open','confirmed','local',NULL,'otro','synced',NULL,now(),now())`);
    await tx.query("INSERT INTO quota_usage_daily VALUES ('ana','2026-03-27',7,3,now())");
  });
}

const insertReservation = `INSERT INTO reservations(user_id,id,task_id,category_id,title,starts_at,ends_at,time_zone)
  VALUES($1,$2,$3,$4,'Preparar','2026-03-27 12:00Z','2026-03-27 12:30Z','Asia/Tokyo')`;
const insertMeasurement = `INSERT INTO measurements(user_id,id,reservation_id,task_id,title,category_id,time_zone,state)
  VALUES($1,'med',$2,$3,'Preparar',$4,'Asia/Tokyo','running')`;
const insertLink = `INSERT INTO publication_links(user_id,id,reservation_id,source_id,external_account_id,calendar_id,event_id,marker)
  VALUES($1,'link','res',$2,'acct','cal','event','marker')`;

test("003 preserva ambas cuentas de 001/002 y las relaciones conservan su pertenencia al reemplazar la agenda", async t => {
  const db = await createPgliteExecutor();
  t.after(() => db.close?.());
  const ctx: AppContext = { db, now: () => new Date("2026-03-27T00:00Z"), cache: new MemoryCacheStore() };
  await seedOldSchema(db);
  await ensureSchema(db);
  await ensureSchema(db);
  const items = await listItems(ctx,"ana");
  assert.deepEqual(items.map(i => i.id).sort(), ["copy","google","t"]);
  const task = await getItem(ctx,"ana","t");
  assert.deepEqual([task.title,task.deadline,task.deadlineZone,task.categoryLocked,task.estimateMinutes,task.revision],
    ["Preparar","2026-03-29","Asia/Tokyo",true,undefined,1]);
  assert.equal(task.schedule?.end,"2026-03-27T09:30:00Z");
  const imported = await getItem(ctx,"ana","google");
  assert.deepEqual([imported.busy,imported.syncStatus,imported.conflictRemote?.title],[true,"conflict","Otro"]);
  const other = await getItem(ctx,"bea","u");
  assert.deepEqual([other.deadline,other.deadlineZone],["2026-04-01T22:00:00Z","Europe/Madrid"]);
  assert.deepEqual(await db.query("SELECT sync_cursor, selected, counts_for_availability, refresh_pending FROM calendar_sources"),
    [{ sync_cursor: "cursor", selected: true, counts_for_availability: true, refresh_pending: true }]);
  assert.deepEqual(await db.query("SELECT ai_requests,voice_requests FROM quota_usage_daily"),[{ ai_requests: 7, voice_requests: 3 }]);
  assert.deepEqual(await db.query("SELECT id,category_id FROM category_rules"),[{ id: "rule", category_id: "cat" }]);
  assert.deepEqual(await db.query("SELECT time_zone,windows FROM planning_preferences WHERE user_id='ana'"),
    [{ time_zone: "Asia/Tokyo", windows: defaultPlanningPreferences("Asia/Tokyo").windows }]);
  await assert.rejects(db.query("UPDATE agenda_items SET source_id='src' WHERE user_id='bea'"), { code: "23503" });
  await assert.rejects(db.query("UPDATE agenda_items SET category_id='cat' WHERE user_id='bea'"), { code: "23503" });

  for (const taskId of ["google","u","missing"]) {
    await assert.rejects(db.query(insertReservation,["ana","res",taskId,null]),{ code: "23503" });
  }
  await db.query(insertReservation,["ana","res","t","cat"]);
  await assert.rejects(db.query(insertReservation,["bea","res","u","cat"]),{ code: "23503" });
  await assert.rejects(db.query(insertMeasurement,["bea","res","u",null]),{ code: "23503" });
  await db.query(insertReservation,["bea","res","u",null]);
  await assert.rejects(db.query(insertLink,["bea","src"]),{ code: "23503" });
  await db.query(insertLink,["ana","src"]);
  await db.query(`INSERT INTO publication_intents(user_id,link_id,generation,revision,operation)
    VALUES('ana','link',1,1,'create')`);
  await db.query(insertMeasurement,["ana","res","t","cat"]);
  await db.query(insertMeasurement,["bea","res","u",null]);
  await db.query(`INSERT INTO time_segments VALUES('ana','s','med',now(),NULL),('bea','s','med',now(),NULL)`);
  await assert.rejects(db.query("INSERT INTO time_segments VALUES('ana','s2','med',now(),NULL)"),{ code: "23505" });
  const updated = await updateItem(ctx,"ana","t",{ deadline: "2026-03-30", estimateMinutes: 45 });
  assert.deepEqual([updated.deadline,updated.deadlineZone,updated.estimateMinutes,updated.revision],
    ["2026-03-30","Asia/Tokyo",45,2]);
  assert.deepEqual((await db.query("SELECT task_id,revision FROM reservations WHERE user_id='ana'"))[0],{ task_id: "t", revision: 1 });
  for (const invalid of [-1,0,1.5,2147483648]) {
    await assert.rejects(updateItem(ctx,"ana","t",{ estimateMinutes: invalid }),{ code: "invalid" });
  }
  await assert.rejects(updateItem(ctx,"ana","copy",{ estimateMinutes: 20 }),{ code: "invalid" });
  assert.equal((await updateItem(ctx,"ana","copy",{ busy: false })).busy,false);
  const replaced = await replaceItems(ctx,"ana",[]);
  assert.deepEqual(replaced.map(i => i.id).sort(),["copy","google"]);
  for (const table of ["reservations","measurements"]) {
    assert.deepEqual(await db.query(`SELECT task_id,title,category_id,revision FROM ${table} WHERE user_id='ana'`),
      [{ task_id: null, title: "Preparar", category_id: "cat", revision: 2 }]);
    assert.deepEqual(await db.query(`SELECT task_id FROM ${table} WHERE user_id='bea'`),[{ task_id: "u" }]);
  }
  assert.deepEqual(await db.query("SELECT state FROM publication_intents WHERE user_id='ana'"),[{ state: "pending" }]);
  assert.deepEqual(await db.query("SELECT active FROM publication_links WHERE user_id='ana'"),[{ active: true }]);
  const agendaDraft = { kind: "task", title: "Nueva" };
  await replaceItems(ctx,"ana",Array.from({ length: 499 }, () => agendaDraft));
  await createItem(ctx,"ana",agendaDraft);
  await assert.rejects(createItem(ctx,"ana",agendaDraft),{ code: "limit" });
  assert.equal((await listItems(ctx,"ana")).length,502);
});

test("CRUD antiguo bloquea primero la cuenta; comandos, efectos y recibos comparten commit y rollback", async t => {
  const db = await createPgliteExecutor();
  t.after(() => db.close?.());
  await ensureSchema(db);
  for (const id of ["ana","bea"]) await db.query(userInsert,[id,"UTC"]);
  const firstQueries: string[] = [];
  const observed: SqlExecutor = {
    mode: db.mode, query: db.query.bind(db),
    transaction: work => db.transaction(tx => {
      let first = true;
      return work({ ...tx, query: (sql, params) => {
        if (first) firstQueries.push(sql);
        first = false;
        return tx.query(sql,params);
      } });
    }),
  };
  const ctx: AppContext = { db: observed, now: () => new Date(), cache: new MemoryCacheStore() };
  const task = await createItem(ctx,"ana",{ kind: "task", title: "A" });
  await updateItem(ctx,"ana",task.id,{ estimateMinutes: 50 });
  await deleteItem(ctx,"ana",task.id);
  await replaceItems(ctx,"ana",[]);
  assert.equal(firstQueries.length,4);
  assert.ok(firstQueries.every(sql => /FROM users WHERE id = \$1 FOR UPDATE/i.test(sql)));

  let writes = 0;
  const command = (userId: string, content: object) => withAccountTransaction(ctx,userId,tx =>
    withCommandReceipt(tx,userId,"reserve","same",content,async () => {
      await tx.query(insertReservation,[userId,"r",null,null]);
      return { write: ++writes };
    }));
  const [a,b] = await Promise.all([command("ana",{ a: 1, b: 2 }),command("ana",{ b: 2, a: 1 })]);
  assert.deepEqual(a,{ write: 1 });
  assert.deepEqual(b,a);
  await assert.rejects(command("ana",{ a: 3 }),{ code: "command_conflict" });
  assert.deepEqual(await command("bea",{ a: 3 }),{ write: 2 });
  await assert.rejects(withAccountTransaction(ctx,"ana",async tx => {
    await withCommandReceipt(tx,"ana","reserve","rollback",{},async () => {
      await tx.query(insertReservation,["ana","rolled-back",null,null]);
      return {};
    });
    throw new Error("revertir");
  }),/revertir/);
  assert.deepEqual(await db.query("SELECT id FROM reservations WHERE id='rolled-back'"),[]);
  assert.deepEqual(await db.query("SELECT command_id FROM command_receipts WHERE command_id='rollback'"),[]);
});
