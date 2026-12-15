const crypto=require('node:crypto');
const {initializeApp,cert,getApps}=require('firebase-admin/app');
const {getFirestore,FieldValue}=require('firebase-admin/firestore');
const chapters=require('../../chapters.json');
const reply=(statusCode,data)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)});
const norm=s=>s.toLowerCase().normalize('NFKC').replace(/\d+(?:\.\d+)?/g,'#').replace(/[^\p{L}#]+/gu,' ').trim();
const tokens=s=>new Set(norm(s).split(' ').filter(x=>x.length>2));
function similar(a,b){if(norm(a)===norm(b))return true;const x=tokens(a),y=tokens(b);let n=0;for(const t of x)if(y.has(t))n++;return n/Math.max(1,x.size+y.size-n)>=.72;}
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
function schema(allowed){
 const str={type:'STRING'}, arr=(items,minItems,maxItems)=>({type:'ARRAY',items,minItems,maxItems});
 return {type:'OBJECT',required:['questions'],properties:{questions:arr({type:'OBJECT',required:['q','c','type','pattern','opts','correct','steps'],properties:{q:str,c:{type:'STRING',enum:allowed},type:{type:'STRING',enum:['Theory','Numerical','Mixed']},pattern:str,opts:arr(str,4,4),correct:{type:'STRING',enum:['A','B','C','D']},steps:arr(str,5,7),graph:{type:'OBJECT',required:['title','xLabel','yLabel','points'],properties:{title:str,xLabel:str,yLabel:str,points:arr(arr({type:'NUMBER'},2,2),2,30)}}}},20,20)}};
}
function validate(result,allowed,history=[]){
 const qs=result?.questions;
 if(!Array.isArray(qs))throw Error('Generated response has no questions array');
 if(qs.length!==20)throw Error('Generated question count '+qs.length+' instead of 20');
 const seen=[...history];
 for(let i=0;i<qs.length;i++){
  const q=qs[i]; const fail=reason=>{throw Error('Generated question '+(i+1)+': '+reason)};
  if(!q||typeof q!=='object')fail('not an object');
  for(const k of ['q','c','type','pattern','correct'])if(typeof q[k]!=='string')fail('missing or invalid '+k);else q[k]=q[k].trim();
  q.q=q.q.replace(/;/g,'.');
  q.type=({theory:'Theory',numerical:'Numerical',mixed:'Mixed'})[q.type.toLowerCase()]||q.type;
  q.c=allowed.find(c=>c.toLowerCase()===q.c.toLowerCase())||q.c;
  if(!allowed.includes(q.c))fail('invalid chapter');
  if(!['Theory','Numerical','Mixed'].includes(q.type))fail('invalid question type');
  if(!Array.isArray(q.opts)||q.opts.length!==4||q.opts.some(o=>typeof o!=='string'||!o.trim()))fail('four nonempty options required');
  q.opts=q.opts.map(o=>o.trim());
  if(new Set(q.opts.map(o=>o.toLowerCase())).size!==4)fail('duplicate options');
  if(/^[A-D]$/.test(q.correct))q.correct=q.opts[q.correct.charCodeAt(0)-65];
  else if(!q.opts.includes(q.correct))fail('answer does not match any option');
  if(!Array.isArray(q.steps)||q.steps.length<5)fail('at least five solution steps required');
  if(q.graph===null)delete q.graph;
  if(!valid(q,allowed))fail('stem, pattern, solution step length or graph invalid');
  if(seen.some(o=>similar(o.q,q.q)||similar(o.pattern,q.pattern)))fail('repeated question or solution pattern');
  seen.push(q);
 }
 const counts=['Theory','Numerical','Mixed'].map(t=>qs.filter(q=>q.type===t).length);
 if(counts.join(',')!=='7,10,3')throw Error('Generated type counts '+counts.join('/')+' instead of 7/10/3');
 return qs;
}
async function ai(prompt,allowed,history){
 const key=process.env.GEMINI_API_KEY.trim();
 const base='https://generativelanguage.googleapis.com/v1beta/';
 const deadline=Date.now()+44000;
 const headers={'Content-Type':'application/json','x-goog-api-key':key};
 const clean=v=>String(v||'').split(key).join('[redacted]').replace(/(?:AIza|AQ\.)[A-Za-z0-9_.-]{15,}/g,'[redacted]').slice(0,500);
 const configured=(process.env.GEMINI_MODEL||'gemini-flash-latest').trim().replace(/^models\//,'');
 let models=[...new Set(['gemini-3.1-flash-lite',configured,'gemini-3.5-flash-lite'])], last='No usable model response';
 async function discover(){
   try{const r=await fetch(base+'models?pageSize=100',{headers,signal:AbortSignal.timeout(4000)});if(!r.ok){console.warn('Model discovery HTTP',r.status);return [];}const d=await r.json();return (d.models||[]).filter(m=>m.supportedGenerationMethods?.includes('generateContent')).map(m=>m.name.replace(/^models\//,'')).filter(n=>/^gemini-.*(?:flash|hydrogen)/i.test(n)&&!/(image|audio|tts|live|robot|embedding|computer|preview|experimental|exp-)/i.test(n)).sort((a,b)=>Number(!/lite/i.test(a))-Number(!/lite/i.test(b)));}catch(e){console.warn('Model discovery:',clean(e.message));return [];}
 }
 for(let i=0;i<4;i++){
   if(deadline-Date.now()<3000)break;
   if(i===1){const available=await discover();models=[...new Set([...models,...available.filter(n=>!n.startsWith('gemini-2.5')),models[0]])];if(models.length===1)models.push(configured);}
   const model=models[i%models.length];
   if(i)await new Promise(r=>setTimeout(r,Math.min(2000,500*2**(i-1))+Math.random()*250));
   const remaining=deadline-Date.now();if(remaining<2000)break;
   try{
     const r=await fetch(base+'models/'+encodeURIComponent(model)+':generateContent',{method:'POST',headers,body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json',responseSchema:schema(allowed),temperature:.6,maxOutputTokens:24000}}),signal:AbortSignal.timeout(Math.min(remaining,i===0?27000:20000))});
     const raw=await r.text();let d;try{d=JSON.parse(raw);}catch{d={};}
     if(!r.ok){last='HTTP '+r.status+' '+clean(d.error?.status)+' '+clean(d.error?.message||'No JSON error details');console.warn('Gemini model',model,last);if(![404,408,429,500,502,503,504].includes(r.status))break;continue;}
     const candidate=d.candidates?.[0];const output=candidate?.content?.parts?.filter(p=>!p.thought).map(p=>p.text||'').join('');
     if(!output)throw Error('Empty response, finish reason: '+(candidate?.finishReason||d.promptFeedback?.blockReason||'unknown'));
     const parsed=JSON.parse(output);const checked=validate(parsed,allowed,history);console.log('Gemini validated 20 questions with',model);return checked;
   }catch(e){last=clean(e.message);console.warn('Gemini model',model,last);}
 }
 throw Error('AI provider: '+last);
}
function valid(q,allowed){return q&&allowed.includes(q.c)&&['Theory','Numerical','Mixed'].includes(q.type)&&typeof q.q==='string'&&q.q.length>25&&!q.q.includes(';')&&typeof q.pattern==='string'&&q.pattern.length>12&&Array.isArray(q.opts)&&q.opts.length===4&&q.opts.every(o=>typeof o==='string'&&o.trim())&&new Set(q.opts.map(o=>o.trim())).size===4&&q.opts.includes(q.correct)&&Array.isArray(q.steps)&&q.steps.length>=5&&q.steps.every(s=>typeof s==='string'&&s.length>=15)&&(!q.graph||(typeof q.graph.title==='string'&&typeof q.graph.xLabel==='string'&&typeof q.graph.yLabel==='string'&&Array.isArray(q.graph.points)&&q.graph.points.length>=2&&q.graph.points.length<=30&&q.graph.points.every(p=>Array.isArray(p)&&p.length===2&&p.every(n=>typeof n==='number'&&n>=0&&n<=1))));}
exports.handler=async e=>{if(e.httpMethod!=='POST')return reply(405,{error:'POST required'});let lock,owner=crypto.randomUUID(),db;try{const {subject,chapter,level}=JSON.parse(e.body||'{}');if(!Object.hasOwn(chapters,subject)||!['Easy','Medium','Difficult'].includes(level)||!(chapter==='Full subject'||chapters[subject].includes(chapter)))return reply(400,{error:'Invalid test selection.'});for(const key of ['FIREBASE_SERVICE_ACCOUNT','FIREBASE_PROJECT_ID','GEMINI_API_KEY']){if(!process.env[key]?.trim()||process.env[key].trim()==='undefined')throw Error('Configuration: missing '+key+' in function runtime');}let account;try{account=JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);}catch{throw Error('Configuration: FIREBASE_SERVICE_ACCOUNT must contain valid JSON');}if(!account?.private_key||!account?.client_email||!account?.project_id)throw Error('Configuration: service account JSON is incomplete');if(account.project_id!==process.env.FIREBASE_PROJECT_ID.trim())throw Error('Configuration: Firebase project IDs do not match');if(!getApps().length)initializeApp({credential:cert(account),projectId:process.env.FIREBASE_PROJECT_ID.trim()});db=getFirestore();lock=db.doc('forgeControl/generation');await db.runTransaction(async t=>{const d=(await t.get(lock)).data()||{};if(d.until>Date.now())throw Error('Another test is being prepared. Try again shortly.');if(d.last>Date.now()-15000)throw Error('Please wait 15 seconds before generating another test.');t.set(lock,{owner,until:Date.now()+120000,last:Date.now()});});const allowed=chapter==='Full subject'?chapters[subject]:[chapter];const snap=await db.collection('forgeQuestions').where('subject','==',subject).get();const old=snap.docs.map(d=>d.data()).filter(q=>allowed.includes(q.c));if(old.length>600)throw Error('History limit reached for this selection. Expand the backend history strategy before generating more tests.');const history=old.map(q=>({q:q.q,pattern:q.pattern}));const prompt=`Write a CUET UG ${subject} practice exam, ${level} difficulty, chapters ${JSON.stringify(allowed)}. Exactly 20 original four-option single-answer MCQs: 7 Theory, 10 Numerical, 3 Mixed. Easy is foundational CUET, Medium standard CUET, Difficult above standard but within syllabus. Natural English exam prose, no semicolons in stems, units after numbers, no formula hints or formula headings. Distinct conceptual approaches, not just different numbers or paraphrases. Include assertion-reason, statement, case or graph questions where suitable. For graphs optionally supply graph object with title,xLabel,yLabel,points as normalized [x,y] pairs in [0,1], schematic only; no graph questions requiring unreadable numerical scales. All questions self-contained. Solve independently and check every option, rounding and units. Provide at least five substantive steps including concept, formula if relevant, substitution, calculation, final answer and why distractors fail. Return JSON object {questions:[{q,c,type,pattern,opts,correct,steps,graph?}]}. pattern must describe the underlying solution method and conceptual task, without numbers, not merely the chapter. Avoid all these prior stems AND patterns: ${JSON.stringify(history)}. No duplicate patterns within the test. Order questions 1–7 Theory, 8–17 Numerical, 18–20 Mixed. Use correct as the uppercase letter A, B, C or D corresponding to the option position, not answer text. Each step must be a meaningful complete sentence of at least 15 characters. Omit graph entirely unless required. Return only JSON.`;const qs=await ai(prompt,allowed,history);if(!Array.isArray(qs)||qs.length!==20||!qs.every(q=>valid(q,allowed))||['Theory','Numerical','Mixed'].some((t,i)=>qs.filter(q=>q.type===t).length!==[7,10,3][i]))throw Error('Generated test did not pass structure checks. Please retry.');const seen=[...history];for(const q of qs){if(seen.some(o=>similar(o.q,q.q)||similar(o.pattern,q.pattern)))throw Error('A repeated question or pattern was detected. No test was saved. Please retry.');seen.push(q);}const batch=db.batch();for(const q of qs)batch.create(db.collection('forgeQuestions').doc(hash(norm(q.q))),{subject,c:q.c,q:q.q,pattern:q.pattern,created:FieldValue.serverTimestamp()});await batch.commit();return reply(200,{questions:qs});}catch(err){console.error('Generation failure:',err.message);return reply(422,{error:err.message?.startsWith('AI provider')||/^(Configuration:|Another|Please|History|Generated|A repeated)/.test(err.message)?err.message:'Generation failed. Check Netlify function logs and configuration.'});}finally{if(lock&&db)try{await db.runTransaction(async t=>{const d=(await t.get(lock)).data();if(d?.owner===owner)t.update(lock,{until:0});});}catch{}}};
