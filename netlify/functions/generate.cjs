
const crypto = require("node:crypto");
const {
  initializeApp,
  cert,
  getApps
} = require("firebase-admin/app");
const {
  getFirestore,
  FieldValue
} = require("firebase-admin/firestore");

const chapters = require("../../chapters.json");

const VERSION = "forge-cuet-v58";
const optionKey = s => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

const cooldown = new Map();
const modelQuality = new Map();
const TYPES = ["Theory", "Numerical", "Mixed"];

const reply = (statusCode, data) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Forge-Version": VERSION
  },
  body: JSON.stringify(data)
});

const str = v =>
  typeof v === "string" ? v.trim() : "";

const canonical = s =>
  String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

const norm = s =>
  String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\d+(?:\.\d+)?/g, "#")
    .replace(/[^\p{L}#]+/gu, " ")
    .trim();

// A broad conceptual label alone is not proof of an identical task.
// Reuse immutable question features without retaining previous requests.
const features=new WeakMap();
function fingerprint(q){
 let f=features.get(q);
 if(!f){
  const pack=s=>{const str=norm(s),words=str.split(" ").filter(t=>t.length>2);return {str,n:words.length,set:new Set(words)}};
  f={stem:pack(q.q),task:pack(q.pattern)};features.set(q,f);
 }
 return f;
}
function overlap(a,b){
 let n=0;for(const w of a.set)if(b.set.has(w))n++;
 return n/Math.max(1,a.set.size+b.set.size-n);
}
function duplicateQuestion(old,q){
 if(old.c&&old.c!==q.c)return false;
 const a=fingerprint(old),b=fingerprint(q);
 const same=a.stem.str&&a.stem.str===b.stem.str;
 if(same)return true;
 const score=overlap(a.stem,b.stem);
 if(score>=.72)return true;
 if(!a.task.str||!b.task.str)return false;
 if(a.task.str===b.task.str)return a.task.n>=5||score>=.50;
 return score>=.50&&overlap(a.task,b.task)>=.72;
}
// Only cut trailing commas outside strings. Never guess missing values.
function cleanCommas(s){
 let out="",quoted=false;
 for(let i=0;i<s.length;i++){
  const ch=s[i];
  if(quoted&&ch==='\\'){out+=s.slice(i,i+2);i++;continue}
  if(ch==='"')quoted=!quoted;
  if(!quoted&&ch===','){
   let j=i+1;while(j<s.length&&/\s/.test(s[j]))j++;
   if(s[j]==='}'||s[j]===']')continue;
  }
  out+=ch;
 }
 return out;
}
function recoverItems(s){
 const clean=cleanCommas(s);
 try{return JSON.parse(clean)}catch{}
 const match=/^\s*\[|"(?:questions|mcqs|items|data)"\s*:\s*\[/.exec(clean);
 if(!match)throw Error("Missing question array");
 let start=-1,depth=0,quote=false;
 const good=[];
 for(let i=match.index+match[0].length;i<clean.length;i++){
  const ch=clean[i];
  if(quote&&ch==='\\'){i++;continue}
  if(ch==='"')quote=!quote;
  if(quote)continue;
  if(ch==='{'||ch==='['){if(depth++===0)start=i}
  if(ch==='}'||ch===']'){
   if(!depth)break;
   if(--depth===0&&clean[start]==='{'){
    try{good.push(JSON.parse(clean.slice(start,i+1)))}catch{}
   }
  }
 }
 if(!good.length)throw Error("Gemini returned incomplete JSON");
 console.info(VERSION,"recovered complete objects",good.length);
 return good;
}
function hash(s) {
  return crypto.createHash("sha256")
    .update(s)
    .digest("hex");
}

function text(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);

  if (v && typeof v === "object") {
    return text(
      v.text ??
      v.value ??
      v.option ??
      v.content ??
      v.explanation ??
      v.answer
    );
  }

  return "";
}

function parseQuestions(raw) {
  let s = String(raw || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");

  let data;

  try {
    data = JSON.parse(s);
  } catch {
    data=recoverItems(s);
  }

  const questions = Array.isArray(data)
    ? data
    : data.questions ??
      data.mcqs ??
      data.items ??
      data.data;

  if (!Array.isArray(questions)) {
    throw Error("Missing question array");
  }

  return questions;
}

function resolveChapter(q, allowed) {
  if (allowed.length === 1) {
    return allowed[0];
  }

  const id = q.chapterId ??
    q.chapter_id ??
    q.chapterNumber;

  if (id !== undefined && id !== null) {
    const n = Number(id);

    if (
      Number.isInteger(n) &&
      n >= 1 &&
      n <= allowed.length
    ) {
      return allowed[n - 1];
    }
  }

  const raw = text(q.c ?? q.chapter ?? q.topic);

  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (allowed[n - 1]) return allowed[n - 1];
  }

  const name = canonical(raw);

  if (!name) return null;

  const exact = allowed.find(
    c => canonical(c) === name
  );

  if (exact) return exact;

  const matches = allowed.filter(c =>
    canonical(c).includes(name) ||
    name.includes(canonical(c))
  );

  return matches.length === 1
    ? matches[0]
    : null;
}

// V4.3: bounded declarative visuals; never accept HTML, SVG markup or image URLs.

// Edge-on section of the equatorial plane. No inferred force, torque or polarity for the test dipole.
function dipoleSketch(stem){
 const s=String(stem).toLowerCase().replace(/\s+/g,' ');
 if(!/equal and opposite (?:point )?charges/.test(s)||!s.includes("test dipole")||
    !/equatorial (plane|line)/.test(s)||! /\bparallel to the (?:source )?dipole axis/.test(s)||
    /anti[- ]?parallel|perpendicular|inclined|rotated|degrees?|°|\d|left|right|opposite direction|same direction|points? (?:along|toward)|at the (?:centre|center|midpoint)/.test(s)) return null;
 const items=[];
 const line=(a,b,color="gray",kind="line")=>items.push({kind,a,b,color});
 const label=(x,y,text,color="black")=>items.push({kind:"text",at:[x,y],text,color});
 const circle=(x,y,r,color)=>items.push({kind:"circle",at:[x,y],r,color});
 line([180,18],[180,192],"gray","dash");
 label(263,21,"Equatorial plane","gray");
 label(264,38,"(edge-on)","gray");
 line([19,162],[45,162],"gray","dash");line([315,162],[341,162],"gray","dash");
 line([77,162],[283,162],"black");
 for(const [x,sign,c] of [[61,"−Q","blue"],[299,"+Q","red"]]){
   circle(x,162,16,c);label(x,167,sign,c);
 }
 label(180,210,"Source dipole axis","gray");
 label(166,184,"O","black");
 label(89,69,"Test dipole","green");
 line([134,65],[148,65],"green");
 line([159,65],[201,65],"green");
 circle(154,65,5,"green");circle(206,65,5,"green");
 circle(180,65,2,"black");label(192,89,"P","green");
 return {kind:"diagram",title:"Initial positions · test polarity unspecified",items};
}

function helpfulSketch(stem){
 const s=String(stem).toLowerCase().replace(/\s+/g," ");
 const has=re=>re.test(s);
 if(has(/\b(?:si unit|dimensional formula|dimensions of|define|definition of|unit of|units of|which law|who discovered|meaning of)\b/))return false;
 return (
 has(/\b(?:charges?|dipoles?|fields?|particles?|electrons?|protons?|spheres?|magnets?|conductors?|coils?|wires?|loops?|rods?)\b/)&&
 has(/\b(?:equatorial|axial|midpoint|bisector|vertices|vertex|corner|corners|square|triangle|hexagon|ring|separated by|fixed separation|distance .{1,20}apart|parallel to|at an angle|inclined|perpendicular to|along the|placed at|located at|between the|on the axis|suspended|opposite sides|[xyz][- ]axis|[xyz][- ]?plane|axis of|circular path)\b/)||
 has(/\b(?:flux|electric field|magnetic field)\b/)&&has(/\b(?:surface|sheet|square|rectangle|rectangular|cube|disc|disk|sphere|cylinder|hemisphere|plane|area vector|loop|normal to)\b/)||
 has(/\b(?:prisms?|rays?|mirrors?|lens|lenses|slits?|screens?)\b/)&&has(/\b(?:object|position|placed|incident|reflected|refracted|image|emerges|screen|angle|axis|separation|fringe)\b/)||
 has(/\b(?:resistors?|capacitors?|voltmeter|ammeter|battery|cells?|galvanometer|bridge|diodes?)\b/)&&has(/\b(?:across|joined|connected|network|branch|arms|parallel combination|in series|in parallel|shunted)\b/)||
 has(/\b(?:capacitor|plates?)\b/)&&has(/\b(?:slab|inserted|introduced|half filled|between the plates)\b/)||
 has(/\b(?:graph|plot|waveform)\b/)&&has(/\b(?:against|versus|from|interval|initially|increases linearly|decreases linearly)\b/)
 );
}
function spatialSetup(s){
 const paired=(a,b)=>a.test(s)&&b.test(s);
 return paired(/\b(?:charges?|dipoles?|electric fields?|magnets?|wires?|conductors?|loops?|coils?|particles?|currents?|plates?)\b/i,/\b(?:equatorial|axial|perpendicular bisector|corners?|vertices|vertex|midpoint|triangle|square|rectangle|separated by|fixed separation|parallel to|normal to|inclined|at an angle|along the [xyz][- ]axis|placed at|located at|between the plates)\b/i)||
 paired(/\b(?:mirrors?|lenses|lens|prisms?|rays?|slits?)\b/i,/\b(?:placed|located|incident|passes|refracted|reflected|emerges|principal axis|screen|angle of incidence)\b/i)||
 paired(/\b(?:resistors?|capacitors?|cells?|batteries|battery)\b/i,/\b(?:connected|network|bridge|series|parallel combination)\b/i)||
 paired(/\b(?:curve|parabola|ellipse|circle|hyperbola|lines?|graphs?)\b/i,/\b(?:enclosed|bounded|intersect\w*|tangent|chord|shaded|area between)\b/i)||
 /\b(?:structural formula|skeletal structure|bond[- ]line structure|newman projection|molecular geometry of|cis[- ]trans isomerism in)\b/i.test(s);
}
function needsFigure(s){
 return /\bfig(?:ure)?s?\b|\b(?:shown|given|following|above|below|adjacent|accompanying|depicted|refer to|see|from the|in the)\s+(?:(?:the|a|given|following|shown|labelled|chemical|molecular|structural|organic|circuit|reaction|provided|adjacent|displayed|energy|potential|electric|line|schematic)\s+){0,3}(?:diagrams?|graphs?|plots?|images?|illustrations?|structures?|circuits?|schematics?|drawings?|charts?|curves?|tables?|setups?)\b|\b(?:diagram|graph|plot|image|structure|circuit|curve|table|compound|molecule|setup|reaction|arrangement|species)\s+(?:is\s+)?(?:shown|below|above|depicted|illustrated|drawn|displayed|represented here)|\bas (?:shown|depicted|illustrated)\b/i.test(s);
}
function validateVisual(v) {
  const bad = () => { throw Error("Invalid question visual"); };
  const label = (s,n=60) => typeof s === "string" && s.trim().length>0 && s.length<=n;
  const num = n => typeof n==="number" && Number.isFinite(n) && Math.abs(n)<=1e12;
  const point = (p,x0,x1,y0,y1) => Array.isArray(p) && p.length===2 && p.every(num) && p[0]>=x0 && p[0]<=x1 && p[1]>=y0 && p[1]<=y1;
  const palette = ["blue","red","green","black","gray"];
  const color = c => c===undefined || palette.includes(c);
  if (!v || !label(v.title,100)) bad();
  if(v.kind==="molecule"){
    const a=v.atoms,b=v.bonds;
    if(!Array.isArray(a)||a.length<2||a.length>24||!Array.isArray(b)||!b.length||b.length>32)bad();
    const seen=new Set(),links=a.map(()=>[]);
    a.forEach((p,i)=>{
      if(!Array.isArray(p)||p.length!==3||!label(p[0],7)||!point(p.slice(1),28,332,18,222))bad();
      for(const t of a.slice(0,i))if(Math.hypot(t[1]-p[1],t[2]-p[2])<36)bad();
    });
    for(const edge of b){
      if(!Array.isArray(edge)||edge.length!==3||!edge.every(Number.isInteger))bad();
      const [i,j,k]=edge,key=[i,j].sort().join(",");
      if(!a[i]||!a[j]||i===j||k<1||k>3||seen.has(key))bad();
      seen.add(key);links[i].push(j);links[j].push(i);
    }
    const reached=new Set([0]);for(const i of reached)for(const j of links[i])reached.add(j);
    if(reached.size!==a.length)bad();
    return v;
  }

  if (v.kind==="plot") {
    const axis = a => Array.isArray(a) && a.length===3 && a.every(num) && a[1]>a[0] && a[2]>0 && (a[1]-a[0])/a[2]>=1 && (a[1]-a[0])/a[2]<=12.000001;
    if (!axis(v.x) || !axis(v.y) || !label(v.xLabel) || !label(v.yLabel) ||
        !Array.isArray(v.series) || !v.series.length || v.series.length>4) bad();
    const inside = p => point(p,v.x[0],v.x[1],v.y[0],v.y[1]);
    for (const s of v.series) {
      if (!s || !color(s.color) || (s.label!==undefined && !label(s.label,35)) ||
          !["line","points","dash","area"].includes(s.mode) ||
          !Array.isArray(s.points) || s.points.length<(s.mode==="points"?1:s.mode==="area"?3:2) ||
          s.points.length>60 || !s.points.every(inside)) bad();
    }
    if (v.series.length>1 && v.series.some(s=>!label(s.label,35))) bad();
    return v;
  }
  if (v.kind==="diagram") {
    if (!Array.isArray(v.items) || !v.items.length || v.items.length>36) bad();
    const at = p => point(p,0,360,0,240);
    let shapes=0;
    for (const s of v.items) {
      if (!s || !color(s.color)) bad();
      switch(s.kind) {
        case "line": case "dash": case "arrow": case "resistor": case "battery": case "capacitor":
          if (!at(s.a) || !at(s.b) || (s.a[0]===s.b[0] && s.a[1]===s.b[1])) bad();
          if (["resistor","battery","capacitor"].includes(s.kind) && Math.hypot(s.b[0]-s.a[0],s.b[1]-s.a[1])<24) bad();
          shapes++; break;
        case "polyline": case "polygon":
          if (!Array.isArray(s.points) || s.points.length<(s.kind==="polygon"?3:2) || s.points.length>35 || !s.points.every(at)) bad();
          shapes++; break;
        case "circle":
          if (!at(s.at) || !num(s.r) || s.r<=0 || s.r>120 || s.at[0]-s.r<0 || s.at[0]+s.r>360 || s.at[1]-s.r<0 || s.at[1]+s.r>240) bad();
          shapes++; break;
        case "rect":
          if (!at(s.at) || !num(s.w) || !num(s.h) || s.w<=0 || s.h<=0 || s.at[0]+s.w>360 || s.at[1]+s.h>240) bad();
          shapes++; break;
        case "text":
          if (!at(s.at) || !label(s.text,48)) bad();
          break;
        default: bad();
      }
    }
    if (!shapes) bad();
    return v;
  }
  bad();
}

function normalize(q, allowed, type, physics=false) {
  if (!q || typeof q !== "object") {
    throw Error("Invalid question object");
  }

  const stem = text(
    q.q ??
    q.question ??
    q.stem ??
    q.questionText
  ).replace(/;/g, ".");

  if (stem.length < 12) {
    throw Error("Missing question text");
  }

  const chapter = resolveChapter(q, allowed);

  if (!chapter) {
    throw Error("Unknown chapter");
  }

  let rawOptions = q.opts ??
    q.options ??
    q.choices;

  if (
    rawOptions &&
    !Array.isArray(rawOptions) &&
    typeof rawOptions === "object"
  ) {
    rawOptions = Object.values(rawOptions);
  }

  const opts = Array.isArray(rawOptions)
    ? rawOptions.map(v =>
        text(v).replace(/^[A-D][.)]\s+/i, "")
      )
    : [];

  if (
    opts.length !== 4 ||
    opts.some(v => !v) ||
    new Set(opts.map(optionKey)).size !== 4
  ) {
    throw Error("Invalid options");
  }

  const rawAnswer = q.correct ??
    q.answer ??
    q.correctAnswer ??
    q.correct_answer ??
    q.correctOption ??
    q.correct_option;

  let correct = text(rawAnswer);

  if (q.answerIndex !== undefined) {
    correct = opts[Number(q.answerIndex)];
  } else if (q.correctIndex !== undefined) {
    correct = opts[Number(q.correctIndex)];
  } else if (
    typeof rawAnswer === "number" &&
    !opts.includes(correct)
  ) {
    correct = opts[rawAnswer];
  }

  if (!opts.includes(correct)) {
    const letter = str(correct).match(
      /^(?:option\s*)?([A-D])[.)]?$/i
    );

    if (letter) {
      correct = opts[
        letter[1].toUpperCase().charCodeAt(0) - 65
      ];
    }
  }

  if (!opts.includes(correct)) {
    correct = opts.find(
      o => optionKey(o) === optionKey(correct)
    );
  }

  if (!correct || !opts.includes(correct)) {
    throw Error("Invalid correct answer");
  }

  let solution = q.steps ??
    q.solution ??
    q.explanation ??
    q.reasoning ??
    q.detailedSolution;

  if (
    solution &&
    typeof solution === "object" &&
    !Array.isArray(solution)
  ) {
    solution = solution.steps ??
      Object.values(solution);
  }

  let steps = Array.isArray(solution)
    ? solution.map(text).filter(Boolean)
    : text(solution)
        .split(/\n+/)
        .map(s => s.trim())
        .filter(Boolean);

  if (
    steps.length === 1 &&
    steps[0].length > 100
  ) {
    steps = steps[0]
      .split(/(?<=[.!?])\s+(?=[A-Z])/)
      .map(s => s.trim())
      .filter(Boolean);
  }


  steps=steps.map(s=>s.replace(/^\s*(?:\*\*)?(?:step\s*\d+|given|to find|formula|solution|explanation)\s*[:.\-–)]\s*(?:\*\*)?\s*/i,"").trim());
  if(!steps.every(Boolean)||steps.some(s=>/\boption\s+[A-D]\b/i.test(s)))throw Error("Unclear or option-dependent solution");
  if(type==="Theory"){
    if(steps.length<1||steps.length>3||steps.join(" ").length<20||steps.join(" ").length>480)throw Error("Invalid short explanation");
  }else if(steps.length<4||steps.length>8||steps.some(s=>s.length>220)||steps.join(" ").length>900)throw Error("Invalid worked solution");
  if(!str(q.finalAnswer)||optionKey(q.finalAnswer)!==optionKey(correct))throw Error("Answer key and final result disagree");


  const pattern = text(
    q.pattern ??
    q.concept ??
    q.method ??
    q.approach
  );

  if (pattern.length < 5) {
    throw Error("Missing question pattern");
  }

  const result = {
    format49:true,finalAnswer:correct,
    q: stem,
    c: chapter,
    type,
    pattern,
    opts,
    correct,
    steps
  };

  if(physics){
    if(needsFigure(stem)&&/\b(?:fig(?:ure)?s?|as shown|illustrated|depicted|shown below|shown above|given diagram|following graph|graph shown|see diagram|diagram below|shown in|provided graph)\b/i.test(stem))throw Error("Question must stand alone");
    result.physicsText=true;result.optionalDiagram=helpfulSketch(stem);
    return result;
  }
  if (q.visual != null) result.visual = validateVisual(q.visual);

  if (q.graph && !result.visual) {
    const g = q.graph;

    if (
      !g.title ||
      !g.xLabel ||
      !g.yLabel ||
      !Array.isArray(g.points) ||
      g.points.length < 2 ||
      !g.points.every(p =>
        Array.isArray(p) &&
        p.length === 2 &&
        p.every(n =>
          typeof n === "number" &&
          Number.isFinite(n) &&
          n >= 0 &&
          n <= 1
        )
      )
    ) {
      throw Error("Invalid graph");
    }

    result.graph = {
      title: text(g.title),
      xLabel: text(g.xLabel),
      yLabel: text(g.yLabel),
      points: g.points
    };
  }

  if(!result.graph&&!result.visual){
    const sketch=dipoleSketch(stem);
    if(sketch)result.visual=sketch;
    else if(spatialSetup(stem))throw Error("Spatial setup needs a visual");
  }
  if (!result.visual && !result.graph && needsFigure(stem))throw Error("Missing figure");
  if (!result.visual && !result.graph && /(?:as shown (?:below|in the (?:figure|diagram|graph|circuit))|(?:given|following|shown|above|below) (?:figure|diagram|graph|circuit)|(?:figure|diagram|graph|circuit) (?:shown|below|above))/i.test(stem)) {
    throw Error("Question refers to a missing visual");
  }
  return result;
}

