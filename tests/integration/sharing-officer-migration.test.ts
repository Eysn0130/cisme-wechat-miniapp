import {beforeAll,afterAll,it,expect} from 'vitest';
import {readFile} from 'node:fs/promises';
import {testPool,resetDatabase} from '@cisme/testkit';
const pool=testPool();let up:string,down:string,v2Up:string,v2Down:string,approvalUp:string,approvalDown:string,checkoutUp:string,checkoutDown:string,repairUp:string,repairDown:string,confirmedUp:string,confirmedDown:string;
beforeAll(async()=>{
 await resetDatabase(pool);
 [up,down]=(await readFile('db/migrations/202611140001_sharing_officer.sql','utf8')).split('-- migrate:down') as [string,string];
 [v2Up,v2Down]=(await readFile('db/migrations/202611240001_sharing_agreement_v2.sql','utf8')).split('-- migrate:down') as [string,string];
 [approvalUp,approvalDown]=(await readFile('db/migrations/202611280001_sharing_officer_approval.sql','utf8')).split('-- migrate:down') as [string,string];
 [checkoutUp,checkoutDown]=(await readFile('db/migrations/202612010002_sharing_product_checkout.sql','utf8')).split('-- migrate:down') as [string,string];
 [repairUp,repairDown]=(await readFile('db/migrations/202612010003_sharing_order_attribution_repair.sql','utf8')).split('-- migrate:down') as [string,string];
 [confirmedUp,confirmedDown]=(await readFile('db/migrations/202612010004_sharing_confirmed_order.sql','utf8')).split('-- migrate:down') as [string,string];
});
afterAll(async()=>{await pool.end();});
it('removes only the unused bootstrap and reapplies while preserving prior tables',async()=>{
 const c=await pool.connect();try{await c.query('BEGIN');
  const [timingUp,timingDown]=(await readFile('db/migrations/202612270002_sharing_receipt_policy.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(timingDown);await c.query(timingUp);await c.query(timingDown);
  const [officerUp,officerDown]=(await readFile('db/migrations/202612270001_officer_wechat_transfer.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(officerDown);await c.query(officerUp);await c.query(officerDown);
  const [profitUp,profitDown]=(await readFile('db/migrations/202612260003_wechat_profit_sharing.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(profitDown);await c.query(profitUp);await c.query(profitDown);
  const [transferUp,transferDown]=(await readFile('db/migrations/202612260002_sharing_transfer.sql','utf8')).split('-- migrate:down') as [string,string];
  const views=async()=> (await c.query(`SELECT relname,pg_get_viewdef(oid) AS definition FROM pg_class
   WHERE relname IN ('effective_commission_order_snapshot','effective_commission_ledger_entry') ORDER BY relname`)).rows;
  const current=await views();
  await c.query(transferDown);
  expect((await c.query("SELECT to_regclass('public.sharing_order_transfer') AS name")).rows[0].name).toBeNull();
  const original=await views();
  await c.query(transferUp);
  expect(await views()).toEqual(current);
  await c.query(transferDown);
  expect(await views()).toEqual(original);
  const [reassignUp,reassignDown]=(await readFile('db/migrations/202612260001_sharing_order_reassignment.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(reassignDown);await c.query(reassignUp);
  expect(await views()).toEqual(original);
  await c.query(reassignDown);
  const [offsetUp,offsetDown]=(await readFile('db/migrations/202612150002_sharing_offsets.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(offsetDown);await c.query(offsetUp);await c.query(offsetDown);
  const [refundUp,refundDown]=(await readFile('db/migrations/202612150001_sharing_refund_rules.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(refundDown);await c.query(refundUp);await c.query(refundDown);
  const [postUp,postDown]=(await readFile('db/migrations/202612140004_sharing_confirmed_accrual.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(postDown);await c.query(postUp);await c.query(postDown);
  const [paidUp,paidDown]=(await readFile('db/migrations/202612140003_sharing_paid_protection.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(paidDown);await c.query(paidUp);await c.query(paidDown);
  const [renewalUp,renewalDown]=(await readFile('db/migrations/202612140002_sharing_renewal.sql','utf8')).split('-- migrate:down') as [string,string];
  await c.query(renewalDown);await c.query(renewalUp);await c.query(renewalDown);
  await c.query(confirmedDown);
  await c.query(confirmedUp);
  expect((await c.query("SELECT to_regclass('public.sharing_confirmed_order') AS name")).rows[0].name).toBe('sharing_confirmed_order');
  await c.query(confirmedDown);
  await c.query(repairDown);
  await c.query(repairUp);
  expect((await c.query("SELECT to_regclass('public.sharing_order_attribution_repair') AS name")).rows[0].name).toBe('sharing_order_attribution_repair');
  await c.query(repairDown);
  await c.query(checkoutDown);await c.query(checkoutUp);await c.query(checkoutDown);await c.query(approvalDown);await c.query(v2Down);await c.query(down);
  expect((await c.query("SELECT to_regclass('public.sharing_officer') AS name")).rows[0].name).toBeNull();
  expect((await c.query("SELECT to_regclass('public.activity_reward_claim') AS name")).rows[0].name).toBe('activity_reward_claim');
  await c.query(up);expect((await c.query("SELECT count(*)::int AS n FROM sharing_policy WHERE basis_points=1000 AND attribution_days IS NULL AND priority='first' AND NOT self_purchase")).rows[0].n).toBe(1);
  await c.query(v2Up);
  await c.query(approvalUp);
  expect((await c.query("SELECT to_regclass('public.sharing_v2_agreement_document') AS name")).rows[0].name).toBe('sharing_v2_agreement_document');
 }finally{await c.query('ROLLBACK');c.release();}
});
it('rejects an unverified transfer actor before considering order data',async()=>{
 await expect(pool.query(`INSERT INTO sharing_order_transfer(order_id,relation_event_id,actor_id)
   VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`)).rejects.toThrow('SHARING_TRANSFER_ACTOR_REQUIRED');
});
it('checks the full historical attribution audit against the migrated schema without writing data',async()=>{
 const sql=(await readFile('scripts/audit-sharing-order-attribution.sql','utf8')).replace(/^\\set ON_ERROR_STOP on$/m,'');
 const results=await pool.query(sql);
 expect(Array.isArray(results)&&results.filter(r=>r.command==='SELECT').map(r=>r.rows)).toContainEqual([
   {transfers:'0',transferred_orders:'0',transfer_gaps:'0'}]);
});
it('keeps the original approval instant for historical verification and protects a recorded new agreement',async()=>{
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  const {rows:[applicant,manager]}=await c.query(`INSERT INTO member(display_name) VALUES('legacy synthetic applicant'),('synthetic manager') RETURNING id`);
  await c.query(`INSERT INTO sharing_officer(member_id,referral_code,state) SELECT $1,user_code,'active' FROM member_card_number WHERE member_id=$1`,[applicant.id]);
  const {rows:[doc]}=await c.query(`INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
   SELECT 'V2.0',encode(digest(body,'sha256'),'hex'),'2026-01-01',body::json
   FROM (SELECT '{"version":"V2.0","effectiveOn":"2026-01-01","title":"Historical synthetic agreement"}' AS body) fixture RETURNING agreement_digest`);
  await c.query(`INSERT INTO sharing_v2_application(member_id,application_version,agreement_version,agreement_digest,effective_on,accepted_at,verified_by,verified_at,verification_reference)
   VALUES($1,1,'V2.0',$2,'2026-01-01','2026-01-02',$3,'2026-01-03','HISTORICAL-FIXTURE')`,[applicant.id,doc.agreement_digest,manager.id]);
  expect((await c.query('SELECT sharing_v2_approval_at($1,1)=verified_at AS original FROM sharing_v2_application WHERE member_id=$1',[applicant.id])).rows).toEqual([{original:true}]);
  await c.query(`INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
   SELECT 'V2.0.1',encode(digest(body,'sha256'),'hex'),'2026-11-28',body::json
   FROM (SELECT '{"version":"V2.0.1","effectiveOn":"2026-11-28","title":"Revised synthetic agreement"}' AS body) fixture`);
  await expect(c.query(approvalDown)).rejects.toThrow('SHARING_APPROVAL_ROLLBACK_REQUIRES_EVIDENCE_PRESERVATION');
 }finally{await c.query('ROLLBACK');c.release();}
});
it('preserves the exact published agreement when a V2 rollback is attempted',async()=>{
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  await c.query(`INSERT INTO sharing_v2_agreement_document(agreement_version,agreement_digest,effective_on,body_snapshot)
   SELECT 'V2.0',encode(digest(body,'sha256'),'hex'),'2026-01-01',body::json
   FROM (SELECT '{"version":"V2.0","effectiveOn":"2026-01-01","title":"Synthetic agreement"}' AS body) fixture`);
  await expect(c.query(v2Down)).rejects.toThrow('SHARING_V2_ROLLBACK_REQUIRES_EVIDENCE_PRESERVATION');
 }finally{await c.query('ROLLBACK');c.release();}
});
it('refuses rollback as soon as an applicant or a company policy exists',async()=>{
 for(const mode of ['applicant','policy']){
  const c=await pool.connect();try{await c.query('BEGIN');const actor=(await c.query("INSERT INTO member(display_name) VALUES('synthetic sharing migration guard') RETURNING id")).rows[0].id;
   if(mode==='applicant')await c.query("INSERT INTO sharing_officer(member_id,referral_code,state) SELECT $1,user_code,'pending' FROM member_card_number WHERE member_id=$1",[actor]);
   else await c.query("INSERT INTO sharing_policy(enabled,attribution_days,priority,self_purchase,basis_points,release_days,reason,created_by,created_principal) VALUES(true,NULL,'first',false,1500,7,'synthetic reviewed policy',$1,'synthetic-policy-review')",[actor]);
   await expect(c.query(down)).rejects.toThrow('SHARING_ROLLBACK_REQUIRES_DATA_PRESERVATION');
  }finally{await c.query('ROLLBACK');c.release();}
 }
});
