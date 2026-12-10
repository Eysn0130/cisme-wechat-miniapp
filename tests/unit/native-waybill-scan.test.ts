import { describe, expect, it } from 'vitest';
import { shipmentNumberFromScan } from '../../apps/miniprogram/services/orders';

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
  ])('parses %s as %s', (payload, expected) => {
    expect(shipmentNumberFromScan(payload)).toBe(expected);
  });

  it('enforces the current order type’s maximum length', () => {
    const waybill = '1'.repeat(65);
    expect(shipmentNumberFromScan(waybill)).toBe('');
    expect(shipmentNumberFromScan(waybill, 80)).toBe(waybill);
  });
});