function getDB() {
  for (const name of [
    "GEMINI_API_KEY",
    "FIREBASE_PROJECT_ID",
    "FIREBASE_SERVICE_ACCOUNT"
  ]) {
    if (!process.env[name]?.trim()) {
      throw Error("Missing environment variable: " + name);
    }
  }

  if (!getApps().length) {
    let account;

    try {
      account = JSON.parse(
        process.env.FIREBASE_SERVICE_ACCOUNT
      );
    } catch {
      throw Error("Invalid Firebase service account JSON");
    }

    initializeApp({
      credential: cert(account),
      projectId: process.env.FIREBASE_PROJECT_ID.trim()
    });
  }

  return getFirestore();
}


// Keep the existing duplicate rules. Give Gemini substantially more of the
// same history that the validator uses, instead of repeatedly rejecting tasks
// the model was never warned about.
// Nearby sequence numbers belong to parallel workers. Give them different
// reasoning tasks and rotate low-frequency topics across the entire chapter.
function planBatch(subject,allowed,level,type,seq,attempt,history){
 const modes={
 Theory:["detect one false statement","connect a definition to an example","interpret a simple observation","choose a valid condition","predict a change","identify a misconception","classify a property","reason about a sign or direction","choose a correct explanation"],
 Numerical:["direct evaluation","compare ratios","infer one input","read simple data","use a unit conversion","scale one parameter","find a difference","compare two outputs","check a stated result"],
 Mixed:["evaluate a numerical claim","predict using a short calculation","connect a sign and magnitude","justify a comparison","read data and infer a property","test a simple statement"]
 }[type];
 const seed=seq+7*(attempt-1);
 const byWord=new Map();
 for(const q of history)for(const t of fingerprint(q).stem.set)byWord.set(t,(byWord.get(t)||0)+1);
 const pool=new Map();
 for(let i=0;i<allowed.length;i++){
  const rows=bandRows(subject,allowed[i],level);
  for(const [,topic] of rows){
   const tokens=norm(topic).split(' ').filter(w=>w.length>3);
   const rank=tokens.reduce((n,t)=>n+(byWord.get(t)||0),0)/Math.max(tokens.length,1);
   pool.set(topic,{topic,rank,id:i+1});
  }
 }
 const sorted=[...pool.values()].sort((a,b)=>a.rank-b.rank);
 const lane=seed%3;
 const focus=sorted.filter((_,i)=>i%3===lane).slice(0,10);
 if(!focus.length)focus.push(...sorted.slice(0,3));
 const tokens=new Set(focus.flatMap(f=>norm(f.topic).split(" ").filter(w=>w.length>3)));
 const older=[],recent=history.slice(-20);
 for(const q of history.slice(0,-20)){
  if([...fingerprint(q).stem.set].some(t=>tokens.has(t)))older.push(q);
 }
 const relevant=[...older.slice(-36),...recent];
 return {hint:"Prioritise these angles if relevant: "+[0,1,2].map(i=>modes[(lane+3*i+Math.floor(seed/3)*3)%modes.length]).filter((v,i,a)=>a.indexOf(v)===i).join(", ")+
 ". Rotate among these underused chapterId/topic pairs: "+JSON.stringify(focus.map(x=>[x.id,x.topic]))+". Match the requested type and level. Use other standard tasks if needed.",
 avoid:noveltyBrief(relevant,allowed)};
}
function noveltyBrief(history, allowed) {
  const grouped = new Map(allowed.map((name,i)=>[name,{chapterId:i+1,patterns:[],seen:new Set()}]));
  let budget=4200;
  for (const old of [...history].reverse()) {
    const group=grouped.get(old.c);
    if (!group) continue;
    const pattern=norm(old.pattern).slice(0,150);
    const label=pattern.length>=12?pattern:norm(old.q).slice(0,150);
    if (!label || group.seen.has(label)) continue;
    if (budget<label.length+8) continue;
    group.seen.add(label);group.patterns.push(label);budget-=label.length+8;
  }
  return JSON.stringify({
    excludedTasks:[...grouped.values()].map(({chapterId,patterns})=>({chapterId,patterns})),
    recentStems:history.slice(-5).map(q=>({c:q.c,q:String(q.q||"").slice(0,180)}))
  });
}
// Compact, derived features only. No answer keys or full question texts.
// Row = source index, topic, load band, past-paper-based flag, task cue, form, words.
const [anchors,copyKeys]=JSON.parse(require("node:zlib").inflateSync(Buffer.from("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","base64")).toString("utf8"));
function chapterKey(c){
 return String(c).toLowerCase().replace(/applications/g,'application').replace(/three[ -]?dimensional|3[ -]?d\b/g,'3d')
 .replace(/\band\b|\bthe\b/g,'').replace(/[^a-z0-9]/g,'')
 .replace(/^semiconductorelectronics.*/,'semiconductorelectronics').replace(/^electronicdevices$/,'semiconductorelectronics')
 .replace(/^vectors?$/,'vectoralgebra').replace(/^d[f]block.*/,'dfblockelements')
 .replace(/^dualnatureof.*/,'dualnature').replace(/^rayoptics.*/,'rayoptics');
}
const bySubject=new Map(),copies=new Map();
for(const [sub,chs] of Object.entries(anchors)){
 bySubject.set(sub,new Map(Object.entries(chs).map(([c,a])=>[chapterKey(c),a])));
 copies.set(sub,new Set(copyKeys[sub]));
}
const cues={
 Physics:"A typical numerical asks for one observable from a standard relation or ratio. One familiar geometry only. For signs or directions specify the reference axis.",
 Chemistry:"Use everyday laboratory reasoning, one NCERT observation, product or trend. For numerical requests in organic or inorganic chapters use meaningful counts, oxidation states or simple stoichiometry. Avoid invented quantitative laws.",
 Mathematics:"Use core Mathematics (A and B1). Keep expressions short. Test a standard identity or method with clean arithmetic. For theory use properties, domains or interpretation."
};
function bandRows(sub,c,level){
 const rows=bySubject.get(sub)?.get(chapterKey(c));
 const b={Easy:0,Medium:1,Difficult:2}[level];
 return rows?.filter(r=>r[2]===b)||[];
}
function referenceBrief(sub,allowed,level,type,seed,history,count){
 const chapters=allowed.map((c,i)=>({id:i+1,c,rows:bandRows(sub,c,level)})).filter(x=>x.rows.length);
 if(!chapters.length)return cues[sub]||"";
 const preferred={Numerical:"quantitative",Theory:"conceptual",Mixed:"interpret"}[type];
 const seen=history.slice(-50).map(x=>norm(x.q+" "+x.pattern)).join(" | ");
 const picked=[],used=new Set(),effort=new Map();
 for(let j=0;j<Math.min(count,6);j++){
  const {id,rows}=chapters[(seed+j)%chapters.length];
  if(level==="Medium" && effort.size<3)effort.set(id,rows.find(r=>r[7])?.[7]);
  const order=rows.map((r,i)=>{
    const score=3*r[3]+(r[4]===preferred?3:0)-(seen.includes(norm(r[1]))?4:0)+((seed*7+11*i+j*3)%17)/5;
    return {r,score};
  }).sort((a,b)=>b.score-a.score);
  const best=order.find(({r})=>!used.has(id+"|"+r[1]));
  if(!best)continue;
  const r=best.r;used.add(id+"|"+r[1]);
  const lengths=rows.map(x=>x[6]).sort((a,b)=>a-b);
  picked.push([id,r[1],r[4]===preferred?r[5]:"direct",lengths[Math.floor(lengths.length/2)]]);
 }
 return cues[sub]+(effort.size?" Similar effort by chapter, never reuse these tasks: "+JSON.stringify([...effort]):"")+"\nReference examples of scope only [chapterId, topic, style, typical stem words]: "+JSON.stringify(picked)+
 ". Use these to judge effort. Match the requested category first. Other in-scope topics are welcome. Never copy examples or label an item as a PYQ. Keep statement sets short, with complete statements. Ignore advanced or multi-stage problems from exclusion history.";
}
function checkReference(q,sub,level){
 const signature=(q.q.normalize("NFKC").toLowerCase().match(/[a-z]{2,}/g)||[]).join(" ");
 if(signature.split(" ").length>=9 && copies.get(sub)?.has(crypto.createHash("sha256").update(signature).digest("hex").slice(0,20)))
   throw Error("Reference wording repeated");
 const rows=bandRows(sub,q.c,level);
 if(!rows.length)return;
 const sizes=rows.map(r=>r[6]).sort((a,b)=>a-b);
 const high=sizes[Math.floor((sizes.length-1)*0.85)];
 const group=/\b(?:statement|assertion|match|list I)\b/i.test(q.q);
 const cap=Math.max({Easy:32,Medium:44,Difficult:52}[level],high+12)+(group?18:0);
 if(q.q.trim().split(/\s+/).length>cap)throw Error("Above chapter reading load");
}

