import {createHash} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {kuaidiDetailCodec} from '../../services/api/src/kuaidi100Detail.js';
import {kuaidi100Scans,Kuaidi100Error,queryKuaidi100,type Kuaidi100Parcel} from '../../services/api/src/kuaidi100Tracking.js';
import {OperationBudget,runWithOperationBudget} from '../../services/api/src/operationBudget.js';

const grant={customer:'TEST_customer-001',key:'TEST_key-001'};
const parcel={carrierCode:'YTO',trackingNumber:'YT-SYNTHETIC-001'};
const newest='2025-01-01 08:15:33',oldest='2024-12-31 23:59:59';
const node=(time:string,extra:Record<string,unknown>={})=>({time,ftime:time,
  context:'PRIVATE-FIXTURE 快件已签收 00000000000',location:'PRIVATE-ADDRESS',...extra});
function tracked(extra:Record<string,unknown>={}){
  return {nu:parcel.trackingNumber,com:'yuantong',status:'200',state:'0',ischeck:'0',
    message:'PRIVATE-FIXTURE',courierInfo:{pickupManName:'PRIVATE-COURIER'},data:[node(newest)],...extra};
}
const provider=(body:unknown)=>vi.fn<typeof fetch>(async()=>Response.json(body));
const send=(data:unknown,p:Kuaidi100Parcel=parcel)=>queryKuaidi100(grant,p,provider(data));

