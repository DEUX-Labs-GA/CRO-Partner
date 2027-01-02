// CRO Partner Phase C: proposed regression contract, NOT release acceptance.
// Run against an isolated checkout: CRO_PHASE_C_ROOT=/path/to/checkout node --test CRO_Partner_Phase_C_regression_contract.mjs
// Node 24 recommended. No dependencies, production credentials, DB, network, or repo writes.
// This deliberately loads only the named helper files, strips TypeScript, substitutes
// a throwing DB proxy and inlines the existing window constant. If imports change,
// port these fixtures to native Vitest rather than weakening the isolation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
const root = resolve(process.env.CRO_PHASE_C_ROOT || process.cwd());
const read = p => readFileSync(resolve(root, p), 'utf8');
const loadHelper = async (path, funnel = false) => {
  const original = read(path);
  const dbImport = 'import prisma from "../db.server";';
  assert.ok(original.includes(dbImport), 'DB import changed; review isolation');
  let source = original.replace(dbImport, 'const prisma = new Proxy({}, { get() { throw new Error("DB disabled in synthetic test"); } });');
  if (funnel) {
    const pattern = /import\s*\{\s*PRODUCT_FUNNEL_WINDOW_DAYS,\s*type ProductFunnelWindowDays,\s*\}\s*from "\.\/product-funnel";/;
    assert.match(source, pattern, 'funnel import changed; review isolation');
    const constants = read('app/services/product-funnel.ts');
    const match = constants.match(/export const PRODUCT_FUNNEL_WINDOW_DAYS = (\d+);/);
    assert.ok(match);
    source = source.replace(pattern, 'const PRODUCT_FUNNEL_WINDOW_DAYS = '+match[1]+'; type ProductFunnelWindowDays = number;');
  }
  const orderImport = 'import { inspectOrders, sumMoney, type OrderEvidence } from "./order-integrity";';
  if (source.includes(orderImport)) {
    const orderCode = read('app/services/order-integrity.ts').replace(/^export /gm, '');
    source = source.replace(orderImport, orderCode);
  }
  const js = stripTypeScriptTypes(source);
  assert.doesNotMatch(js, /^\s*import\s/m, 'unexpected import; review isolation');
  assert.doesNotMatch(js, /\bimport\s*\(/, 'dynamic import not allowed');
  return import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
};
const { summarizeProductFunnel: funnel } = await loadHelper('app/services/product-funnel.server.ts', true);
const { summarizeExperimentResults: results } = await loadHelper('app/services/experiment-results.server.ts');
const { validateBehaviorEvent } = await loadHelper('app/services/behavior-event.server.ts');
const start = new Date('2027-01-01T00:00:00Z');
const e = (name, minute, options = {}) => ({ eventId: 'e-'+minute, eventName: name, clientId: 'c1', productId: 'gid://shopify/Product/123', orderId: null, checkoutToken: null, experimentId: null, experimentVariantId: null, value: null, currency: null, occurredAt: new Date(start.getTime()+minute*60000), ...options });
const journey = (clientId='c1', offset=0) => ['product_viewed','product_added_to_cart','checkout_started'].map((name,i)=>e(name,offset+i,{clientId}));
const purchase = (minute, orderId='order-1', clientId='c1', value=100, currency='USD') => e('checkout_completed',minute,{orderId,clientId,value,currency});
const exposure = (minute, clientId='c1', variant='control', experimentId='experiment-1') => e('cro_partner:experiment_exposure',minute,{clientId,experimentId,experimentVariantId:variant});
const result = events => results(events,'experiment-1');
const totals = r => r.variants.reduce((a,v)=>({purchases:a.purchases+v.purchases,revenue:a.revenue+v.revenue,visitors:a.visitors+v.visitors}),{purchases:0,revenue:0,visitors:0});

test('M01 funnel: two events for one order count once', () => {
  const r=funnel([...journey(),purchase(3),purchase(4)],start);
  assert.deepEqual([r.purchases,r.totalRevenue],[1,100]);
});
test('M02 funnel: two distinct orders, one purchasing visitor', () => {
  const r=funnel([...journey(),purchase(3),purchase(4,'order-2','c1',35)],start);
  assert.deepEqual([r.purchases,r.totalRevenue],[1,135]);
});
test('M03 result: same visitor/order retry deduplicated',()=>{
  assert.deepEqual(totals(result([exposure(0),purchase(1),purchase(2)])),{purchases:1,revenue:100,visitors:1});
});
test('M04 result: cross-client same order quarantined, keep exposure denominator',()=>{
  assert.deepEqual(totals(result([exposure(0),exposure(1,'c2'),purchase(2),purchase(3,'order-1','c2')])),{purchases:0,revenue:0,visitors:2});
});
test('M05 result: cross-variant order is never credited to either variant',()=>{
  const r=result([exposure(0),exposure(1,'c2','variant-a'),purchase(2),purchase(3,'order-1','c2')]);
  assert.deepEqual(totals(r),{purchases:0,revenue:0,visitors:2});
});
test('M06 result: two orders, one visitor conversion, summed revenue',()=>{
  assert.deepEqual(totals(result([exposure(0),purchase(1),purchase(2,'order-2','c1',35)])),{purchases:1,revenue:135,visitors:1});
});
test('M07 result: pre-exposure purchase excluded',()=>{
  assert.deepEqual(totals(result([purchase(0),exposure(1)])),{purchases:0,revenue:0,visitors:1});
});
test('M08 result: a later experiment closes the original attribution',()=>{
  assert.deepEqual(totals(result([exposure(0),exposure(1,'c1','control','experiment-2'),purchase(2)])),{purchases:0,revenue:0,visitors:1});
});
test('I01 ingestion: opaque large typed GID preserved exactly',()=>{
  const id='gid://shopify/Product/9007199254740993999';
  const event=validateBehaviorEvent({shop:'synthetic.myshopify.com',eventId:'synthetic-1',eventName:'product_viewed',schemaVersion:'1.0',source:'shopify_web_pixel',occurredAt:start.toISOString(),commerce:{productId:id}});
  assert.equal(event.productId,id);
});
const paths=['cro-partner-runtime.js','cro-partner-runtime.min.js'];
async function simulate(name, {consent, pathname='/products/synthetic', productId='gid://shopify/Product/123', blockedStorage=false, withdrawDuringFetch=false}={}) {
  const writes=[], published=[], requests=[], stores=[];
  let cookie='';
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem(k,v){if(blockedStorage)throw Error('blocked');stores.push(k);data.set(k,v);},removeItem:k=>data.delete(k)};
  const listeners = new Map();
  const document={querySelector:()=>null,addEventListener:(name,cb)=>listeners.set(name,cb),removeEventListener:()=>{},get cookie(){return cookie},set cookie(value){writes.push(value.split('=')[0]);cookie=value.split(';')[0]}};
  const window={location:{pathname,href:'https://example.invalid'+pathname},Shopify:{...(consent===undefined?{}:{customerPrivacy:{analyticsProcessingAllowed:()=>consent}}),analytics:{publish:(...args)=>{published.push(args);return Promise.resolve(true)}}},ShopifyAnalytics:{meta:{product:{id:productId}}},crypto:{randomUUID:()=> 'synthetic-id',getRandomValues:a=>{a[0]=0;return a}},localStorage:storage,sessionStorage:storage,setTimeout:()=>0,clearTimeout:()=>{}};
  const cfg={status:'RUNNING',trackingKey:'synthetic',experimentId:'experiment-1',productId:'gid://shopify/Product/123',variants:[{id:'control',databaseId:'control-db',isControl:true},{id:'variant-a',databaseId:'variant-db',isControl:false}]};
  const fetch=async (...args)=>{requests.push(args[0]);if(withdrawDuringFetch){consent=false;listeners.get('visitorConsentCollected')?.();}return {ok:true,json:async()=>({activeExperiment:cfg})}};
  const code=read('extensions/cro-partner-pdp-experiments/assets/'+name);
  vm.runInNewContext(code,{window,document,fetch,Date,Math,Uint32Array,encodeURIComponent,decodeURIComponent,console},{timeout:1000});
  await new Promise(resolve=>setImmediate(resolve));
  return {writes,stores,published,requests};
}
for (const path of paths) {
  test('C01 '+path+': denied analytics => no CRO storage or exposure',async()=>{
    const r=await simulate(path,{consent:false});assert.deepEqual([r.writes.length,r.stores.length,r.published.length],[0,0,0]);
  });
  test('C02 '+path+': unknown permission => no CRO storage or exposure',async()=>{
    const r=await simulate(path,{});assert.deepEqual([r.writes.length,r.stores.length,r.published.length],[0,0,0]);
  });
  test('C03 '+path+': granted, non-product page => no CRO storage or exposure',async()=>{
    const r=await simulate(path,{consent:true,pathname:'/'});assert.deepEqual([r.writes.length,r.stores.length,r.published.length],[0,0,0]);
  });
  test('C04 '+path+': granted, eligible exact ID => publish once',async()=>{
    const r=await simulate(path,{consent:true});assert.equal(r.published.length,1);
  });
  test('I02 '+path+': safe legacy decimal string maps to typed product GID',async()=>{
    const r=await simulate(path,{consent:true,productId:'123'});assert.equal(r.published.length,1);
  });
}

