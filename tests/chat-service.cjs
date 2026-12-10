
const {test}=require('node:test'),assert=require('node:assert/strict');
const {processChatMessage,generateReply}=require('../services/chatService');
const env={GEMINI_API_KEY:'test-key'}, log={warn(){},info(){}};
const result=(text,finishReason='STOP')=>Response.json({candidates:[{finishReason,content:{parts:[{text:'private thought',thought:true},{text}]}}]});
test('uses stable model, sends key in header and only sends allowlisted event facts',async()=>{
 const out=await generateReply('Hola, cumpleaños en Masaya para 20 personas, soy Persona Ejemplo de Casa Secreta 7554-4500, correo demo@example.com',[],env,{log,request:async(url,opt)=>{
 assert.match(url,/gemini-3.5-flash-lite:generateContent$/);
 assert.equal(opt.headers['x-goog-api-key'],'test-key');assert.doesNotMatch(opt.body,/demo@example.com/);
 const context=JSON.stringify(JSON.parse(opt.body).contents); assert.doesNotMatch(context,/7554-4500|Persona Ejemplo|Casa Secreta/);assert.match(context,/masaya.*20/);
 return result('¡Hola! Llegamos a tu evento.');
 }});assert.equal(out.response,'¡Hola! Llegamos a tu evento.');assert.equal(out.source,'gemini');
});
test('switches models on unavailable or truncated responses and uses local backup when none return a complete reply',async()=>{
 let n=0;
 const out=await processChatMessage('Hola',[],env,{log,request:async()=>++n===1?new Response('',{status:503}):result('¡Hola!')});
 assert.equal(n,2);assert.equal(out.model,'gemini-3.6-flash');
 const fallback=await processChatMessage('Hola',[],env,{log,request:async()=>result('¡Hola','MAX_TOKENS')});
 assert.equal(fallback.source,'local');assert.match(fallback.response,/Virtual Life/);
});
test('does not publish unsupported prices or retry forbidden access',async()=>{
 const out=await generateReply('Precio',[],env,{log,request:async()=>result('Te cuesta $50.')});
 assert.equal(out,null);
 let n=0;await generateReply('Hola',[],env,{log,request:async()=>{n++;return new Response('',{status:403});}});assert.equal(n,1);
});

test('Hydrogen uses LOW and both models use only the verified free project key',async()=>{
 const calls=[];
 const out=await generateReply('cumpleaños en Masaya',[],{GEMINI_API_KEY:'do-not-use',MARIA_FREE_GEMINI_KEY:'verified-free'},{log,request:async(url,opt)=>{
  calls.push([url.split('/').at(-1),opt.headers['x-goog-api-key'],JSON.parse(opt.body).generationConfig.thinkingConfig.thinkingLevel]);
  return calls.length===1?new Response('',{status:429}):result('Te podemos orientar.');
 }});
 assert.deepEqual(calls,[['gemini-4-hydrogen:generateContent','verified-free','LOW'],['gemini-3.5-flash-lite:generateContent','verified-free','MINIMAL']]);
 assert.equal(out.model,'gemini-3.5-flash-lite');
});
test('uses Hydrogen directly when the free project responds',async()=>{
 const out=await generateReply('hola',[],{MARIA_FREE_GEMINI_KEY:'verified-free'},{log,request:async()=>result('¡Hola!')});
 assert.equal(out.model,'gemini-4-hydrogen');
});
