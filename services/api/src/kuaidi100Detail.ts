import {createCipheriv,createDecipheriv,createHmac,randomBytes} from 'node:crypto';

export type KuaidiScan={time:string;context:string;status?:string;location?:string};
type Identity={shipmentId:string;parcelRevision:string};
export type KuaidiDetailCodec={
  seal(identity:Identity,rows:KuaidiScan[]):string;
  open(identity:Identity,box:unknown):KuaidiScan[];
};

function valid(row:KuaidiScan){
  return row&&typeof row.time==='string'&&Number.isFinite(Date.parse(row.time))&&
    new Date(row.time).toISOString()===row.time&&typeof row.context==='string'&&
    (row.status===undefined||typeof row.status==='string')&&
    (row.location===undefined||typeof row.location==='string')&&
    Object.keys(row).every(key=>['time','context','status','location'].includes(key));
}

// Carrier text can include personal information. Use a dedicated subkey and
// authenticate the parcel revision, so a correction cannot replay an old phone.
export function kuaidiDetailCodec(encryptionKey:string,keyVersion:string):KuaidiDetailCodec{
  if(!/^[a-f0-9]{64}$/i.test(encryptionKey)||!keyVersion)throw Error('INVALID_TRACKING_KEY');
  const key=createHmac('sha256',Buffer.from(encryptionKey,'hex')).update('cisme-kuaidi100-detail-v1').digest();
  const aad=({shipmentId,parcelRevision}:Identity)=>{
    if(!shipmentId||!parcelRevision)throw Error('INVALID_TRACKING_IDENTITY');
    return Buffer.from(JSON.stringify(['kuaidi100',1,keyVersion,shipmentId,parcelRevision]));
  };
  return {
    seal(identity,rows){
      const body=Buffer.from(JSON.stringify(rows));
      if(body.length>524288||!rows.length||rows.length>200||!rows.every(valid))throw Error('INVALID_TRACKING_SCANS');
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(aad(identity));
      const data=Buffer.concat([cipher.update(body),cipher.final()]);
      return 'v1.'+Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
    },
    open(identity,box){
      if(typeof box!=='string'||box.length>700000||!box.startsWith('v1.'))return [];
      try{
        const bytes=Buffer.from(box.slice(3),'base64url');
        if(bytes.length<=28||bytes.toString('base64url')!==box.slice(3))return [];
        const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
        decipher.setAAD(aad(identity));
        decipher.setAuthTag(bytes.subarray(12,28));
        const rows:unknown=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'));
        return Array.isArray(rows)&&rows.length<=200&&rows.every(valid)?rows:[];
      }catch{return [];}
    }
  };
}