test('M09 result: collision with client outside exposure query is held',()=>{
  const r=results([exposure(0),purchase(1)],'experiment-1',[purchase(2,'order-1','outside')]);
  assert.equal(r.measurementHold,true);
  assert.equal(r.unresolvedOrders,1);
  assert.deepEqual(totals(r),{purchases:0,revenue:0,visitors:1});
});
test('M10 funnel: missing order identity is not an observed zero conversion',()=>{
  const r=funnel([...journey(),purchase(3,null)],start);
  assert.equal(r.measurementHold,true);
  assert.equal(r.missingOrderEvents,1);
});
test('M11 result: conflicting amount quarantine',()=>{
  const r=result([exposure(0),purchase(1),purchase(2,'order-1','c1',101)]);
  assert.equal(r.measurementHold,true);
  assert.equal(r.unresolvedOrders,1);
});
test('M12 result: mixed currencies suppress aggregate revenue',()=>{
  const r=result([exposure(0),purchase(1),purchase(2,'order-2','c1',35,'EUR')]);
  assert.equal(r.measurementHold,true);
  assert.equal(r.currency,null);
  assert.equal(r.uniqueOrders,2);
  assert.equal(totals(r).revenue,0);
});
test('M13 funnel: earlier order evidence prevents double count across windows',()=>{
  const r=funnel([...journey(),purchase(3)],start,{orderEvidence:[purchase(-1)]});
  assert.equal(r.uniqueOrders,0);
  assert.equal(r.totalRevenue,0);
});
test('M14 result: decimal totals do not accumulate float rounding',()=>{
  const r=result([exposure(0),purchase(1,'order-1','c1',0.1),purchase(2,'order-2','c1',0.2)]);
  assert.equal(totals(r).revenue,0.3);
});
test('I03 source runtime rejects variant GID and unsafe numeric product ID',async()=>{
  for(const productId of ['gid://shopify/ProductVariant/123',9007199254740992,'SKU123']){
    const r=await simulate(paths[0],{consent:true,productId});
    assert.equal(r.published.length,0);
    assert.equal(r.writes.length,0);
  }
});

