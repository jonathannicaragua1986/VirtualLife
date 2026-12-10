const { test }=require('node:test'), assert=require('node:assert/strict');
const { createHmac }=require('node:crypto');
const { createHandler }=require('../api/webhook/whatsapp');
const env={WHATSAPP_APP_SECRET:'fake-key',WHATSAPP_VERIFY_TOKEN:'fake-verify',WHATSAPP_TOKEN:'fake-token',WHATSAPP_PHONE_ID:'123456'};
const now=Date.now();const lg={info(){},warn(){},error(){}};
const m=(id='m1',body='Hola María')=>({type:'text',text:{body},id,timestamp:String(Math.floor(now/1000)),from:'15551230111'});
const event=(messages,phone='123456')=>({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:phone},messages}}]}]});
function req(body,raw=true){const bytes=Buffer.from(JSON.stringify(body));return {method:'POST',headers:{'x-hub-signature-256':'sha256='+createHmac('sha256','fake-key').update(bytes).digest('hex')},...(raw?{rawBody:bytes}:{async *[Symbol.asyncIterator](){yield bytes.subarray(0,12);yield bytes.subarray(12);}})}}
function res(){return {code:null,text:null,status(n){this.code=n;return this;},send(t){this.text=t;return this;}}}
const ok=()=>new Response(JSON.stringify({messages:[{id:'ack'}]}),{status:200});
function handler(options={}){return createHandler({env,now:()=>now,log:lg,request:async()=>ok(),...options});}
test('validates subscription and rejects incorrect token',async()=>{
 const h=handler(), r=res(), w=res();
 await h({method:'GET',query:{'hub.mode':'subscribe','hub.verify_token':'fake-verify','hub.challenge':'abc'}},r);assert.equal(r.text,'abc');
 await h({method:'GET',query:{'hub.mode':'subscribe','hub.verify_token':'wrong','hub.challenge':'abc'}},w);assert.equal(w.code,403);
});
test('checks exact signed bytes for buffered and streaming requests',async()=>{
 const input=req(event([m()]));input.rawBody=Buffer.from(JSON.stringify(event([m('altered')])));const r=res();
 await handler()(input,r);assert.equal(r.code,401);
 const s=res();await handler()(req(event([m()]),false),s);assert.equal(s.code,200);
});
test('does not acknowledge until Graph returns, with CRM unavailable',async()=>{
 let release, signal;const started=new Promise(resolve=>{signal=resolve;});
 const h=handler({request:(_url,op)=>{assert.match(JSON.parse(op.body).text.body,/Soy María/);signal();return new Promise(r=>release=r);},save:async()=>{throw Error('db');}});
 const r=res(), task=h(req(event([m()])),r); await started;assert.equal(r.code,null);release(ok());await task;assert.equal(r.code,200);
});
test('ignores other phone IDs and duplicate messages',async()=>{
 let calls=0;const h=handler({request:async()=>{calls++;return ok();}});
 await h(req(event([m()],'123459')),res());await h(req(event([m(),m()])),res());await h(req(event([m()])),res());assert.equal(calls,1);
});
test('config missing fails closed; no request goes to Graph',async()=>{
 const r=res();await handler({env:{...env,WHATSAPP_APP_SECRET:undefined},request:async()=>assert.fail()})(req(event([m()])),r);assert.equal(r.code,503);
});
test('retryable Graph error requests replay; permanent OAuth failure logs only codes',async()=>{
 const notes=[];const log={...lg,error:(...a)=>notes.push(a)};
 let status=429;const h=handler({log,request:async()=>new Response(JSON.stringify({error:{code:190,message:'private response'}}),{status})});const r=res(),s=res();
 await h(req(event([m()])),r);assert.equal(r.code,503);
 status=401;await h(req(event([m()])),s);assert.equal(s.code,200);assert.match(JSON.stringify(notes),/190/);assert.doesNotMatch(JSON.stringify(notes),/private response/);
});

test('generated WhatsApp text is delivered and CRM knows its origin',async()=>{
 let answer,crm;
 const h=handler({generate:async(msg,history,_env,options)=>{
  assert.equal(msg,'¿Tiene que ser en su local?');assert.deepEqual(history,[]);assert.equal(options.channel,'whatsapp');
  return {response:'No, llegamos al lugar de tu evento.',source:'gemini'};
 },request:async(_url,op)=>{answer=JSON.parse(op.body).text.body;return ok();},save:async(_m,_r,source)=>{crm=source;}});
 const r=res();await h(req(event([m('m2','¿Tiene que ser en su local?')])),r);
 assert.equal(r.code,200);assert.equal(answer,'No, llegamos al lugar de tu evento.');assert.equal(crm,'whatsapp-gemini');
});
test('provider failure still delivers the guided response',async()=>{
 const h=handler({generate:async()=>{throw Error('offline');},request:async(_url,op)=>{assert.match(JSON.parse(op.body).text.body,/Soy María/);return ok();}});
 const r=res();await h(req(event([m()])),r);assert.equal(r.code,200);
});