describe('Kuaidi100 ordinary tracking',()=>{
  it('keeps each verified YTO scan intact without using its text as proof of delivery',async()=>{
    const data=[node(newest,{context:'快件到达【示例网点】 电话 0000-00000000',status:'在途'}),
      node(newest,{context:'第二条同秒记录'}),node(oldest,{context:'取件信息：\n'+ '示例'.repeat(500)}),node(oldest)];
    const result=await send(tracked({data}));
    const rows=kuaidi100Scans(result);
    expect(rows.map(e=>e.context)).toEqual(data.map(e=>e.context));
    expect(rows[0]).toMatchObject({status:'在途',location:'PRIVATE-ADDRESS'});
    expect(result.events).toEqual([{time:'2025-01-01T00:15:33.000Z',state:'in_transit',message:''}]);
    expect(JSON.stringify(result)).not.toMatch(/电话|取件|PRIVATE/);
    expect(kuaidi100Scans({...result})).toEqual([]);
    expect(kuaidi100Scans(await send(tracked({com:'zhongtong'}),{...parcel,carrierCode:'ZTO',phoneSuffix:'1234'}))).toEqual([]);
  });

  it('retains an unfamiliar historic carrier label without interpreting it or its remark',async()=>{
    const result=await send(tracked({data:[node(newest),
      node(oldest,{status:'新区服务',statusCode:'999',context:'快件已揽收'})]}));
    expect(result.events.map(e=>e.state)).toEqual(['in_transit']);
    expect(kuaidi100Scans(result)[1]).toMatchObject({status:'新区服务',context:'快件已揽收'});
    await expect(send(tracked({data:[node(newest),node(oldest,{status:'在途',statusCode:'3'})]}))).rejects.toMatchObject({kind:'invalid'});
  });

  it('binds encrypted text to one shipment, revision and key version, with no plaintext fallback',async()=>{
    const codec=kuaidiDetailCodec('b'.repeat(64),'v1');
    const id={shipmentId:'first',parcelRevision:'revision'};
    const rows=kuaidi100Scans(await send(tracked()));
    const box=codec.seal(id,rows);
    expect(box).not.toMatch(/PRIVATE|00000000000/);
    expect(codec.seal(id,rows)).not.toEqual(box);
    expect(codec.open(id,box)).toEqual(rows);
    for(const changed of [{shipmentId:'second'},{parcelRevision:'corrected'}])
      expect(codec.open({...id,...changed},box)).toEqual([]);
    for(const changed of [null,'',rows,JSON.stringify(rows),box.slice(0,-5),box+'$',box.slice(0,20)+'x'+box.slice(20)])
      expect(codec.open(id,changed)).toEqual([]);
    expect(kuaidiDetailCodec('b'.repeat(64),'v2').open(id,box)).toEqual([]);
    expect(kuaidiDetailCodec('a'.repeat(64),'v1').open(id,box)).toEqual([]);
    expect(()=>codec.seal(id,[{...rows[0]!,customer:'PRIVATE'} as typeof rows[number]])).toThrow('INVALID_TRACKING_SCANS');
  });

  it('uses a single signed form, omitting the YTO phone and every optional paid or personal field',async()=>{
    const fetcher=provider(tracked());
    const result=await queryKuaidi100(grant,{...parcel,phoneSuffix:'9876'},fetcher);
    expect(result.events).toEqual([{time:'2025-01-01T00:15:33.000Z',state:'in_transit',message:''}]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url,options]=fetcher.mock.calls[0]!;
    expect(url).toBe('https://poll.kuaidi100.com/poll/query.do');
    expect(options).toMatchObject({method:'POST',redirect:'error',headers:{'Content-Type':'application/x-www-form-urlencoded'}});
    expect(options!.signal).toBeInstanceOf(AbortSignal);
    const fields=new URLSearchParams(String(options!.body));
    expect([...fields.keys()].sort()).toEqual(['customer','param','sign']);
    expect(fields.get('customer')).toBe(grant.customer);
    expect(fields.get('sign')).toBe('6A3339BE301CD627325D95664A8382B2');
    expect(JSON.parse(fields.get('param')!)).toEqual({com:'yuantong',num:parcel.trackingNumber,show:'0',order:'desc',lang:'zh'});
    expect(String(options!.body)).not.toContain(grant.key);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|签收|00000000000|trackingNumber|phone|courierInfo/);
  });

  it.each([['ZTO','zhongtong'],['SF','shunfeng']])('requires precisely the last four digits on %s before I/O',async(carrierCode,com)=>{
    const fetcher=provider(tracked({com}));
    for(const phoneSuffix of ['', '12345','432','00000000000','末四位',' 0123'])
      await expect(queryKuaidi100(grant,{...parcel,carrierCode,phoneSuffix},fetcher)).rejects.toMatchObject({kind:'phone'});
    await expect(queryKuaidi100(grant,{...parcel,carrierCode},fetcher)).rejects.toMatchObject({kind:'phone'});
    expect(fetcher).not.toHaveBeenCalled();
    await queryKuaidi100(grant,{...parcel,carrierCode,phoneSuffix:'0123'},fetcher);
    const form=new URLSearchParams(String(fetcher.mock.calls[0]![1]!.body));
    expect(JSON.parse(form.get('param')!)).toEqual({com,num:parcel.trackingNumber,phone:'0123',show:'0',order:'desc',lang:'zh'});
    expect(form.get('sign')).toBe(createHash('md5').update(form.get('param')!+grant.key+grant.customer).digest('hex').toUpperCase());
  });

  it('never sends JD, unapproved carriers, malformed identifiers or invalid configuration',async()=>{
    const fetcher=provider(tracked());
    for(const carrierCode of ['JD','OTHER','yto','YTO ','constructor','__proto__'])
      await expect(queryKuaidi100(grant,{...parcel,carrierCode},fetcher)).rejects.toMatchObject({kind:'parcel'});
    for(const trackingNumber of ['short','a'.repeat(41),'A000000\n','000 111','ABC&123456'])
      await expect(queryKuaidi100(grant,{...parcel,trackingNumber},fetcher)).rejects.toMatchObject({kind:'parcel'});
    for(const patch of [{customer:''},{key:'x'.repeat(129)},{customer:'INVALID?'},{key:' '}])
      await expect(queryKuaidi100({...grant,...patch},parcel,fetcher)).rejects.toMatchObject({kind:'config'});
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sorts and deduplicates observed nodes, converting UTC+08:00 even across midnight and year end',async()=>{
    const result=await send(tracked({state:'5',data:[node(oldest,{status:'揽收'}),node(newest,{status:'派件'}),
      node('2025-01-01 03:00:00',{statusCode:'0'}),node(oldest,{statusCode:1})]}));
    expect(result.events).toEqual([
      {time:'2025-01-01T00:15:33.000Z',state:'out_for_delivery',message:''},
      {time:'2024-12-31T19:00:00.000Z',state:'in_transit',message:''},
      {time:'2024-12-31T15:59:59.000Z',state:'collected',message:''}
    ]);
    expect(new Date(result.observedAt).toISOString()).toBe(result.observedAt);
  });

  it('uses header state only for the most recent plain node, never inferring signatures or buyer confirmation',async()=>{
    const result=await send(tracked({state:'3',ischeck:1,data:[node(oldest),node(newest),node(newest)]}));
    expect(result.events).toEqual([{time:'2025-01-01T00:15:33.000Z',state:'delivered',message:''}]);
    expect(Object.keys(result).sort()).toEqual(['events','observedAt']);
    const noSignature=await send(tracked({state:'2',data:[node(newest,{context:'已签收'})]}));
    expect(noSignature.events[0]?.state).toBe('held');
  });

  it('projects only explicit earlier YTO operations with real times, keeping the header authoritative',async()=>{
    const result=await send(tracked({state:'3',ischeck:'1',data:[
      node(oldest,{context:'【模拟站点】合成快递员（00000000000）已揽收'}),
      node('2025-01-01 04:00:00',{context:'您的快件已到达【模拟分拨中心】'}),
      node('2025-01-01 02:00:00',{context:'快件离开【模拟站点】，已发往【测试转运中心】'}),
      node('2025-01-01 02:00:00',{context:'您的快件已从【模拟站点】发出'}),
      node('2025-01-01 08:10:00',{context:'正在为您派送'}),
      node(newest,{context:'您的快件已发出'})
    ]}));
    expect(result.events).toEqual([
      {time:'2025-01-01T00:15:33.000Z',state:'delivered',message:''},
      {time:'2025-01-01T00:10:00.000Z',state:'out_for_delivery',message:''},
      {time:'2024-12-31T20:00:00.000Z',state:'in_transit',message:''},
      {time:'2024-12-31T18:00:00.000Z',state:'in_transit',message:''},
      {time:'2024-12-31T15:59:59.000Z',state:'collected',message:''}
    ]);
    expect(JSON.stringify(result)).not.toMatch(/模拟|测试|合成|快递员|00000000000|PRIVATE/);
  });

  it('drops ambiguous YTO remarks, non-YTO text, and contradictions without guessing receipt',async()=>{
    const onlyLatest=[{time:'2025-01-01T00:15:33.000Z',state:'in_transit',message:''}];
    for(const context of ['尚未揽收','并非已揽收','已发出申请','投诉，快件已发出','预计快件已发往分拨中心','快件已揽收，疑难件',
      '已签收，快件已发出','已收货，派送中','声明：已揽收','已发出通知','已揽收，关注优惠','已发往某地，联系快递员',
      '快件已发出，派送中','快件已到达','签收成功','【已揽收】','其他信息',null]){
      expect((await send(tracked({data:[node(newest),node(oldest,{context})]}))).events).toEqual(onlyLatest);
    }
    const text=node(oldest,{context:'已揽收'});
    expect((await send(tracked({data:[node(newest),text,node(oldest,{context:'已发出'})]}))).events).toEqual(onlyLatest);
    expect((await send(tracked({com:'zhongtong',data:[node(newest),text]}),
      {...parcel,carrierCode:'ZTO',phoneSuffix:'1234'})).events).toEqual(onlyLatest);
    const typed=await send(tracked({data:[node(newest),text,node(oldest,{status:'在途',context:'已揽收'})]}));
    expect(typed.events.map(e=>e.state)).toEqual(['in_transit','in_transit']);
  });

  it('distinguishes no result from a charge, limit, provider failure or bad phone',async()=>{
    for(const body of [tracked({data:[]}),{result:false,returnCode:'500',message:'PRIVATE'}])
      expect((await send(body)).events).toEqual([]);
    for(const [code,kind] of Object.entries({'400':'config','401':'parcel','408':'phone','501':'config',
      '502':'unavailable','503':'config','504':'limited','601':'quota','999':'invalid'})){
      const failure=await send({result:false,returnCode:code,message:grant.key+parcel.trackingNumber}).catch(x=>x);
      expect(failure).toBeInstanceOf(Kuaidi100Error);expect(failure.kind).toBe(kind);
      expect(String(failure)+JSON.stringify(failure)).not.toMatch(/TEST_key|SYNTHETIC|PRIVATE/);
    }
  });

  it('rejects another parcel, unsupported or contradictory states, malformed payloads and invalid or future times',async()=>{
    for(const patch of [
      {nu:'CHANGED'},{com:'shunfeng'},{com:null},{nu:123},{result:false},{status:400},
      {state:'999'},{state:undefined},{state:'3',ischeck:'0'},{ischeck:1},{data:[node(newest,{status:'签收'})]},
      {data:[node(newest,{statusCode:'999'})]},{data:[node(newest,{status:'PRIVATE'})]},{data:[null]},
      {data:[node(newest,{nu:'ANOTHER-PARCEL'})]},{data:[node(newest,{com:'zhongtong'})]},
      {data:[node(newest,{time:oldest})]},{data:{time:newest}},{data:Array(201).fill(node(newest))},
      {result:false,returnCode:'500',nu:'WRONG',data:[]},{result:false,returnCode:'500'},
      ...['2025-02-29 19:33:01','2024-06-31 19:33:01','2025-01-01 24:00:00','2025-01-02T07:13:56Z',
        '2099-01-01 00:00:00','2025-01-01 00:00:00.300','yesterday'].map(time=>({data:[node(time)]}))
    ])await expect(send(tracked(patch))).rejects.toMatchObject({kind:'invalid'});
  });

  it('bounds response size and rejects redirects, HTTP-level errors, malformed JSON and thrown transport details',async()=>{
    for(const [response,kind] of [
      [new Response('PRIVATE',{status:500}),'unavailable'],[new Response('PRIVATE',{status:403}),'config'],
      [new Response('PRIVATE',{status:429}),'limited'],[Response.redirect('https://example.invalid/'),'invalid'],
      [new Response('{PRIVATE'),'invalid'],[Response.json('PRIVATE'),'invalid'],
      [Response.json(tracked({message:'x'.repeat(262144)})),'invalid'],
      [Object.defineProperty(Response.json(tracked()),'redirected',{value:true}),'invalid']
    ] as const)await expect(queryKuaidi100(grant,parcel,async()=>response)).rejects.toMatchObject({kind});
    const fetcher=vi.fn<typeof fetch>(async()=>{throw Error(grant.key+grant.customer+parcel.trackingNumber)});
    const error=await queryKuaidi100(grant,parcel,fetcher).catch(x=>x);
    expect(error).toMatchObject({kind:'unavailable'});expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(error)+JSON.stringify(error)).not.toMatch(/TEST_key|TEST_customer|SYNTHETIC/);
  });

  it('honors the parent operation budget during transport with no retries',async()=>{
    const budget=new OperationBudget(1000);
    try{
      const fetcher=vi.fn<typeof fetch>(async(_url,init)=>{
        expect(init?.signal).toBe(budget.signal);
        budget.abort();
        return Response.json(tracked());
      });
      await expect(runWithOperationBudget(budget,()=>queryKuaidi100(grant,parcel,fetcher))).rejects.toMatchObject({kind:'unavailable'});
      expect(fetcher).toHaveBeenCalledTimes(1);
      await expect(runWithOperationBudget(budget,()=>queryKuaidi100(grant,parcel,fetcher))).rejects.toMatchObject({kind:'unavailable'});
      expect(fetcher).toHaveBeenCalledTimes(1);
    }finally{budget.dispose();}
  });

  it('terminates a stalled injected reader when the operation is cancelled',async()=>{
    const budget=new OperationBudget(1000);
    try{
      const blocked=new ReadableStream<Uint8Array>({pull(){budget.abort();}});
      await expect(runWithOperationBudget(budget,()=>queryKuaidi100(grant,parcel,async()=>new Response(blocked))))
        .rejects.toMatchObject({kind:'unavailable'});
    }finally{budget.dispose();}
  });
});
