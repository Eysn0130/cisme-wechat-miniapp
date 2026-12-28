// Run inside the approved operator environment only. The worker independently
// revalidates the same merchant grant before claiming and before dispatch.
import {loadConfig} from '@cisme/config';
import {formalPaymentProtocol} from '../services/api/src/formalPaymentProtocol.js';
import {requestProfitBillRecheck} from '../services/api/src/sharingProfitBill.js';
import {createPool} from '../services/api/src/db.js';

const [mode,day,count,...rest]=process.argv.slice(2);
if(mode!=='--request'||!day||!count||!/^\d{1,9}$/.test(count)||rest.length)
 throw new Error('Usage: recheck-sharing-profit-bill.ts --request YYYY-MM-DD expected-attempts');
const config=loadConfig(),profile=config.commerce.formalProtocol;
if(!profile||!config.wechatProfitSharing)throw new Error('FORMAL_BILL_REQUIRED');
const pool=createPool(config.databaseUrl,config.database);
try{
 const authorize=formalPaymentProtocol(config,pool)?.authorizeCommerce;
 if(!authorize)throw new Error('BILL_QUERY_GRANT_REQUIRED');
 const queued=await requestProfitBillRecheck(pool,profile.merchantId,day,Number(count),()=>authorize('profitsharing.query'));
 console.log(JSON.stringify({day,queued}));
}finally{await pool.end();}
