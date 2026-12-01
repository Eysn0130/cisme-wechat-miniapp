import {commerceUuid} from '../../services/commerce-command-store';
import {clientOperationKey} from '../../services/orders';
import {pendingReward} from '../../services/reward-command-store';

const storageKey='cisme.reward-shipment-command.v1';
const fields=['kind','ownerId','environment','objectId','key','skippedCount'];

export interface RewardShipmentPending{
 kind:'shipment_import';
 ownerId:string;
 environment:string;
 objectId:string;
 key:string;
 skippedCount:number;
}

const storageFailure=()=>({title:'上次登记需要核对，请联系客服'});
const validCount=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=500;

function environment(){
 const data=getApp<IAppOption>().globalData;
 return JSON.stringify([data.apiBaseUrl,data.cloudFunction??null]);
}

function read():RewardShipmentPending[]{
 try{
  const value=wx.getStorageSync(storageKey);
  if(value===undefined||value===null||value==='')return [];
  if(!Array.isArray(value)||value.length>16||value.some(row=>
    !row||row.kind!=='shipment_import'||!commerceUuid.test(row.ownerId)||!commerceUuid.test(row.objectId)||
    typeof row.environment!=='string'||row.environment.length>1000||!/^[A-Za-z0-9._:-]{8,200}$/.test(row.key)||
    !validCount(row.skippedCount)||Object.keys(row).some(key=>!fields.includes(key))))throw storageFailure();
  return value;
 }catch{throw storageFailure();}
}

function write(rows:RewardShipmentPending[]){
 try{
  if(rows.length>16)throw storageFailure();
  wx.setStorageSync(storageKey,rows);
  if(JSON.stringify(read())!==JSON.stringify(rows))throw storageFailure();
 }catch{throw storageFailure();}
}

export function pendingRewardShipment(ownerId:string){
 return read().find(row=>row.ownerId===ownerId&&row.environment===environment())??null;
}

export function prepareRewardShipment(ownerId:string,activityId:string,skippedCount:number){
 if(!commerceUuid.test(ownerId)||!commerceUuid.test(activityId)||!validCount(skippedCount))throw storageFailure();
 if(pendingRewardShipment(ownerId)||pendingReward(ownerId))throw {title:'请先核对上次操作'};
 const record:RewardShipmentPending={
  kind:'shipment_import',ownerId,environment:environment(),objectId:activityId,
  key:clientOperationKey('reward'),skippedCount
 };
 write([...read(),record]);
 return record;
}

export function forgetRewardShipment(record:RewardShipmentPending){
 write(read().filter(row=>row.ownerId!==record.ownerId||row.environment!==record.environment||row.key!==record.key));
}
