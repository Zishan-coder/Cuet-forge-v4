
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

const VERSION = "forge-batch-v47-r1";
const optionKey = s => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

const cooldown = new Map();
let lastGoodModel = null;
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

function similar(a, b) {
  const x = norm(a);
  const y = norm(b);

  if (!x || !y) return false;
  if (x === y) return true;

  const A = new Set(
    x.split(" ").filter(t => t.length > 2)
  );

  const B = new Set(
    y.split(" ").filter(t => t.length > 2)
  );

  let common = 0;

  for (const t of A) {
    if (B.has(t)) common++;
  }

  return common /
    Math.max(1, A.size + B.size - common) >= 0.72;
}

// A broad conceptual label alone is not proof of an identical task.
function duplicateQuestion(old, q) {
  if (old.c && old.c !== q.c) return false;
  if (similar(old.q, q.q)) return true;
  const a = norm(old.pattern), b = norm(q.pattern);
  if (!a || !b) return false;
  // Require a specific shared task label plus stem overlap for short labels.
  const words = a.split(" ").filter(w => w.length > 2);
  if (a === b && words.length >= 5) return true;
  if (a === b || similar(a,b)) {
    const A = new Set(norm(old.q).split(" ").filter(w=>w.length>2));
    const B = new Set(norm(q.q).split(" ").filter(w=>w.length>2));
    let common=0; for (const w of A) if(B.has(w)) common++;
    return common / Math.max(1,A.size+B.size-common) >= 0.50;
  }
  return false;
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
    const first = s.indexOf("[");
    const last = s.lastIndexOf("]");

    if (first < 0 || last < first) {
      throw Error("Gemini returned incomplete JSON");
    }

    data = JSON.parse(
      s.slice(first, last + 1)
    );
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
function validateVisual(v) {
  const bad = () => { throw Error("Invalid question visual"); };
  const label = (s,n=60) => typeof s === "string" && s.trim().length>0 && s.length<=n;
  const num = n => typeof n==="number" && Number.isFinite(n) && Math.abs(n)<=1e12;
  const point = (p,x0,x1,y0,y1) => Array.isArray(p) && p.length===2 && p.every(num) && p[0]>=x0 && p[0]<=x1 && p[1]>=y0 && p[1]<=y1;
  const palette = ["blue","red","green","black","gray"];
  const color = c => c===undefined || palette.includes(c);
  if (!v || !label(v.title,100)) bad();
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

function normalize(q, allowed, type) {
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

  if (
    steps.length < 3 ||
    steps.join(" ").length < 80
  ) {
    throw Error("Incomplete solution");
  }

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
    q: stem,
    c: chapter,
    type,
    pattern,
    opts,
    correct,
    steps
  };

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

async function generateBatch({
  subject,
  allowed,
  level,
  type,
  count,
  history,
  extra=0, sequence=0,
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

  const approaches=["interpret data and infer a hidden quantity","compare two conditions or reverse a standard task","combine two distinct principles in an application","test limits, units and physical consistency","analyze a measurement or experimental observation","reason from a constraint or counterexample"];
  const ready = models.filter(m => (cooldown.get(m)||0) <= Date.now());
  if (ready.includes(lastGoodModel)) { ready.splice(ready.indexOf(lastGoodModel),1); ready.unshift(lastGoodModel); }
  // Cooldowns are best-effort and local to a warm function instance.
  const candidates=ready.length ? ready : models.filter(m=>(cooldown.get(m)||0)-Date.now()<30000).sort((a,b)=>cooldown.get(a)-cooldown.get(b)).slice(0,1);
  if(!candidates.length) throw Error("Provider temporarily busy. Retry shortly.");
  let attempt=0;
  for (const model of candidates.slice(0,3)) {
    attempt++;
    const remainingTime = deadline - Date.now();

    if (remainingTime < 3500) break;

    const need = count - accepted.length;

    if (need <= 0) break;

    const requested = Math.min(need + extra + (need<=2?2:1), 8);
    const chapterMap = allowed.map(
      (name, i) => ({
        id: i + 1,
        name
      })
    );

    const prompt = `
Create ${requested} original CUET UG ${subject} MCQs.

Difficulty: ${level}
Question category: ${type}

Allowed chapters:
${JSON.stringify(chapterMap)}

All questions must belong to the requested category.

Theory: conceptual, statement, assertion-reason.
Numerical: calculations requiring actual reasoning.
Mixed: conceptual application combined with calculation.

Write natural English examination questions.
Do not use semicolons in question stems.
Write proper scientific units.
Avoid formula hints in question wording.
Every question must be self-contained, including any supplied visual.
Use genuine visual interpretation questions whenever relevant, especially graphs in Maths, motion/electricity/optics diagrams in Physics, and molecular geometry, bonding and reaction graphs in Chemistry. Aim for one or more visual questions in a batch when appropriate to the chapter and category. Do not force a graphic onto a purely textual question. The visual must contain necessary data, not reveal the answer. Never refer to a missing visual.
Optional "visual" field, omitted for text questions. Two supported formats:
Plot: {"kind":"plot","title":"Velocity against time","xLabel":"Time (s)","yLabel":"Velocity (m/s)","x":[0,6,2],"y":[-4,8,4],"series":[{"mode":"line","points":[[0,0],[2,4],[6,8]]}]}
x and y are [minimum,maximum,tick interval], max 12 intervals each. Points are actual data coordinates, within these ranges. Series mode: line, dash, points, or area (filled polygon). Use labels for each series if multiple. Optional color: blue, red, green, black, gray. Plot enough samples for curves; align all values, labels and correct answer.
Diagram: {"kind":"diagram","title":"Two nodes connected by a resistor","items":[{"kind":"resistor","a":[40,100],"b":[320,100]},{"kind":"text","at":[180,82],"text":"4 Ω"}]}
Diagram coordinates use a 360 × 240 canvas with y increasing downward. Items: line/dash/arrow/resistor/battery/capacitor with a,b endpoints; circle with at,r; rect with at (top-left),w,h; polyline/polygon with points (polygon lightly shaded); text with at and text (centered). Use text items for all labels, values, atom symbols and polarity; battery long plate is toward a. Use simple, readable layouts with padding. Make connections and geometry scientifically correct. Diagrams schematic unless plot uses actual units. No URLs or raw SVG/HTML. Include visual only using these formats.

Use exactly four distinct answer options.
Only one option may be correct.
Solve each question carefully.
Provide at least five useful solution steps.
Explain why the other options are wrong.

Use distinct concepts and solution methods. Each pattern must describe the specific reasoning task, not just the chapter or formula. Vary the unknown quantity, reasoning direction, constraints and conceptual application. Avoid near-identical templates.
Favor this reasoning style when appropriate to the category, varying the actual task within the batch: ${approaches[(sequence+attempt-1)%approaches.length]}.
Variation seed: ${crypto.randomBytes(4).toString("hex")}
Do not merely change numerical values.

Avoid these previous questions and patterns:
${JSON.stringify(
  [...history, ...accepted]
    .slice(-55)
    .map(q => ({
      q: q.q.slice(0,110),
      pattern: String(q.pattern||"").slice(0,90)
    }))
)}

Return JSON only, using this exact structure:

{
  "questions": [
    {
      "q": "Complete question",
      "chapterId": 1,
      "pattern": "Specific underlying conceptual task",
      "opts": ["Option one", "Option two", "Option three", "Option four"],
      "correct": "A",
      "steps": [
        "Explain the principle",
        "Explain the method",
        "Apply the given information",
        "Derive the answer",
        "Explain the incorrect alternatives"
      ]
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
              temperature: 0.65,
              maxOutputTokens: 8192
            }
          }),
          signal: AbortSignal.timeout(
            Math.min(
              need<=2?10000:14500,
              remainingTime - 2000
            )
          )
        }
      );

      const data = await res.json();

      if (!res.ok) {
        lastError =
          "HTTP " + res.status + " " +
          String(data.error?.message || "")
            .split(key)
            .join("[REDACTED]")
            .slice(0, 350);

        console.warn(model, lastError);
        if ([429,503,404].includes(res.status)) cooldown.set(model,Date.now()+(res.status===429?300000:res.status===404?600000:12000));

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

      const raw = parseQuestions(output);

      const rejected = {};

      for (const item of raw) {
        if (accepted.length >= count+extra) break;

        try {
          const q = normalize(
            item,
            allowed,
            type
          );

          const duplicate = [
            ...history,
            ...accepted
          ].some(old => duplicateQuestion(old,q));

          if (duplicate) {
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

      // Return useful partial results now; the client retains them and requests the remainder.
      if (accepted.length) { lastGoodModel=model; break; }

    } catch (err) {
      lastError = String(err.message)
        .split(key)
        .join("[REDACTED]");

      console.warn(model, lastError);
      cooldown.set(model,Date.now()+10000);
      if(lastGoodModel===model) lastGoodModel=null;
    }
  }

  if (!accepted.length) {
    throw Error(
      "Generation failed: " + lastError
    );
  }

  return accepted;
}

exports.handler = async event => {
  const started = Date.now();
  const deadline = started + 23000;

  if (event.httpMethod === "GET") {
    return reply(200, { version: VERSION, mode: "batch", maxQuestions: 5 });
  }

  if (event.httpMethod !== "POST") {
    return reply(405, {
      error: "POST required"
    });
  }

  try {
    const body = JSON.parse(event.body || "{}");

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
    const snapshot = await (allowed.length === 1
      ? collection.where("c", "==", allowed[0])
      : collection.where("subject", "==", subject)).get();

    const history = snapshot.docs
      .map(d => d.data())
      .filter(q => q.subject === subject && allowed.includes(q.c))
      .sort((a,b)=>(a.created?.seconds||0)-(b.created?.seconds||0))
      .map(q => ({
        q: q.q,
        c: q.c,
        pattern: q.pattern
      }));

    console.log(VERSION,"history read ms",Date.now()-started,"records",history.length);
    const questions = await generateBatch({
      subject,
      allowed,
      level,
      type,
      count,
      history,
      extra:Number.isInteger(body.extra)?Math.max(0,Math.min(2,body.extra)):0,
      sequence:Number.isSafeInteger(body.sequence)&&body.sequence>=0?body.sequence%6:0,
      deadline
    });

    const saved = await Promise.all(questions.map(async q => {
      try {
        await db.collection("forgeQuestions").doc(hash(norm(q.q))).create({
          subject, c:q.c, q:q.q, pattern:q.pattern,
          created:FieldValue.serverTimestamp()
        });
        return q;
      } catch(err) {
        if (err.code === 6 || err.code === "already-exists") return null;
        throw err;
      }
    }));
    const delivered = saved.filter(Boolean);
    console.log(VERSION,"total ms",Date.now()-started,"delivered",delivered.length);
    if (!delivered.length) return reply(422,{error:"Concurrent duplicate questions. Retry remaining batch."});
    return reply(200,{questions:delivered});

  } catch (err) {
    console.error(
      VERSION + " Generation failure:",
      err.message
    );

    return reply(/HTTP 503|temporarily busy|timeout|aborted/i.test(err.message) ? 503 : 422, {
      error: err.message
    });
  }
};
