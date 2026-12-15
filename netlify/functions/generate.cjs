
const crypto=require('node:crypto');
const {initializeApp,cert,getApps}=require('firebase-admin/app');
const {getFirestore,FieldValue}=require('firebase-admin/firestore');
const chapters=require('../../chapters.json');

const reply=(statusCode,data)=>({
 statusCode,
 headers:{
  'Content-Type':'application/json',
  'Cache-Control':'no-store'
 },
 body:JSON.stringify(data)
});

const norm=s=>s.toLowerCase()
 .normalize('NFKC')
 .replace(/\d+(?:\.\d+)?/g,'#')
 .replace(/[^\p{L}#]+/gu,' ')
 .trim();

const tokens=s=>new Set(
 norm(s).split(' ').filter(x=>x.length>2)
);

function similar(a,b){
 if(typeof a!=='string'||typeof b!=='string'||!a.trim()||!b.trim())return false;
 if(norm(a)===norm(b))return true;
 const x=tokens(a),y=tokens(b);
 let n=0;
 for(const t of x)if(y.has(t))n++;
 return n/Math.max(1,x.size+y.size-n)>=.72;
}

const hash=s=>crypto.createHash('sha256')
 .update(s).digest('hex');

// JSON mode only: no constrained schema.
const types=['Theory','Numerical','Mixed'];
const targets={
 Theory:7,
 Numerical:10,
 Mixed:3
};

function parseOutput(text){
 const s=text.trim()
  .replace(/^```(?:json)?\s*/i,'')
  .replace(/\s*```$/,'');

 const parsed=JSON.parse(s);
 const qs=Array.isArray(parsed)?parsed:parsed?.questions;

 if(!Array.isArray(qs))
  throw Error('Response has no questions array');

 return qs;
}

function normalize(q,allowed){
 if(!q||typeof q!=='object')
  throw Error('not an object');

 const str=v=>typeof v==='string'?v.trim():'';

 const stem=str(q.q);
 const pattern=str(q.pattern);
 const chapter=str(q.c);

 const c=allowed.find(
  v=>v.toLowerCase()===chapter.toLowerCase()
 )||(allowed.length===1&&!chapter?allowed[0]:null);

 const type=types.find(
  v=>v.toLowerCase()===str(q.type).toLowerCase()
 );

 const opts=Array.isArray(q.opts)?q.opts.map(str):[];

 if(!c||!type)
  throw Error('invalid chapter or type');

 if(stem.length<20||pattern.length<10)
  throw Error('missing stem or pattern');

 if(
  opts.length!==4||
  opts.some(v=>!v)||
  new Set(opts.map(v=>v.toLowerCase())).size!==4
 )
  throw Error('invalid options');

 let correct=str(q.correct);

 if(!opts.includes(correct)){
  const m=correct.match(/^(?:option\s*)?([A-D])\.?$/i);
  if(m)
   correct=opts[m[1].toUpperCase().charCodeAt(0)-65];
 }

 if(!opts.includes(correct))
  throw Error('invalid answer');

 const steps=Array.isArray(q.steps)
  ?q.steps.map(str).filter(Boolean)
  :[];

 if(steps.length<5||steps.some(s=>s.length<8))
  throw Error('missing solution steps');

 const out={
  q:stem.replace(/;/g,'.'),
  c,
  type,
  pattern,
  opts,
  correct,
  steps
 };

 if(q.graph!=null){
  const g=q.graph;

  if(
   !str(g.title)||
   !str(g.xLabel)||
   !str(g.yLabel)||
   !Array.isArray(g.points)||
   g.points.length<2||
   g.points.length>30||
   !g.points.every(p=>
    Array.isArray(p)&&
    p.length===2&&
    p.every(n=>
     typeof n==='number'&&
     Number.isFinite(n)&&
     n>=0&&n<=1
    )
   )
  )
   throw Error('invalid graph');

  out.graph={
   title:g.title,
   xLabel:g.xLabel,
   yLabel:g.yLabel,
   points:g.points
  };
 }

 return out;
}

function valid(q,allowed){
 try{
  normalize(q,allowed);
  return true;
 }catch{
  return false;
 }
}

function collect(raw,allowed,history,accepted,limits){
 const counts=Object.fromEntries(
  types.map(t=>[t,0])
 );

 const rejects={};

 for(const item of raw){
  try{
   const q=normalize(item,allowed);

   if(counts[q.type]>=limits[q.type])
    throw Error('extra question of type');

   if(
    [...history,...accepted].some(
     o=>similar(o.q,q.q)||similar(o.pattern,q.pattern)
    )
   )
    throw Error('duplicate stem or pattern');

   accepted.push(q);
   counts[q.type]++;

  }catch(e){
   rejects[e.message]=(rejects[e.message]||0)+1;
  }
 }

 return {counts,rejects};
}

async function ai(prompt,allowed,history){

 const key=process.env.GEMINI_API_KEY.trim();

 const base='https://generativelanguage.googleapis.com/v1beta/';

 const deadline=Date.now()+45000;

 const headers={
  'Content-Type':'application/json',
  'x-goog-api-key':key
 };

 const clean=v=>String(v||'')
  .split(key).join('[redacted]')
  .replace(/(?:AIza|AQ\.)[A-Za-z0-9_.-]{15,}/g,'[redacted]')
  .slice(0,500);

 const configured=(
  process.env.GEMINI_MODEL||'gemini-3.1-flash-lite'
 ).trim().replace(/^models\//,'');

 const models=[...new Set([
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  configured,
  'gemini-flash-lite-latest'
 ])];

 const accepted=[];

 let last='No response';
 let preferred=models[0];
 let cursor=0;

 const missing=()=>Object.fromEntries(
  types.map(t=>[
   t,
   targets[t]-accepted.filter(q=>q.type===t).length
  ])
 );

 for(
  let attempt=0;
  attempt<6&&Date.now()<deadline-2500;
  attempt++
 ){

  const need=missing();

  const total=Object.values(need)
   .reduce((a,b)=>a+b,0);

  if(!total)break;

  const model=preferred||models[cursor++%models.length];

  const request=prompt+
   '\nCURRENT REQUEST OVERRIDES earlier question counts: generate exactly '+
   total+
   ' questions with these counts '+
   JSON.stringify(need)+
   '. Return only {"questions":[...]}. Each question must use q,c,type,pattern,opts,correct,steps and optional graph. Use exactly four distinct option strings, correct as the full option text, and five concise but substantive solution sentences. Avoid these already accepted patterns and stems: '+
   JSON.stringify(
    accepted.map(q=>({
     q:q.q,
     pattern:q.pattern
    }))
   )+'.';

  try{

   const r=await fetch(
    base+'models/'+encodeURIComponent(model)+':generateContent',
    {
     method:'POST',
     headers,
     body:JSON.stringify({
      contents:[
       {
        parts:[
         {text:request}
        ]
       }
      ],
      generationConfig:{
       responseMimeType:'application/json',
       temperature:.55,
       maxOutputTokens:16000
      }
     }),
     signal:AbortSignal.timeout(
      Math.min(deadline-Date.now()-500,26000)
     )
    }
   );

   const raw=await r.text();
   let d;

   try{
    d=JSON.parse(raw);
   }catch{
    throw Error('Non-JSON HTTP '+r.status);
   }

   if(!r.ok){

    last='HTTP '+r.status+' '+
     clean(d.error?.status)+' '+
     clean(d.error?.message);

    console.warn('Gemini',model,last);

    if([401,403].includes(r.status))
     throw Object.assign(Error(last),{fatal:true});

    preferred=null;

    if(cursor===0)cursor=1;

    continue;
   }

   const candidate=d.candidates?.[0];

   const output=candidate?.content?.parts
    ?.filter(p=>!p.thought)
    .map(p=>p.text||'')
    .join('');

   if(!output)
    throw Error(
     'Empty response '+
     (candidate?.finishReason||'unknown')
    );

   const result=collect(
    parseOutput(output),
    allowed,
    history,
    accepted,
    need
   );

   last='Accepted '+accepted.length+
    '/20, rejected '+
    JSON.stringify(result.rejects);

   console.log('Gemini',model,last);

   preferred=Object.values(result.counts)
    .some(Boolean)?model:null;

  }catch(e){

   last=clean(e.message);

   console.warn('Gemini',model,last);

   if(e.fatal)break;

   preferred=null;

   if(cursor===0)cursor=1;
  }
 }

 if(accepted.length!==20)
  throw Error(
   'AI provider: '+last+
   '; validated '+accepted.length+
   '/20. Missing '+JSON.stringify(missing())
  );

 return accepted;
}

exports.handler=async e=>{

 if(e.httpMethod!=='POST')
  return reply(405,{error:'POST required'});

 let lock;
 let owner=crypto.randomUUID();
 let db;

 try{

  const {subject,chapter,level}=JSON.parse(e.body||'{}');

  if(
   !Object.hasOwn(chapters,subject)||
   !['Easy','Medium','Difficult'].includes(level)||
   !(
    chapter==='Full subject'||
    chapters[subject].includes(chapter)
   )
  )
   return reply(400,{
    error:'Invalid test selection.'
   });

  for(const key of [
   'FIREBASE_SERVICE_ACCOUNT',
   'FIREBASE_PROJECT_ID',
   'GEMINI_API_KEY'
  ]){
   if(
    !process.env[key]?.trim()||
    process.env[key].trim()==='undefined'
   )
    throw Error(
     'Configuration: missing '+key+' in function runtime'
    );
  }

  let account;

  try{
   account=JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT
   );
  }catch{
   throw Error(
    'Configuration: FIREBASE_SERVICE_ACCOUNT must contain valid JSON'
   );
  }

  if(
   !account?.private_key||
   !account?.client_email||
   !account?.project_id
  )
   throw Error(
    'Configuration: service account JSON is incomplete'
   );

  if(
   account.project_id!==
   process.env.FIREBASE_PROJECT_ID.trim()
  )
   throw Error(
    'Configuration: Firebase project IDs do not match'
   );

  if(!getApps().length)
   initializeApp({
    credential:cert(account),
    projectId:process.env.FIREBASE_PROJECT_ID.trim()
   });

  db=getFirestore();

  lock=db.doc('forgeControl/generation');

  await db.runTransaction(async t=>{

   const d=(await t.get(lock)).data()||{};

   if(d.until>Date.now())
    throw Error(
     'Another test is being prepared. Try again shortly.'
    );

   if(d.last>Date.now()-15000)
    throw Error(
     'Please wait 15 seconds before generating another test.'
    );

   t.set(lock,{
    owner,
    until:Date.now()+120000,
    last:Date.now()
   });
  });

  const allowed=chapter==='Full subject'
   ?chapters[subject]
   :[chapter];

  const snap=await db.collection('forgeQuestions')
   .where('subject','==',subject)
   .get();

  const old=snap.docs
   .map(d=>d.data())
   .filter(q=>allowed.includes(q.c));

  const history=old.map(q=>({
   q:q.q,
   pattern:q.pattern
  }));

  const prompt=`
Write a CUET UG ${subject} practice exam.

Difficulty: ${level}
Chapters: ${JSON.stringify(allowed)}

Exactly 20 original four-option single-answer MCQs:
7 Theory, 10 Numerical, 3 Mixed.

Easy is foundational CUET.
Medium is standard CUET.
Difficult is above standard but within syllabus.

Natural English exam prose.
No semicolons in stems.
Units after numbers.
No formula hints or formula headings.

Distinct conceptual approaches, not just different
numbers or paraphrases.

Include assertion-reason, statement, case or graph
questions where suitable.

For graphs optionally supply graph object with
title, xLabel, yLabel, points as normalized [x,y]
pairs in [0,1], schematic only.

No graph questions requiring unreadable numerical scales.

All questions must be self-contained.

Solve independently and check every option,
rounding and units.

Provide at least five substantive steps including
concept, formula if relevant, substitution,
calculation, final answer and why distractors fail.

Return JSON object:
{questions:[{q,c,type,pattern,opts,correct,steps,graph?}]}

Pattern must describe the underlying solution
method and conceptual task, without numbers,
not merely the chapter.

Avoid all these prior stems AND patterns:

${JSON.stringify(history.slice(-150))}

No duplicate patterns within the test.

Order questions:
1-7 Theory
8-17 Numerical
18-20 Mixed

Use correct as the full exact answer option text.

Each step must be a meaningful complete sentence
of at least 15 characters.

Omit graph entirely unless required.

Return only JSON.
`;

  const qs=await ai(prompt,allowed,history);

  if(
   !Array.isArray(qs)||
   qs.length!==20||
   !qs.every(q=>valid(q,allowed))||
   ['Theory','Numerical','Mixed'].some(
    (t,i)=>qs.filter(q=>q.type===t).length!==[7,10,3][i]
   )
  )
   throw Error(
    'Generated test did not pass structure checks. Please retry.'
   );

  const seen=[...history];

  for(const q of qs){

   if(
    seen.some(o=>
     similar(o.q,q.q)||
     similar(o.pattern,q.pattern)
    )
   )
    throw Error(
     'A repeated question or pattern was detected. No test was saved. Please retry.'
    );

   seen.push(q);
  }

  const batch=db.batch();

  for(const q of qs){

   batch.create(
    db.collection('forgeQuestions').doc(
     hash(norm(q.q))
    ),
    {
     subject,
     c:q.c,
     q:q.q,
     pattern:q.pattern,
     created:FieldValue.serverTimestamp()
    }
   );
  }

  await batch.commit();

  return reply(200,{
   questions:qs
  });

 }catch(err){

  console.error('Generation failure:',err.message);

  return reply(422,{
   error:
    err.message?.startsWith('AI provider')||
    /^(Configuration:|Another|Please|History|Generated|A repeated)/.test(err.message)
    ?err.message
    :'Generation failed. Check Netlify function logs and configuration.'
  });

 }finally{

  if(lock&&db)
   try{

    await db.runTransaction(async t=>{

     const d=(await t.get(lock)).data();

     if(d?.owner===owner)
      t.update(lock,{until:0});

    });

   }catch{}
 }
};
