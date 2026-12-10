import pg from 'pg';
import {reconcileMissingShoppingPoints,shoppingPointsAuditSql} from '../services/api/src/orderShoppingPointsReconciliation.js';

const reportSql=`WITH checks AS (${shoppingPointsAuditSql})
SELECT CASE WHEN COALESCE(task_version,'1')='2' THEN 'payment' ELSE 'receipt' END AS reward_trigger,
 shopping_points_multiplier AS multiplier,state,count(*)::int AS orders,
 sum(expected_points) AS points_at_net_cash,sum(granted_points) AS granted_points,
 array_agg(right(order_number,5) ORDER BY paid_at,id) FILTER(WHERE state NOT IN ('matched','no_points_due')) AS order_suffixes
FROM checks GROUP BY 1,2,3 ORDER BY 1,2,3`;

async function main(){
 const [mode='--report',orderId,...extra]=process.argv.slice(2);
 const validOrderId=typeof orderId==='string'&&/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(orderId);
 if(extra.length||!(mode==='--apply'?validOrderId:['--report','--sql'].includes(mode)&&!orderId)){
  throw new Error('Usage: tsx scripts/reconcile-order-shopping-points.ts [--report | --sql | --apply <order-uuid>]');
 }
 if(mode==='--sql'){
  console.log(`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='10s';
${reportSql.replaceAll('$1','NULL')};
ROLLBACK;`);
  return;
 }
 if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required');
 const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,statement_timeout:10_000});
 try{
  if(mode==='--apply'){
   console.log(JSON.stringify(await reconcileMissingShoppingPoints(pool,orderId!)));
  }else{
   const c=await pool.connect();
   try{
    await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    console.log(JSON.stringify((await c.query(reportSql,[null])).rows,null,2));
   }finally{
    await c.query('ROLLBACK').finally(()=>c.release());
   }
  }
 }finally{await pool.end();}
}

main().catch((error:unknown)=>{
 console.error(error instanceof Error?error.message:'Order shopping points reconciliation failed');
 process.exitCode=1;
});
