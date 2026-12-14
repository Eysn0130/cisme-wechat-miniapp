import {it,expect} from 'vitest';
import {testPool,resetDatabase} from '@cisme/testkit';
import {assessSharingV2Performance} from '../../services/api/src/sharingOfficerV2';
it('a legacy officer with no recommendation is assessed at the exact opening anniversary',async()=>{
 const pool=testPool();
 try{
  await resetDatabase(pool);
  const {rows:[a,b]}=await pool.query("INSERT INTO member(display_name) VALUES('legacy test'),('manager test') RETURNING id");
  await pool.query("INSERT INTO sharing_officer(member_id,referral_code,state,version) SELECT $1,user_code,'active',2 FROM member_card_number WHERE member_id=$1",[a.id]);
  await pool.query("INSERT INTO sharing_officer_event(member_id,version,from_state,to_state,actor_id,reason,occurred_at) VALUES($1,2,'pending','active',$2,'local synthetic approval','2026-11-20 10:00+08')",[a.id,b.id]);
  for(const [time,expected] of [['2027-02-20T09:59:59.999+08:00',0],['2027-02-20T10:00:00+08:00',1],['2027-02-20T10:01:00+08:00',0]] as const){
   expect(await assessSharingV2Performance(pool,25,new Date(time))).toBe(expected);
  }
  expect((await pool.query("SELECT terminated,valid_order_counts FROM sharing_legacy_assessment")).rows).toEqual([{terminated:true,valid_order_counts:[0,0,0]}]);
 }finally{await pool.end()}
});
