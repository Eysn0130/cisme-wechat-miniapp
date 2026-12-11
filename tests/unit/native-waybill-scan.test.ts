import { describe, expect, it, vi } from 'vitest';
import { scanShipmentNumber, shipmentNumberFromScan } from '../../apps/miniprogram/services/orders';

describe('scanned waybills', () => {
  it.each([
    [' SF0000012345678 ', 'SF0000012345678'],
    ['https://parcel.example.invalid/label?carrier=SF&trackingNo=%53F0000012345678', 'SF0000012345678'],
    ['https://parcel.example.invalid/#/label?运单号=SF0000012345678', 'SF0000012345678'],
    ['{"type":"label","data":{"waybillNo":"SF0000012345678"}}', 'SF0000012345678'],
    ['姓名：示例\n运单号：ＳＦ０００００１２３４５６７８', 'SF0000012345678'],
    ['https://parcel.example.invalid/label?orderId=1234567890', ''],
    ['https://parcel.example.invalid/label?trackingNo=SF0000012345678=extra', ''],
    ['https://parcel.example.invalid/label?trackingNo=SF0000012345678&waybillNo=JD0000027182809', ''],
    ['{"trackingNo":"1234567890123","waybillNo":"invalid"}', ''],
    ['短信验证码：123456', ''],
    ['FOLLOWUS', ''],
    [`MMM={'k1':'000','k2':'001','k3':'000','k4':'T1','k5':'SF0000012345678','k6':'A','k7':'X'}`, 'SF0000012345678'],
    ['https://parcel.example.invalid/label?trackingId=analytics123456', ''],
    ['https://parcel.example.invalid/label?waybill_id=JDX000000123456', 'JDX000000123456'],
  ])('parses %s as %s', (payload, expected) => {
    expect(shipmentNumberFromScan(payload)).toBe(expected);
  });

  it('enforces the current order type’s maximum length', () => {
    const waybill = '1'.repeat(65);
    expect(shipmentNumberFromScan(waybill)).toBe('');
    expect(shipmentNumberFromScan(waybill, 80)).toBe(waybill);
  });
});

it('accepts one-dimensional parcel codes and explicit logistics QR payloads, while rejecting retail and mini-program codes',async()=>{
 try{
  for(const [response,expected] of [
   [{scanType:'CODE_128',result:'SF0000012345678'},'SF0000012345678'],
   [{scanType:'QR_CODE',result:'{"waybillCode":"JDX000000123456"}'},'JDX000000123456'],
   [{scanType:'EAN_13',result:'6901234567892'},null],
   [{scanType:'WX_CODE',path:'pages/home/index',result:'JDX000000123456'},null]
  ] as const){
   const trigger=vi.fn((params:WechatMiniprogram.ScanCodeOption)=>params.success?.(response as WechatMiniprogram.ScanCodeSuccessCallbackResult));
   vi.stubGlobal('wx',{scanCode:trigger});
   if(expected)await expect(scanShipmentNumber()).resolves.toBe(expected);
   else await expect(scanShipmentNumber()).rejects.toMatchObject({title:'请扫描快递面单上的运单号'});
   expect(trigger).toHaveBeenCalledWith(expect.objectContaining({onlyFromCamera:true,scanType:['barCode','qrCode']}));
  }
 }finally{vi.unstubAllGlobals();}
});