test('C05 source runtime consent withdrawn during proxy fetch prevents exposure',async()=>{
  const r=await simulate(paths[0],{consent:true,withdrawDuringFetch:true});
  assert.equal(r.published.length,0);
});
test('C06 source runtime blocked storage fails closed',async()=>{
  const r=await simulate(paths[0],{consent:true,blockedStorage:true});
  assert.equal(r.published.length,0);
});
async function pixelHarness({initial=true,statuses=[201]}={}) {
  const handlers=new Map(), requests=[], timers=new Map(), logs=[];
  let privacyHandler, timerId=0, registered;
  const source=read('extensions/cro-partner-web-pixel/src/index.js')
    .replace(/^import \{ register \} from "@shopify\/web-pixels-extension";\n/m,'')
    .replace(/import \{[\s\S]*?\} from "\.\/event-schema";/,'');
  const context={
    register:cb=>{registered=cb;},
    CRO_PARTNER_EVENT_NAMES:['product_viewed'], CRO_PARTNER_EXPOSURE_EVENT:'cro_partner:experiment_exposure',
    normalizeShopifyEvent:event=>({eventId:event.id,eventName:event.name}),
    AbortController, Promise, JSON,
    fetch:async(url,opts)=>{requests.push({url,body:opts.body,signal:opts.signal});const status=statuses.shift()??201;return{ok:status>=200&&status<300,status};},
    setTimeout:(cb,ms)=>{const id=++timerId;timers.set(id,{cb,ms});return id;},
    clearTimeout:id=>timers.delete(id),
    console:{warn:(...args)=>logs.push(args)}
  };
  vm.runInNewContext(source,context);
  registered({settings:{endpointURL:'https://example.invalid/events',shopDomain:'synthetic.myshopify.com'},
    init:{customerPrivacy:{analyticsProcessingAllowed:initial}},
    customerPrivacy:{subscribe:(name,cb)=>{privacyHandler=cb;return Promise.resolve();}},
    analytics:{subscribe:(name,cb)=>handlers.set(name,cb)}});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  return {requests,timers,logs,flush,emit:()=>handlers.get('product_viewed')({id:'stable-event',name:'product_viewed'}),
    consent:allowed=>privacyHandler({customerPrivacy:{analyticsProcessingAllowed:allowed}}),
    retry:async()=>{const pending=[...timers.entries()].filter(([,t])=>t.ms<5000);for(const [id,t] of pending){timers.delete(id);t.cb();}await flush();}};
}
test('P01 pixel denied initially sends no fetch',async()=>{
  const p=await pixelHarness({initial:false});p.emit();await p.flush();assert.equal(p.requests.length,0);
});
test('P02 retryable status uses same event ID, bounded retries',async()=>{
  const p=await pixelHarness({statuses:[500,429,500,201]});p.emit();await p.flush();await p.retry();await p.retry();await p.retry();
  assert.equal(p.requests.length,3);
  assert.equal(new Set(p.requests.map(r=>r.body)).size,1);
  assert.equal(p.logs.length,1);
});
test('P03 withdrawal cancels pending retry even if consent granted again',async()=>{
  const p=await pixelHarness({statuses:[500,201]});p.emit();await p.flush();p.consent(false);p.consent(true);await p.retry();assert.equal(p.requests.length,1);
});
test('P04 nonretryable 400 does not retry',async()=>{
  const p=await pixelHarness({statuses:[400,201]});p.emit();await p.flush();await p.retry();assert.equal(p.requests.length,1);
});
