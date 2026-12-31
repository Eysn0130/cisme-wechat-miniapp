import {DatabaseSync} from 'node:sqlite';
import {expect,it} from 'vitest';
import {kuaidi100FulfillmentHold} from '../../services/worker/src/kuaidi100Sync.js';

// Execute the actual correlated predicate with isolated, synthetic facts.
it('resumes tracking after a declined request or closed refund but never past another active or settled hold',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`
      CREATE TABLE commerce_order(id INTEGER);
      CREATE TABLE commerce_aftersale_case(order_id INTEGER,state TEXT);
      CREATE TABLE commerce_refund_request(id INTEGER,order_id INTEGER,state TEXT);
      CREATE TABLE commission_refund_intent(id INTEGER,order_id INTEGER,request_id INTEGER,state TEXT);
      INSERT INTO commerce_order VALUES(1),(2);
      INSERT INTO commission_refund_intent VALUES(20,2,NULL,'succeeded');
    `);
    const eligible=db.prepare(`SELECT o.id FROM commerce_order o WHERE NOT ${kuaidi100FulfillmentHold}`);
    const ids=()=>eligible.all().map(row=>row.id);
    expect(ids()).toEqual([1]);
    db.exec("INSERT INTO commerce_aftersale_case VALUES(1,'requested')");
    expect(ids()).toEqual([]);
    for(const state of ['cancelled','rejected']){
      db.prepare('UPDATE commerce_aftersale_case SET state=?').run(state);
      expect(ids()).toEqual([1]);
    }
    db.exec("INSERT INTO commerce_refund_request VALUES(10,1,'requested')");
    expect(ids()).toEqual([]);
    db.exec("UPDATE commerce_refund_request SET state='rejected'");
    expect(ids()).toEqual([1]);
    db.exec("INSERT INTO commerce_refund_request VALUES(11,1,'approved')");
    expect(ids()).toEqual([]);
    db.exec("INSERT INTO commission_refund_intent VALUES(12,1,11,'closed')");
    expect(ids()).toEqual([1]);
    for(const state of ['prepared','abnormal','succeeded']){
      db.prepare('UPDATE commission_refund_intent SET state=? WHERE id=12').run(state);
      expect(ids()).toEqual([]);
    }
    db.exec("UPDATE commission_refund_intent SET state='closed' WHERE id=12");
    db.exec("INSERT INTO commission_refund_intent VALUES(13,1,NULL,'succeeded')");
    expect(ids()).toEqual([]);
  }finally{db.close();}
});
