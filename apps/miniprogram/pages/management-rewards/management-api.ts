import {request} from '../../services/api';
import {pageRead} from '../../services/page-requests';
import type {RewardBundle,RewardClaim,RewardShare,RewardTerms} from '../../services/rewards';

interface RewardInventory{code:string;stock_on_hand:number;reserved_quantity:number;confirmed:boolean;version:number}
interface RewardBundleInventory extends RewardBundle{reservedQuantity:number;expectedVersions:Record<string,number>}
export interface RewardActivity{id:string;code:string;title:string;state:'draft'|'published'|'paused';version:number;terms:RewardTerms|null}
export interface RewardManagement{
 memberId:string;
 selectedActivityId?:string|null;
 activities:RewardActivity[];
 inventory:RewardInventory[];
 bundles:RewardBundleInventory[];
 vouchers:Array<{id:string;member_id:string;display_name:string;state:string;version:number;expires_at:string;claim_id:string|null;batch_id:string;source_record_id:string}>;
 claims:RewardClaim[];
 voucherNext:string|null;
 claimNext:string|null;
 permissions:{configure:boolean;stock:boolean;issue:boolean;fulfill:boolean};
}

export interface RewardShipmentEntry{row:number;id:string|null;claimNumber:string;expectedVersion:number;name:string;item:string;carrierName:string;trackingNumber:string;state:'ready'|'registered'|'invalid';problem:string|null}
export interface RewardShipmentMissing{row:number;cell:string;missing:'carrier'|'tracking';problem:string|null}
export interface RewardShipmentPreview{entries:RewardShipmentEntry[];readyCount:number;registeredCount:number;errorCount:number;skippedRows:number;incompleteRows:RewardShipmentMissing[]}

export const rewardManagement=(page:object,query='')=>pageRead<RewardManagement>(page,{path:`/v1/management/rewards${query}`,cacheTags:['rewards']});
export const prepareRewardShare=(activityId:string,key:string)=>request<RewardShare>({
 path:`/v1/management/rewards/activities/${encodeURIComponent(activityId)}/share`,method:'POST',data:{},idempotencyKey:key,cacheTags:['rewards']
});
export function rewardManagementCommand(path:string,data:WechatMiniprogram.IAnyObject,key:string){
 return request<{id:string;version?:number;issued?:number;existing?:number;count?:number}>({
  path:`/v1/management/rewards/${path}`,method:'POST',data,idempotencyKey:key,cacheTags:['rewards','authority']
 });
}
export function exportRewards(activity:string,kind:string,after?:string,filters:{from?:string;through?:string;state?:string}={}){
 const query=[after?'after='+encodeURIComponent(after):'',
  ...Object.entries(filters).flatMap(([key,value])=>value?[key+'='+encodeURIComponent(value)]:[])].filter(Boolean).join('&');
 return request<{fileBase64:string;fileName:string;count:number;nextCursor:string|null}>({
  path:`/v1/management/rewards/activities/${encodeURIComponent(activity)}/export/${encodeURIComponent(kind)}?${query}`
 });
}
export const previewRewardShipments=(activity:string,filename:string,contentBase64:string)=>request<RewardShipmentPreview>({path:`/v1/management/rewards/activities/${encodeURIComponent(activity)}/shipments/preview`,method:'POST',data:{filename,contentBase64,skipIncomplete:true}});