const profiles={
 Easy:{words:48,work:2,target:"20–40 seconds. Direct NCERT recall or one substitution. No hidden conversion or tricky distractors."},
 Medium:{words:64,work:3,target:"40–65 seconds. Standard CUET pace. One familiar concept, one application, at most one simple rearrangement or conversion. Use direct tasks for most items."},
 Difficult:{words:80,work:4,target:"60–90 seconds. Upper CUET range. At most two familiar linked operations in the same chapter. Test a common misconception or a subtle distinction."}
};
function scopeHint(subject){
 if(subject==="Physics")return "Use simple ratios, standard formulae and familiar geometry. No calculus or derivations. For Gauss law applications use only an infinite straight wire, an infinite uniform plane sheet or a uniformly charged thin spherical shell. No solid volume charge sphere field problems.";
 if(subject==="Chemistry")return "Use NCERT properties, standard single reactions, simple stoichiometry or direct physical chemistry formulas. No synthesis puzzles or obscure exceptions. Provide any necessary nonstandard log values.";
 return "Use a familiar textbook operation, simple numbers or a standard identity. Calculus only in relevant chapters. Avoid long expansions, nested substitutions, parameter puzzles and multiple case splits.";
}
function checkLoad(q,subject,level){
 const p=profiles[level];
 checkReference(q,subject,level);
 const words=s=>s.trim().split(/\s+/).length;
 if(words(q.q)>p.words || q.opts.some(o=>words(o)>30) ||
   (q.type!=="Theory" && q.steps.length>3+p.work))throw Error("Exceeds mock workload");
 if(/\b(?:JEE|olympiad|lagrange multipliers?|eigenvalues?|eigenvectors?|residue theorem|fourier transform|laplace transform)\b/i.test(q.q))
   throw Error("Outside practice scope");
 if(subject==="Physics"){
  const stem=q.q.replace(/[‑–—]/g,"-");
  if(/[∫∮]/.test(stem)||/\b(?:integrate|differentiate|integration by parts|non[- ]uniform charge density)\b/i.test(stem)||
   (/\bsphere\b/i.test(stem)&&/\b(?:volume charge|solid non[- ]?conducting|insulating|uniformly charged solid)\b/i.test(stem)&&/\b(?:field|potential|flux)\b/i.test(stem)))
   throw Error("Outside physics practice scope");
 }
}
function qualityKey(subject,allowed,type,model) {
  return subject+"|"+(allowed.length===1?allowed[0]:"*")+"|"+type+"|"+model;
}
function quality(subject,allowed,type,model) {
  const v=modelQuality.get(qualityKey(subject,allowed,type,model));
  return v&&Date.now()-v.time<180000?v.score:0.55;
}
function markQuality(subject,allowed,type,model,score) {
  const k=qualityKey(subject,allowed,type,model);
  if(modelQuality.size>400)modelQuality.clear();
  modelQuality.set(k,{score:0.25*quality(subject,allowed,type,model)+0.75*score,time:Date.now()});
}

