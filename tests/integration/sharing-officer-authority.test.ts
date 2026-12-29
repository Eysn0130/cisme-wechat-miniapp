import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {loadConfig} from '@cisme/config';
import {resetDatabase,TEST_DATABASE_URL,testPool} from '@cisme/testkit';
import {createApp} from '../../services/api/src/server';
import {createApiGatewayStorage} from '../../services/api/src/storage';
import {AuthorityService} from '../../services/api/src/authority';
import {SharingOfficerService} from '../../services/api/src/sharingOfficer';
import {SharingOfficerFinance} from '../../services/api/src/sharingOfficerFinance';

const pool=testPool();
const config=loadConfig({APP_ENV:'test',DATABASE_URL:TEST_DATABASE_URL,APP_SESSION_SECRET:'sharing-authority-test',
 ADMIN_API_TOKEN:'sharing-test-admin',UPLOAD_TOKEN_SECRET:'sharing-test-upload',OBJECT_STORAGE_DRIVER:'api_gateway',
 CONTACT_ENCRYPTION_KEY:randomBytes(32).toString('hex')});
let app:Awaited<ReturnType<typeof createApp>>;
type Actor={memberId:string;sessionToken:string};
const auth=(a:Actor)=>({authorization:'Bearer '+a.sessionToken});
async function member():Promise<Actor>{
 const res=await app.inject({method:'POST',url:'/v1/identity/dev',payload:{externalUserId:'officer-'+randomUUID(),
  displayName:'合成权限核验',consents:['privacy','terms'].map(documentType=>({documentType,version:'test'}))}});
 expect(res.statusCode).toBe(200);
 return res.json();
}
async function grant(a:Actor,capability:string,expiring=false){
 await pool.query(`INSERT INTO authority_grant(member_id,capability,granted_by,grant_reason,environment,grant_source,expires_at)
  VALUES($1,$2,'fixture','synthetic permission lifetime','test','integration_fixture',
    CASE WHEN $3 THEN clock_timestamp()+interval '350 milliseconds' END)`,[a.memberId,capability,expiring]);
}
async function revoke(a:Actor){
 await pool.query(`UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',revoke_reason='synthetic withdrawal'
  WHERE member_id=$1 AND revoked_at IS NULL`,[a.memberId]);
}
async function rules(){
 const version=(await pool.query('SELECT version FROM sharing_policy ORDER BY version DESC LIMIT 1')).rows[0].version;
 return {enabled:true,attributionDays:null,priority:'first',selfPurchase:false,basisPoints:1000,releaseDays:7,
  expectedVersion:version,reason:'合成审批权限隔离'};
}
const save=async(a:Actor,key:string,input:Awaited<ReturnType<typeof rules>>)=>app.inject({method:'POST',
 url:'/v1/management/sharing-officer/commands',headers:{...auth(a),'idempotency-key':key},payload:{action:'policy',input}});
const status=async(a:Actor,key:string,abandon=false)=>app.inject({method:abandon?'POST':'GET',headers:auth(a),
 url:'/v1/me/sharing-officer/commands/'+key+(abandon?'/abandon':'')});
beforeAll(async()=>{
 await resetDatabase(pool);
 app=await createApp({config,pool,storage:createApiGatewayStorage(config)});
});
afterAll(async()=>{await app?.close();await pool.end();});

