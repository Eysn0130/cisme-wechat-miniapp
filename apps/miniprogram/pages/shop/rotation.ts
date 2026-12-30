import {CampaignRotation} from '../../services/campaign-rotation';
export const shopTransitionMs=350;
export class ShopRotation extends CampaignRotation{
  constructor(count:number,publish:(index:number)=>void,initialIndex=0){
    super(count,publish,2500,shopTransitionMs,2500,true);
    if(this.valid(initialIndex))this.index=initialIndex;
  }
}
