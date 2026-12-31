import {afterAll,beforeEach,it} from 'vitest';
import {resetDatabase,testPool} from '@cisme/testkit';
import {kdScenario} from './kuaidi100SyncFixture.js';

const pool=testPool();
beforeEach(async()=>{await resetDatabase(pool);},30_000);
afterAll(()=>pool.end());
it.each(['details','worker','conflicts','prior','denied','quota','revoked','age','historical','historyHold','parcels',
  'invalid','interrupted','merge','config','limited'] as const)(
  'isolates Kuaidi100 warehouse observations and billing guard (%s)',async scenario=>kdScenario(pool,scenario),20_000);
