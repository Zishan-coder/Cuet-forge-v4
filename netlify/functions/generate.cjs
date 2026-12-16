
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

const VERSION = "forge-batch-20261216-r1";
const optionKey = s => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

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

  if (q.graph) {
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

  for (const model of models) {
    const remainingTime = deadline - Date.now();

    if (remainingTime < 3500) break;

    const need = count - accepted.length;

    if (need <= 0) break;

    const chapterMap = allowed.map(
      (name, i) => ({
        id: i + 1,
        name
      })
    );

    const prompt = `
Create ${need} original CUET UG ${subject} MCQs.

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
Every question must be self-contained.
Do not refer to missing diagrams.

Use exactly four distinct answer options.
Only one option may be correct.
Solve each question carefully.
Provide at least five useful solution steps.
Explain why the other options are wrong.

Use distinct concepts and solution methods.
Do not merely change numerical values.

Avoid these previous questions and patterns:
${JSON.stringify(
  [...history, ...accepted]
    .slice(-100)
    .map(q => ({
      q: q.q,
      pattern: q.pattern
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
Generate exactly ${need} questions.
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
              18000,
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
        if (accepted.length >= count) break;

        try {
          const q = normalize(
            item,
            allowed,
            type
          );

          const duplicate = [
            ...history,
            ...accepted
          ].some(old =>
            similar(old.q, q.q) ||
            similar(old.pattern, q.pattern)
          );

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
        count,
        "rejected",
        lastError
      );

      if (accepted.length >= count) break;

    } catch (err) {
      lastError = String(err.message)
        .split(key)
        .join("[REDACTED]");

      console.warn(model, lastError);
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
  const deadline = Date.now() + 25000;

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

    const snapshot = await db
      .collection("forgeQuestions")
      .where("subject", "==", subject)
      .get();

    const history = snapshot.docs
      .map(d => d.data())
      .filter(q => allowed.includes(q.c))
      .map(q => ({
        q: q.q,
        pattern: q.pattern
      }));

    const questions = await generateBatch({
      subject,
      allowed,
      level,
      type,
      count,
      history,
      deadline
    });

    const batch = db.batch();

    for (const q of questions) {
      const id = hash(norm(q.q));

      batch.create(
        db.collection("forgeQuestions").doc(id),
        {
          subject,
          c: q.c,
          q: q.q,
          pattern: q.pattern,
          created: FieldValue.serverTimestamp()
        }
      );
    }

    await batch.commit();

    return reply(200, {
      questions
    });

  } catch (err) {
    console.error(
      VERSION + " Generation failure:",
      err.message
    );

    return reply(422, {
      error: err.message
    });
  }
};
