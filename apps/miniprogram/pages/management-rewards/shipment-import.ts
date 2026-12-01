import {request} from '../../services/api';

export interface RewardShipmentEntry{row:number;id:string|null;claimNumber:string;expectedVersion:number;name:string;item:string;carrierName:string;trackingNumber:string;state:'ready'|'registered'|'invalid';problem:string|null}
export interface RewardShipmentMissing{row:number;cell:string;missing:'carrier'|'tracking';problem:string|null}
export interface RewardShipmentPreview{entries:RewardShipmentEntry[];readyCount:number;registeredCount:number;errorCount:number;skippedRows:number;incompleteRows:RewardShipmentMissing[]}
export const previewRewardShipments=(activity:string,filename:string,contentBase64:string)=>request<RewardShipmentPreview>({path:`/v1/management/rewards/activities/${encodeURIComponent(activity)}/shipments/preview`,method:'POST',data:{filename,contentBase64,skipIncomplete:true}});