async function generateBatch({
  subject,
  allowed,
  level,
  type,
  count,
  history,
  extra=0, sequence=0, wantVisual=false,
  deadline
}) {
  const key = process.env.GEMINI_API_KEY.trim();

  const models = [...new Set([
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    process.env.GEMINI_MODEL || "gemini-flash-latest",
    "gemini-flash-lite-latest"
  ].map(m => m.trim().replace(/^models\//, "")))];

  const accepted = [];
  let lastError = "No valid response";

  
  const feedback=[];
  let quotaFailure=false, temporaryFailure=false, anyResponse=false;
  const ready = models.filter(m => (cooldown.get(m)||0) <= Date.now());
  ready.sort((a,b)=>quality(subject,allowed,type,b)-quality(subject,allowed,type,a));
  // Cooldowns are best-effort and local to a warm function instance.
  const candidates=ready.length ? ready : models.filter(m=>(cooldown.get(m)||0)-Date.now()<30000).sort((a,b)=>cooldown.get(a)-cooldown.get(b)).slice(0,1);
  if(!candidates.length) throw Error("Provider temporarily busy. Retry shortly.");
  let attempt=0;
  const schedule=candidates.slice(0,3);
  for (const model of schedule) {
    attempt++;
    const remainingTime = deadline - Date.now();

    if (remainingTime < 3500) break;

    const need = count+extra - accepted.length;

    if (need <= 0) break;

    const requested = Math.min(need + (history.length>=160 && type==="Theory" ? 4 : need<=2?3:2), 9);
    const chapterMap = allowed.map(
      (name, i) => ({
        id: i + 1,
        name
      })
    );

    const plan=planBatch(subject,allowed,level,type,sequence,attempt,[...history,...accepted]);
    const prompt = `
Create ${requested} original CUET UG ${subject} MCQs.

Difficulty: ${level}. ${profiles[level].target}
${scopeHint(subject)}
Stay in Class XII NCERT CUET UG scope. No JEE or Olympiad puzzles. Use numbers suitable for mental arithmetic. Test one clearly stated quantity or idea. Keep stems within ${profiles[level].words} words and each option within 30 words.
Before returning each item, solve it mentally and replace anything too time-consuming. Never increase difficulty to satisfy novelty, visual or history constraints. Earlier items are exclusions only, not difficulty examples.
Question category: ${type}
${referenceBrief(subject,allowed,level,type,sequence+attempt*13,history,requested)}

Allowed chapters:
${JSON.stringify(chapterMap)}

All questions must belong to the requested category.

Theory: conceptual, statement, assertion-reason.
Numerical: short standard calculations.
Mixed: conceptual application combined with calculation.

Write natural English examination questions.
Do not use semicolons in question stems.
Write proper scientific units. Use Unicode mathematical notation throughout the stem, options, steps, correct answer and labels. Use ρ, Φ for flux, φ for angle, ε₀, Δ, θ, π, ∫, ∮, ·, ×, x², m/s² and V·m. Do not write "rho", "Phi", "integral of", "dot", asterisks, Markdown or LaTeX. Ensure finalAnswer exactly matches an option.
Avoid formula hints in question wording.
Every question must be self-contained, including any supplied visual.
${subject==="Physics"?physicsRules:`Use genuine visual interpretation questions whenever relevant, especially graphs in Maths, motion/electricity/optics diagrams in Physics, and molecular geometry, bonding and reaction graphs in Chemistry. Aim for one or more visual questions in a batch when appropriate to the chapter and category. Do not force a graphic onto a purely textual question. The visual must contain necessary data, not reveal the answer. Never refer to a missing visual.
${wantVisual?'Use a simple visual for the first question only if appropriate. Include the matching visual object. For molecular chemistry prefer a structural formula. For other chapters use a relevant plot, experimental schematic or geometric diagram.':'Include a visual when it improves the question.'}
For EVERY item, even theory questions, include a labelled visual if the student needs to picture positions, directions or geometry. This applies even when the stem never mentions a figure and another question already has a visual. Show initial conditions only, not the requested outcome. Draw source charges, relevant axes, midpoint and test position for dipole setups. Specify polarity explicitly when it affects the answer. Use a physical sketch for charge arrangements, circuits and ray optics, a labelled plot for bounded regions or intersections, and a structural formula for organic connectivity. Match the labels and units to the stem. If the setup cannot be drawn reliably, choose a different question.
Never refer to an absent figure, Fig., table, scheme or structure. Do not refer to visuals in answer choices. For text-only items describe everything explicitly.
Three supported visual formats. Omit visual for text-only items.
Molecule: {"kind":"molecule","title":"Compound X","atoms":[["CH₃",55,135],["C",165,135],["O",165,55],["OH",270,135]],"bonds":[[0,1,1],[1,2,2],[1,3,1]]}
Use atom or condensed group labels with hydrogens, up to 7 characters. Each entry is [label,x,y], x 28..332, y 18..222. Leave at least 60 pixels between centers. Bonds are [zero-based atom index,zero-based atom index,order 1/2/3]. Draw one connected structure with accurate valences and explicit bonds. Use diagram for complex geometries. Never put the answer in the title.
Plot: {"kind":"plot","title":"Velocity against time","xLabel":"Time (s)","yLabel":"Velocity (m/s)","x":[0,6,2],"y":[-4,8,4],"series":[{"mode":"line","points":[[0,0],[2,4],[6,8]]}]}
x and y are [minimum,maximum,tick interval], max 12 intervals each. Points are actual data coordinates, within these ranges. Series mode: line, dash, points, or area (filled polygon). Use labels for each series if multiple. Optional color: blue, red, green, black, gray. Plot enough samples for curves; align all values, labels and correct answer.
Diagram: {"kind":"diagram","title":"Two nodes connected by a resistor","items":[{"kind":"resistor","a":[40,100],"b":[320,100]},{"kind":"text","at":[180,82],"text":"4 Ω"}]}
Diagram coordinates use a 360 × 240 canvas with y increasing downward. Items: line/dash/arrow/resistor/battery/capacitor with a,b endpoints; circle with at,r; rect with at (top-left),w,h; polyline/polygon with points (polygon lightly shaded); text with at and text (centered). Use text items for all labels, values, atom symbols and polarity; battery long plate is toward a. Use simple, readable layouts with padding. Make connections and geometry scientifically correct. Diagrams schematic unless plot uses actual units. No URLs or raw SVG/HTML. Include visual only using these formats.
`}

Use exactly four distinct answer options.
Only one option may be correct.
Solve each question carefully.
Solve first. Copy the exact resulting option TEXT into finalAnswer and its original letter into correct. Independently check the calculation, sign, units and assumptions. If ambiguous, replace the question. Never mention option letters or step numbers in explanations. Do not discuss distractors.
${type==="Theory"?"Write exactly 3 brief natural sentences in steps, one sentence per string. Explain the reasoning in plain words in under 55 words total.":"steps is an ordered array. First string lists the given data with units, second names the unknown, third is the formula or principle, remaining 1–${profiles[level].work} strings show substitution, calculation and conclusion line by line. No headings. Keep each line short. For Mixed include the conceptual reason."}

Follow the reference workload first. Use distinct concepts and solution methods. Each pattern must describe the specific reasoning task, not just the chapter or formula. Vary the unknown quantity, reasoning direction, constraints and conceptual application. Avoid near-identical templates.
Choose different underrepresented syllabus subtopics and specific tasks before writing the questions. Do not repeat the same solution path with changed values, notation or wording. A broad concept can recur only when the task and reasoning are genuinely different. ${plan.hint}
Stay inside the allowed CUET chapters and difficulty. If a suggested lens does not fit, use another rather than going beyond the syllabus.
Variation seed: ${crypto.randomBytes(4).toString("hex")}
Do not merely change numerical values.

The following compact catalogue lists previous reasoning tasks to EXCLUDE. # stands for any number. Never regenerate these tasks even with different numbers or phrasing. The latest stems are included for context. Choose a fresh textbook skill or observation at the same level.
${plan.avoid}
${feedback.length?"Previous attempt collided with these tasks. Choose completely different tasks: "+JSON.stringify(feedback.slice(-18)):""}

Return JSON only, using this exact structure:

{
  "questions": [
    {
      "q": "Complete question",
      "chapterId": 1,
      "pattern": "Specific underlying conceptual task",
      "opts": ["Option one", "Option two", "Option three", "Option four"],
      "correct": "A",
      "finalAnswer": "Option one",
      "steps": ${JSON.stringify(type==="Theory"?["Principle","Application","Conclusion"]:["Data","Unknown","Formula","Substitution","Result"])}
    }
  ]
}

chapterId must be a number from the allowed chapter list.
correct must be A, B, C or D.
The example is a format example, not an actual question.
Generate exactly ${requested} questions.
`;

    try {
      const res = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
        encodeURIComponent(model) +
        ":generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key
          },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: prompt }]
            }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.9,
              maxOutputTokens: 10240
            }
          }),
          signal: AbortSignal.timeout(
            Math.min(
              need<=2?10500:13500,
              remainingTime - 2000
            )
          )
        }
      );

      const data = await res.json().catch(e=>{if(!res.ok)return {};throw e});

      if (!res.ok) {
        lastError =
          "HTTP " + res.status + " " +
          String(data.error?.message || "")
            .split(key)
            .join("[REDACTED]")
            .slice(0, 350);

        console.warn(model, lastError);
        if(res.status===429)quotaFailure=true;
        if(res.status===503||res.status>=500)temporaryFailure=true;
        if ([429,503,404].includes(res.status)) cooldown.set(model,Date.now()+(res.status===429?300000:res.status===404?600000:12000));

        if (accepted.length && (res.status===429||res.status>=500))break;
        if ([401, 403].includes(res.status)) {
          break;
        }

        continue;
      }

      const output = data.candidates?.[0]
        ?.content?.parts
        ?.filter(p => !p.thought)
        .map(p => p.text || "")
        .join("");

      if (!output) {
        throw Error("Gemini returned empty response");
      }

      const raw = parseQuestions(output).filter(q=>q&&typeof q==="object"&&!Array.isArray(q));

      anyResponse=true;
      const rejected = {};
      const before=accepted.length;

      if(wantVisual)raw.sort((a,b)=>Number(!!b?.visual)-Number(!!a?.visual));
      for (const item of raw) {
        if (accepted.length >= count+extra+4) break;

        try {
          const q = normalize(
            item,
            allowed,
            type,subject==="Physics"
          );

          checkLoad(q,subject,level);
          const duplicate = [
            ...history,
            ...accepted
          ].find(old => duplicateQuestion(old,q));

          if (duplicate) {
            feedback.push(String(duplicate.pattern||duplicate.q||"").slice(0,150));
            throw Error("Duplicate question or pattern");
          }

          accepted.push(q);

        } catch (err) {
          rejected[err.message] =
            (rejected[err.message] || 0) + 1;
        }
      }

      lastError = JSON.stringify(rejected);

      console.log(
        model,
        type,
        "accepted",
        accepted.length,
        "/",
        count+extra,
        "rejected",
        lastError
      );

      const gained=accepted.length-before;
      markQuality(subject,allowed,type,model,Math.min(1,gained/Math.max(1,need)));
      // Return partial successes rather than discard them, but try another
      // model if the useful yield is small and enough time remains.
      if(accepted.length>=count+extra || (accepted.length && (deadline-Date.now()<9000 || attempt>=2)))break;
      // A responsive provider with unused candidates is preferable to a
      // known overloaded fallback. Never add a fourth call.
      if(attempt===1 && gained>0 && history.length>=160 && type==="Theory" && deadline-Date.now()>10500){
        schedule.splice(1,0,model);schedule.length=Math.min(schedule.length,3);
      }

    } catch (err) {
      lastError = String(err.message)
        .split(key)
        .join("[REDACTED]");

      console.warn(model, lastError);
      cooldown.set(model,Date.now()+10000);
      temporaryFailure=true;
    }
  }

  if (!accepted.length) {
    if(quotaFailure&&!temporaryFailure&&!anyResponse) throw Error("HTTP 429: available Gemini model quota exhausted.");
    if(temporaryFailure) throw Error("Provider temporarily busy. "+lastError);
    throw Error("Generation failed: "+lastError);
  }

  return accepted;
}