it('uses only the current actor and role for duplicate admin operations, status checks and late abandonment',async()=>{
 const [owner,other]=await Promise.all([member(),member()]);
 const input=await rules(),key=randomUUID();
 await grant(owner,'commission.rate.manage');
 await grant(other,'commission.read');
 expect((await save(other,key,input)).statusCode).toBe(403);
 const [first,parallel]=await Promise.all([save(owner,key,input),save(owner,key,input)]);
 expect([first.statusCode,parallel.statusCode]).toEqual([200,200]);
 expect(parallel.json()).toEqual(first.json());
 expect((await save(owner,key,input)).json()).toEqual(first.json());
 expect((await save(owner,key,{...input,reason:'另一申请'})).statusCode).toBe(409);
 expect((await status(other,key)).json()).toEqual({state:'not_found'});
 expect((await status(other,key,true)).json()).toEqual({state:'abandoned'});
 expect((await status(owner,key,true)).json()).toEqual({state:'completed',result:first.json()});
 await revoke(owner);
 expect((await status(owner,key)).json()).toEqual({state:'completed',redacted:true});
 expect((await save(owner,key,input)).statusCode).toBe(403);
 expect((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='sharing.policy' AND trace_id=$1",[key])).rows[0].n).toBe(1);
});

it('keeps queue access separate from reading profiles, reading points and issuing financial commands',async()=>{
 const actor=await member();
 const queue=async()=>{
  const r=await app.inject({method:'GET',url:'/v1/management/sharing-officer?section=officers',headers:auth(actor)});
  expect(r.statusCode).toBe(200);
  return r.json().scope;
 };
 await grant(actor,'member.manage');
 await grant(actor,'member.profile.read');
 await grant(actor,'commerce.money.reconcile');
 expect(await queue()).toMatchObject({manage:true,profile:true,points:true,finance:false});
 await pool.query(`UPDATE authority_grant SET revoked_at=clock_timestamp(),revoked_by='fixture',revoke_reason='withdraw points'
  WHERE member_id=$1 AND capability='commerce.money.reconcile'`,[actor.memberId]);
 expect(await queue()).toMatchObject({manage:true,profile:true,points:false,finance:false});
 const key=randomUUID();
 const denied=await app.inject({method:'POST',url:'/v1/management/sharing-officer/commands',
  headers:{...auth(actor),'idempotency-key':key},payload:{action:'retry_profit',input:{orderId:randomUUID(),confirmed:true}}});
 expect(denied.statusCode).toBe(403);
 expect(denied.json().code).toBe('CAPABILITY_REQUIRED');
 expect((await status(actor,key)).json()).toEqual({state:'not_found'});
});

it('reads management privileges and order details using the same database connection as the protected read',async()=>{
 const actor=await member();
 await grant(actor,'commission.read');
 const isolated=new pg.Pool({connectionString:TEST_DATABASE_URL,max:1,connectionTimeoutMillis:500});
 try{
  const finance=new SharingOfficerFinance(new SharingOfficerService(isolated,new AuthorityService(isolated,'test'),config));
  await expect(finance.management(actor.memberId,{section:'orders'})).resolves.toMatchObject({scope:{read:true,finance:false},items:[]});
  await expect(finance.orderDetail(actor.memberId,randomUUID(),true)).rejects.toMatchObject({code:'SHARING_ORDER_NOT_FOUND'});
  await revoke(actor);
  await expect(finance.orderDetail(actor.memberId,randomUUID(),true)).rejects.toMatchObject({code:'CAPABILITY_REQUIRED'});
 }finally{await isolated.end();}
});

// Wait for the actual database lock, then for the grant's database-clock expiration.
// This exercises expiry during a write or a replay, not just a pre-expired grant.
async function expireWhileWaiting<T>(actor:Actor,lock:(c:pg.PoolClient)=>Promise<unknown>,start:()=>Promise<T>,waiters=1){
 const holder=await pool.connect();
 let request:Promise<T>|undefined;
 try{
  await holder.query('BEGIN');
  await lock(holder);
  const {pid}=(await holder.query('SELECT pg_backend_pid() pid')).rows[0];
  await grant(actor,'commission.rate.manage',true);
  request=start();
  let waiting=false;
  for(let n=0;n<60;n++){
   waiting=(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount===waiters;
   if(waiting)break;
   await new Promise(resolve=>setTimeout(resolve,5));
  }
  expect(waiting).toBe(true);
  await pool.query(`SELECT pg_sleep(GREATEST(0,EXTRACT(epoch FROM expires_at-clock_timestamp()))::float8+0.01)
    FROM authority_grant WHERE member_id=$1 AND revoked_at IS NULL`,[actor.memberId]);
 }finally{await holder.query('ROLLBACK');holder.release();await request;}
 return request!;
}

it('redacts a completed receipt and rejects its replay if the grant expires behind the same command lock',async()=>{
 const actor=await member(),input=await rules(),key=randomUUID();
 await grant(actor,'commission.rate.manage');
 expect((await save(actor,key,input)).statusCode).toBe(200);
 await revoke(actor);
 const [receipt,replay]=await expireWhileWaiting(actor,
  c=>c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['sharing-command:'+actor.memberId+':'+key]),
  ()=>Promise.all([status(actor,key),save(actor,key,input)]),2);
 expect(receipt.json()).toEqual({state:'completed',redacted:true});
 expect(replay.statusCode).toBe(403);
});

it('rolls back a write when a grant expires waiting on its business row, including audit and receipt',async()=>{
 const actor=await member(),input=await rules(),key=randomUUID();
 const result=await expireWhileWaiting(actor,c=>c.query('LOCK TABLE sharing_policy IN SHARE MODE'),()=>save(actor,key,input));
 expect(result.statusCode).toBe(403);
 expect(result.json().code).toBe('CAPABILITY_REQUIRED');
 expect((await rules()).expectedVersion).toBe(input.expectedVersion);
 expect((await status(actor,key)).json()).toEqual({state:'not_found'});
 expect((await pool.query("SELECT 1 FROM audit_log WHERE action='sharing.policy' AND trace_id=$1",[key])).rowCount).toBe(0);
});