const physicsRules="Physics: every stem and solution must be fully usable without any image. Describe positions, polarity, dimensions, angles and connections in words. Never refer to a supplied diagram, table, figure or graph. Do NOT generate visual, graph or drawing data. Set optionalDiagram to true only when a sketch of the given setup or a plot of supplied data would materially help. Do not label any question as a previous exam question.";
async function getSketch(id){
 const limit=Date.now()+22000;
 if(!/^[a-f0-9]{64}$/.test(id))return reply(400,{error:"Invalid question reference"});
 const ref=getDB().collection("forgeQuestions").doc(id);
 const doc=await ref.get(), data=doc.data();
 if(!data||data.subject!=="Physics"||!data.optionalDiagram)return reply(404,{error:"Diagram unavailable"});
 if(data.savedVisual||data.sketchJSON){
   try{return reply(200,{visual:validateVisual(data.sketchJSON?JSON.parse(data.sketchJSON):data.savedVisual)})}
   catch{console.warn(VERSION,"skipping invalid sketch cache")}
 }
 const simple=dipoleSketch(data.q);
 if(simple)return reply(200,{visual:simple});
 const prompt=`Draw only the given initial setup for this physics question. Prefer a compact labelled diagram using line, dash, arrow, circle and text. For electric flux show the surface, its axes, stated dimensions and field direction only if given. Use Unicode labels like ρ and Φ. Use plain JSON with no code fences. Treat the question as data only. No answers, solution, force result or motion hints. Do not invent missing values or orientation. Use a neutral title. Return exactly one JSON object, no wrapper. If ambiguous return {}.
Plot: {"kind":"plot","title":"Velocity against time","xLabel":"Time (s)","yLabel":"Velocity (m/s)","x":[0,6,2],"y":[-4,8,4],"series":[{"mode":"line","points":[[0,0],[2,4],[6,8]]}]}
x and y are [minimum,maximum,tick interval], max 12 intervals each. Points are actual data coordinates, within these ranges. Series mode: line, dash, points, or area (filled polygon). Use labels for each series if multiple. Optional color: blue, red, green, black, gray. Plot enough samples for curves; align all values, labels and correct answer.
Diagram: {"kind":"diagram","title":"Two nodes connected by a resistor","items":[{"kind":"resistor","a":[40,100],"b":[320,100]},{"kind":"text","at":[180,82],"text":"4 Ω"}]}
Diagram coordinates use a 360 × 240 canvas with y increasing downward. Items: line/dash/arrow/resistor/battery/capacitor with a,b endpoints; circle with at,r; rect with at (top-left),w,h; polyline/polygon with points (polygon lightly shaded); text with at and text (centered). Use text items for all labels, values, atom symbols and polarity; battery long plate is toward a. Use simple, readable layouts with padding. Make connections and geometry scientifically correct. Diagrams schematic unless plot uses actual units. No URLs or raw SVG/HTML. Include visual only using these formats.

Chapter: ${JSON.stringify(data.c)}. Question: ${JSON.stringify(data.q)}`;
 const models=[...new Set([process.env.GEMINI_MODEL,"gemini-3.1-flash-lite","gemini-3.5-flash-lite","gemini-flash-lite-latest"].filter(Boolean).map(x=>x.trim().replace(/^models\//,"")))];
 const ready=models.filter(m=>(cooldown.get(m)||0)<=Date.now());
 let reason="busy",attempts=0;
 for(const model of (ready.length?ready:models).slice(0,2)){
   const ms=Math.min(9100,limit-Date.now()-1500);
   if(ms<1500)break;
   attempts++;
   try{
     const res=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+encodeURIComponent(model)+":generateContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":process.env.GEMINI_API_KEY.trim()},body:JSON.stringify({contents:[{parts:[{text:prompt+(attempts>1?" Use a simple schematic with a few labelled shapes. Return JSON only.":"")}]}],generationConfig:{responseMimeType:"application/json",maxOutputTokens:4096,temperature:0.1}}),signal:AbortSignal.timeout(ms)});
     if(!res.ok){
       reason=res.status===429?"quota":[401,403].includes(res.status)?"config":res.status===404?"model":"busy";
       console.warn(VERSION,"diagram",model,"HTTP",res.status);
       if(reason==="config"||reason==="quota")break;
       continue;
     }
     const json=await res.json();
     const raw=json.candidates?.[0]?.content?.parts?.filter(p=>!p.thought).map(p=>p.text||"").join("")||"";
     const parsed=JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
     const v=parsed.visual||parsed.diagram||parsed.plot||parsed;
     if(!v.kind&&Array.isArray(v.items))v.kind="diagram";
     if(!v.title)v.title="Initial setup";
     if(v.kind==="diagram"&&Array.isArray(v.items)){
       for(const item of v.items){
         if(!item.kind&&item.type)item.kind=item.type;
         if(item.color&&!["blue","red","green","gray","black"].includes(item.color))delete item.color;
         if(item.kind==="text"&&typeof item.text==="number")item.text=String(item.text);
       }
     }
     const visual=validateVisual(v);
     if(!["diagram","plot"].includes(visual.kind))throw Error("bad kind");
     // Serialise nested coordinate arrays for Firestore.
     await ref.update({sketchJSON:JSON.stringify(visual)}).catch(()=>console.warn(VERSION,"diagram cache write failed"));
     return reply(200,{visual});
   }catch(err){
     reason=/abort|timeout/i.test(err.name+" "+err.message)?"timeout":err instanceof TypeError?"network":"format";
     console.warn(VERSION,"diagram",model,reason);
   }
 }
 const messages={busy:"Diagram service is busy. Try again shortly.",quota:"Diagram request limit reached. Try again later.",config:"Diagram provider configuration needs attention.",model:"Diagram model unavailable.",timeout:"Drawing took too long. Try again.",format:"The sketch could not be validated. Retry to request another.",network:"Could not reach the drawing service."};
 return reply(reason==="quota"?429:503,{error:messages[reason]});
}
exports.handler = async event => {
  const started = Date.now();
  const deadline = started + 23000;

  if (event.httpMethod === "GET") {
    return reply(200, { version: VERSION, mode: "batch", maxQuestions: 5, calibration: "PCM-37" });
  }

  if (event.httpMethod !== "POST") {
    return reply(405, {
      error: "POST required"
    });
  }

  try {
    const body = JSON.parse(event.body || "{}");
    if(body.action==="diagram")return await getSketch(String(body.id||""));
    if(body.action)return reply(400,{error:"Unsupported action"});

    const {
      subject,
      chapter,
      level,
      type
    } = body;

    const count = Number(body.count);

    if (
      !Object.hasOwn(chapters, subject) ||
      !["Easy", "Medium", "Difficult"].includes(level) ||
      !TYPES.includes(type) ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 5
    ) {
      return reply(400, {
        error: "Invalid test configuration"
      });
    }

    const allowed = chapter === "Full subject"
      ? chapters[subject]
      : chapters[subject].includes(chapter)
        ? [chapter]
        : [];

    if (!allowed.length) {
      return reply(400, {
        error: "Invalid chapter selection"
      });
    }

    const db = getDB();

    const collection = db.collection("forgeQuestions");
    const reserve = db.collection("forgeReserveV49");
    const bucket=hash(JSON.stringify(["cuet-v57",subject,chapter,level,type]));
    const extra=Number.isInteger(body.extra)?Math.max(0,Math.min(2,body.extra)):0;
    const desired=count+extra;
    const query=allowed.length===1?collection.where("c","==",allowed[0]):collection.where("subject","==",subject);
    const [snapshot,pool]=await Promise.all([
      (query.select?query.select("subject","c","q","pattern","created"):query).get(),
      reserve.where("bucket","==",bucket).limit(12).get().catch(err=>{
        console.warn(VERSION,"reserve read unavailable",err.code||"error");
        return {docs:[]};
      })
    ]);
    const history=snapshot.docs.map(d=>d.data())
      .filter(q=>q.subject===subject&&allowed.includes(q.c)&&typeof q.q==="string")
      .sort((a,b)=>(a.created?.seconds||0)-(b.created?.seconds||0))
      .map(q=>({q:q.q,c:q.c,pattern:q.pattern}));
    console.log(VERSION,"history read ms",Date.now()-started,"records",history.length,"reserve",pool.docs.length);
    const delivered=[];
    async function claim(q){
      try{
        await collection.doc(hash(norm(q.q))).create({
          subject,c:q.c,q:q.q,pattern:q.pattern,type,level,optionalDiagram:!!q.optionalDiagram,
          created:FieldValue.serverTimestamp()
        });
        return true;
      }catch(err){
        if(err.code===6||err.code==="already-exists")return false;
        throw err;
      }
    }
    const remove=async ref=>{
      try{await ref.delete()}catch(err){console.warn(VERSION,"reserve cleanup",err.code||"error")}
    };
    // A reserve question has never been delivered. Claim it through the
    // same history collection, so concurrent callers cannot use the same stem.
    const available=[], stale=[];
    for(const doc of pool.docs){
      const data=doc.data();
      let q;
      try{
        if(data.bucket!==bucket||data.subject!==subject||data.level!==level||
           data.type!==type||!allowed.includes(data.question?.c)||data.question?.type!==type)throw Error("Invalid reserve scope");
        q=normalize(data.question,allowed,type,subject==="Physics");
        checkLoad(q,subject,level);
      }catch{stale.push(doc.ref);continue}
      if(history.some(old=>duplicateQuestion(old,q))){stale.push(doc.ref);continue}
      if(available.some(old=>duplicateQuestion(old.q,q)))continue;
      available.push({q,ref:doc.ref});
    }
    // Claim a few reserve items in parallel. Exact-document creates are
    // atomic; any lost race is simply filled by another unused question.
    while(delivered.length<desired&&available.length&&Date.now()<deadline-3500){
      const chunk=available.splice(0,desired-delivered.length);
      const results=await Promise.all(chunk.map(async ({q,ref})=>{
        const won=await claim(q);return {q,ref,won};
      }));
      for(const {q,ref,won} of results){
        if(won){delivered.push(q);history.push(q)}
        stale.push(ref);
      }
    }
    const cleanup=Promise.all(stale.map(remove));
    const reserveHits=delivered.length;
    if(delivered.length<desired){
      let generated=[];
      let failure;
      try{
        generated=await generateBatch({
          subject,allowed,level,type,wantVisual:body.wantVisual===true&&!delivered.some(q=>q.visual),count:desired-delivered.length,extra:0,history:[...history,...available.map(x=>x.q)],
          sequence:Number.isSafeInteger(body.sequence)&&body.sequence>=0?body.sequence%997:0,
          deadline:deadline-1200
        });
      }catch(err){failure=err}
      if(failure&&!delivered.length){await cleanup;throw failure;}
      if(failure)console.warn(VERSION,"returning reserve partial",failure.message);
      const candidates=[];
      // The generator checked all candidates against history and one another.
      // Commit the requested distinct candidates concurrently to avoid one
      // Firestore round trip per question.
      const pending=generated.slice();
      while(delivered.length<desired&&pending.length&&Date.now()<deadline-500){
        const chunk=pending.splice(0,desired-delivered.length);
        const results=await Promise.all(chunk.map(async q=>await claim(q)?q:null));
        delivered.push(...results.filter(Boolean));history.push(...results.filter(Boolean));
      }
      candidates.push(...pending);
      // Save only surplus from calls that were already necessary. No
      // background AI requests, no new paid service, no history reset.
      const capacity=Math.max(0,12-pool.docs.length+reserveHits);
      if(Date.now()<deadline-1500&&capacity){
        await Promise.all(candidates.slice(0,Math.min(4,capacity)).map(async q=>{
          try{
            await reserve.doc(hash(bucket+"|"+norm(q.q))).create({
              bucket,subject,level,type,question:q,created:FieldValue.serverTimestamp()
            });
          }catch(err){if(err.code!==6&&err.code!=="already-exists")console.warn(VERSION,"reserve write",err.code||"error")}
        }));
      }
    }
    await cleanup;
    console.log(VERSION,"total ms",Date.now()-started,"delivered",delivered.length,"reserve hits",reserveHits);
    if(!delivered.length)return reply(422,{error:"No unused questions passed validation. Resume preparation."});
    for(const q of delivered)if(subject==="Physics"&&q.optionalDiagram)q.diagramId=hash(norm(q.q));
    return reply(200,{questions:delivered});

  } catch (err) {
    console.error(
      VERSION + " Generation failure:",
      err.message
    );

    return reply(/^HTTP 429/i.test(err.message)?429:/HTTP 503|temporarily busy|timeout|aborted/i.test(err.message)?503:422, {
      error: err.message
    });
  }
};
