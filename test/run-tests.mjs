/**
 * End-to-end tests for ntsc-solution-export.user.js
 *
 * Spins up a tiny mock of the NTSC portal (solution page + result APIs),
 * injects the real userscript into jsdom at document-start, then asserts:
 *
 *   1. solution page  — API capture, field mapping, dedupe, DOM fallback,
 *                       CSV/JSON schema, RFC-4180 escaping, auto-download,
 *                       manual panel export
 *   2. non-solution   — question-shaped payloads on other routes are NOT
 *                       captured (gate), console ingest hook still works
 *
 * Run:  node run-tests.mjs        (from test/)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'ntsc-solution-export.user.js'), 'utf8');

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

// Payload A — GetResultAnalysis (nested subjectData[].questionData[])
const payloadA = {
  statusCode: 200,
  message: 'success',
  data: {
    testId: 555,
    testPaperId: 777,
    examId: 98765,
    testName: 'NTSC Merit Test - 3',
    studentName: 'Aarav Sharma',
    attemptDate: '2026-11-20 10:30:00',
    rank: 42,
    result: {
      totalMarks: 9,
      totalSubjectMarks: 24,
      subjectData: [
        {
          subjectName: 'Mental Ability',
          totalMarks: 6, totalSubjectMarks: 12,
          totalCorrect: 2, totalIncorrect: 1, totalUnattempted: 1,
          questionData: [
            {
              id: 101, questionNo: 1, questionType: 'MCQ',
              questionText: 'Find the odd one out: <b>"Apple"</b>, Mango, Potato, Banana',
              options: [
                { optionId: 11, optionText: 'Apple' },
                { optionId: 12, optionText: 'Mango' },
                { optionId: 13, optionText: 'Potato' },
                { optionId: 14, optionText: 'Banana' }
              ],
              correctOptionId: 13, givenAnswer: 14,
              marksObtained: 0, maxMarks: 3,
              explanation: 'Potato is a vegetable; the rest are fruits.',
              status: 'Incorrect'
            },
            {
              id: 102, questionNo: 2, questionType: 'MCQ',
              questionText: 'Which number is prime?',
              options: [
                { optionId: 21, optionText: '9' },
                { optionId: 22, optionText: '15' },
                { optionId: 23, optionText: '17' },
                { optionId: 24, optionText: '21' }
              ],
              correctOptionId: 23, givenAnswer: 23,
              marksObtained: 3, maxMarks: 3,
              status: 'Correct'
            },
            {
              id: 103, questionNo: 3, questionType: 'MCQ',
              questionText: 'Select the capital of India.',
              options: [
                { optionId: 31, optionText: 'Mumbai' },
                { optionId: 32, optionText: 'New Delhi' },
                { optionId: 33, optionText: 'Kolkata' },
                { optionId: 34, optionText: 'Chennai' }
              ],
              correctOptionId: 32, givenAnswer: null,
              marksObtained: 0, maxMarks: 3,
              status: 'Unattempted'
            }
          ]
        },
        {
          subjectName: 'Mathematics',
          totalMarks: 3, totalSubjectMarks: 12,
          totalCorrect: 1, totalIncorrect: 0, totalUnattempted: 0,
          questionData: [
            {
              id: 104, questionNo: 1, questionType: 'MCQ',
              questionText: 'Solve: 6 × 7 = ?',
              options: [
                { optionId: 41, optionText: '42' },
                { optionId: 42, optionText: '48' },
                { optionId: 43, optionText: '36' },
                { optionId: 44, optionText: '56' }
              ],
              correctOptionId: 41, givenAnswer: 41,
              marksObtained: 3, maxMarks: 3,
              status: 'Correct'
            }
          ]
        }
      ]
    }
  }
};

// Payload B — GetQuestionAnalysis?pageNumber=2 (different field spellings)
const payloadB = {
  statusCode: 200,
  data: {
    examId: 98765,
    testName: 'NTSC Merit Test - 3',
    subjectName: 'Science',
    questions: [
      {
        questionId: 201, questionNumber: 1,
        question: 'What is the chemical symbol for water?',
        choices: ['H2O', 'CO2', 'O2', 'NaCl'],
        rightAnswer: 'A', selectedAnswer: 'C',
        status: 'Incorrect', marks: 4
      },
      {
        questionId: 202, questionNumber: 2,
        question: 'The powerhouse of the cell is which organelle?',
        choices: ['Nucleus', 'Mitochondria', 'Ribosome', 'Golgi body'],
        rightAnswer: 'B', selectedAnswer: 'B',
        status: 'Correct', marks: 4
      },
      {
        questionId: 203, questionNumber: 3,
        question: 'What is 15 + 27?',
        answer: 42, userAnswer: 42,
        status: 'Correct', marks: 4
      }
    ]
  }
};

// Distractor — leaderboard rows are NOT questions
const payloadLeaderboard = {
  statusCode: 200,
  data: {
    leaderboardScore: [
      { studentName: 'Aarav Sharma', totalMarks: 9, ranks: 42, subjectPerformance: [] },
      { studentName: 'Isha Patel', totalMarks: 21, ranks: 1, subjectPerformance: [] }
    ]
  }
};

// Distractor — question-shaped data on a route that must NOT be captured
const payloadTrap = {
  statusCode: 200,
  data: {
    result: [
      {
        id: 1, testName: 'Trap Test',
        question: 'SHOULD NOT BE CAPTURED?',
        options: [{ optionText: 'yes' }, { optionText: 'no' }],
        rightAnswer: 'A'
      }
    ]
  }
};

/* Solution page: DOM holds two question blocks —
   one duplicates an API question (must dedupe), one exists only in the DOM. */
const solutionHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Result Analysis</title></head>
<body>
  <div class="result-analysis">
    <h2>Result Analysis</h2>
    <ul class="nav-tabs"><li class="nav-link">Score Card</li><li class="nav-link active">Solution</li></ul>
    <div class="solution-list">
      <div class="question-box">
        <div class="q-number">Q.1</div>
        <div class="question-text">Find the odd one out: &quot;Apple&quot;, Mango, Potato, Banana</div>
        <div class="option">A. Apple</div>
        <div class="option">B. Mango</div>
        <div class="option">C. Potato</div>
        <div class="option">D. Banana</div>
      </div>
      <div class="question-box">
        <div class="q-number">Q.9</div>
        <div class="question-text">Which planet is known as the Red Planet?</div>
        <div class="option">A. Venus</div>
        <div class="option correct">B. Mars</div>
        <div class="option selected">C. Jupiter</div>
        <div class="option">D. Saturn</div>
      </div>
    </div>
  </div>
  <script>
    function call(method, url, body) {
      return new Promise(function (resolve) {
        var x = new XMLHttpRequest();
        x.open(method, url);
        if (body) x.setRequestHeader('Content-Type', 'application/json');
        x.onload = function () { resolve(x.responseText); };
        x.onerror = function () { resolve(null); };
        x.send(body || null);
      });
    }
    window.addEventListener('load', function () {
      call('GET', '/exam-service/api/ExaminationHall/GetResultAnalysis/98765')
        .then(function () { return call('GET', '/exam-service/api/ExaminationHall/GetQuestionAnalysis/98765?pageNumber=2'); })
        .then(function () { return call('POST', '/exam-service/api/ExaminationHall/GetLeaderboardScore', JSON.stringify({ id: 777 })); });
    });
  </script>
</body>
</html>`;

/* Non-solution route: posts a question-shaped GetTests payload (the trap). */
const homeHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Exam Hall</title></head>
<body>
  <div class="exam-hall"><h1>Exam Hall</h1></div>
  <script>
    window.addEventListener('load', function () {
      var x = new XMLHttpRequest();
      x.open('POST', '/exam-service/api/ExaminationHall/GetTests');
      x.setRequestHeader('Content-Type', 'application/json');
      x.send('{}');
    });
  </script>
</body>
</html>`;

/* ------------------------------------------------------------------ *
 * Tiny assertion helpers
 * ------------------------------------------------------------------ */
let passed = 0;
let failed = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log('  \u2713 ' + label); }
  else { failed++; console.log('  \u2717 FAIL: ' + label); }
}
function eq(got, want, label) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  ok(same, label + (same ? '' : '  (got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want) + ')'));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = fn(); } catch (e) { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for: ' + label);
    await sleep(120);
  }
}

/** Minimal RFC-4180 CSV parser (good enough for assertions). */
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQ = false;
      } else cell += c;
      continue;
    }
    if (c === '"') { inQ = true; continue; }
    if (c === ',') { row.push(cell); cell = ''; continue; }
    if (c === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
      continue;
    }
    if (c === '\n') { row.push(cell); cell = ''; rows.push(row); row = []; continue; }
    cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function csvObjects(text) {
  const rows = parseCsv(text);
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const o = {};
    header.forEach((h, i) => { o[h] = r[i] !== undefined ? r[i] : ''; });
    return o;
  });
}

/* ------------------------------------------------------------------ *
 * Mock server
 * ------------------------------------------------------------------ */
function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const sendJson = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const sendHtml = (html) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    };

    if (u.pathname === '/result/98765') return sendHtml(solutionHtml);
    if (u.pathname === '/home') return sendHtml(homeHtml);
    if (u.pathname === '/exam-service/api/ExaminationHall/GetResultAnalysis/98765') return sendJson(payloadA);
    if (u.pathname === '/exam-service/api/ExaminationHall/GetQuestionAnalysis/98765') return sendJson(payloadB);
    if (u.pathname === '/exam-service/api/ExaminationHall/GetLeaderboardScore') return sendJson(payloadLeaderboard);
    if (u.pathname === '/exam-service/api/ExaminationHall/GetTests') return sendJson(payloadTrap);

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"statusCode":404}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** Create a jsdom page with the userscript installed before any page script.
    `extraScripts` are evaluated first (e.g. ntsc-force-result.user.js). */
async function openPage(url, extraScripts = []) {
  const downloads = [];
  const blobStore = new Map();
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String((e && e.message) || e)));

  const dom = await JSDOM.fromURL(url, {
    runScripts: 'dangerously',
    virtualConsole: vc,
    beforeParse(window) {
      // --- download shims: record instead of navigating ------------------
      window.URL.createObjectURL = function (blob) {
        const u = 'blob:jsdom/' + Math.random().toString(36).slice(2);
        blobStore.set(u, blob);
        return u;
      };
      window.URL.revokeObjectURL = function () { /* keep blobs readable */ };
      const origClick = window.HTMLAnchorElement.prototype.click;
      window.HTMLAnchorElement.prototype.click = function () {
        if (this.download) {
          const entry = { name: this.download, href: this.href, text: null, blob: null };
          downloads.push(entry);
          const blob = blobStore.get(this.href);
          entry.blob = blob;
          if (blob && typeof blob.text === 'function') {
            // note: Blob.text() decodes UTF-8 and strips the BOM (per spec),
            // so the raw bytes are checked via arrayBuffer() where needed
            blob.text().then((t) => { entry.text = t; }).catch(() => {});
          }
          return;
        }
        return origClick.call(this);
      };
      // --- install the userscript at document-start ----------------------
      for (const s of extraScripts) {
        try { window.eval(s); } catch (e) { errors.push('extra script: ' + e.message); }
      }
      window.eval(SCRIPT);
      window.__TEST_DOWNLOADS = downloads;
      window.__TEST_ERRORS = errors;
    }
  });
  return dom;
}

/* ------------------------------------------------------------------ *
 * Test 1 — solution page
 * ------------------------------------------------------------------ */
async function testSolutionPage(base) {
  console.log('\n== Test 1: solution page capture + export ==');
  const dom = await openPage(base + '/result/98765');
  const w = dom.window;
  const hook = w.__NTSC_SOLUTION_EXPORT__;
  ok(!!hook, 'console hook exposed');

  // 1. all questions captured: 4 (payload A) + 3 (payload B) + 1 (DOM only)
  await waitFor(() => hook.state().count === 8, 25000, '8 questions captured');
  const st = hook.state();
  eq(st.meta.testName, 'NTSC Merit Test - 3', 'test name harvested from payload');
  eq(st.meta.examId, '98765', 'exam id harvested');
  eq(st.counts, { correct: 4, incorrect: 3, unattempted: 1, answered: 0, unknown: 0 },
    'status counts (4 correct / 3 incorrect / 1 unattempted)');

  const qs = st.questions;
  eq(qs.map((q) => q.id).slice(0, 7),
    ['101', '102', '103', '104', '201', '202', '203'],
    'capture order follows paper order (document-order walk)');
  eq(qs.filter((q) => q.text.startsWith('Find the odd one')).length, 1,
    'DOM duplicate of an API question is merged, not re-added');
  eq(qs.filter((q) => q.source === 'dom').length, 1, 'exactly one DOM-only question');
  eq(qs.filter((q) => q.source === 'network').length, 7, 'seven network questions');

  const byId = (id) => qs.find((q) => q.id === String(id));
  eq(byId(101).correctKey, 'C', 'q101 correct answer resolved from correctOptionId → key C');
  eq(byId(101).userKey, 'D', 'q101 user answer resolved from givenAnswer → key D');
  eq(byId(101).subject, 'Mental Ability', 'subject inherited from subjectData');
  eq(byId(104).subject, 'Mathematics', 'second subject mapped');
  eq(byId(201).correctKey, 'A', 'q201 rightAnswer "A" mapped');
  eq(byId(201).userKey, 'C', 'q201 selectedAnswer "C" mapped');
  eq(byId(203).correctRaw, '42', 'numeric answer kept literally');
  eq(byId(203).userRaw, '42', 'numeric user answer kept literally');
  const domQ = qs.find((q) => q.source === 'dom');
  eq(domQ.no, '9', 'DOM question number scraped (Q.9)');
  eq(domQ.correctKey, 'B', 'DOM correct option class scraped');
  eq(domQ.userKey, 'C', 'DOM selected option class scraped');
  eq(domQ.status, 'incorrect', 'DOM verdict derived (user C ≠ correct B)');

  // 2. files -----------------------------------------------------------------
  const files = hook.buildFiles();
  ok(files.questions_csv.charCodeAt(0) === 0xFEFF, 'questions CSV starts with UTF-8 BOM');
  ok(files.answers_csv.charCodeAt(0) === 0xFEFF, 'answers CSV starts with UTF-8 BOM');
  ok(!files.questions_csv.replace(/\r\n/g, '').includes('\n'), 'questions CSV uses CRLF only');

  const qHeader = 'schema_version,test_id,test_name,exam_id,exported_at,source_url,seq,question_id,question_no,content_hash,subject,section,question_type,question_text,option_1,option_2,option_3,option_4,explanation';
  ok(files.questions_csv.replace(/^\uFEFF/, '').startsWith(qHeader), 'questions CSV header matches schema v1.0');
  const aHeader = 'schema_version,test_id,test_name,exam_id,exported_at,source_url,seq,question_id,question_no,content_hash,subject,question_type,correct_answer,user_answer,is_correct,status,marks_obtained,marks_possible,time_taken';
  ok(files.answers_csv.replace(/^\uFEFF/, '').startsWith(aHeader), 'answers CSV header matches schema v1.0');

  const qRows = csvObjects(files.questions_csv);
  const aRows = csvObjects(files.answers_csv);
  eq(qRows.length, 8, 'questions CSV has 8 rows');
  eq(aRows.length, 8, 'answers CSV has 8 rows');

  const qr = (id) => qRows.find((r) => r.question_id === String(id));
  const ar = (id) => aRows.find((r) => r.question_id === String(id));
  eq(qr(101).question_text, 'Find the odd one out: "Apple", Mango, Potato, Banana',
    'HTML stripped from question text');
  ok(files.questions_csv.includes('""Apple""'), 'quotes escaped RFC-4180 style');
  eq(qr(101).option_3, 'Potato', 'option_3 column filled in paper order');
  eq(qr(101).subject, 'Mental Ability', 'subject column present');
  ok(/^[0-9a-f]{8}$/.test(qr(101).content_hash), 'content_hash is 8-hex');
  eq(qr(101).schema_version, '1.0', 'schema_version stamped on every row');
  eq(qr(101).test_name, 'NTSC Merit Test - 3', 'test_name stamped on every row');
  eq(qr(101).exam_id, '98765', 'exam_id stamped on every row');
  eq(qr(101).source_url, base + '/result/98765', 'source_url stamped');

  eq(ar(101).correct_answer, 'C', 'answers CSV: correct answer key');
  eq(ar(101).user_answer, 'D', 'answers CSV: user answer key');
  eq(ar(101).is_correct, '0', 'answers CSV: is_correct = 0 for wrong');
  eq(ar(101).status, 'incorrect', 'answers CSV: status');
  eq(ar(101).marks_obtained, '0', 'answers CSV: marks_obtained');
  eq(ar(101).marks_possible, '3', 'answers CSV: marks_possible');
  eq(ar(102).is_correct, '1', 'is_correct = 1 for right');
  eq(ar(103).user_answer, '', 'unattempted: user_answer empty');
  eq(ar(103).is_correct, '', 'unattempted: is_correct empty');
  eq(ar(103).status, 'unattempted', 'unattempted: status');
  eq(ar(201).correct_answer, 'A', 'variant payload answers CSV');
  eq(ar(203).correct_answer, '42', 'numeric correct answer kept literal');
  eq(ar(203).marks_possible, '4', 'marks fallback to "marks" field');
  const domA = aRows.find((r) => r.subject === '' && r.question_no === '9');
  ok(!!domA && domA.question_id.startsWith('h-'), 'DOM question gets synthetic stable id');
  eq(domA.correct_answer, 'B', 'DOM answers row: correct B');
  eq(domA.user_answer, 'C', 'DOM answers row: user C');

  // JSON
  const qj = JSON.parse(files.questions_json);
  eq(qj.schema, 'ntsc-solution-export', 'JSON schema name');
  eq(qj.schema_version, '1.0', 'JSON schema version');
  eq(qj.kind, 'questions', 'JSON kind');
  eq(qj.counts.total, 8, 'JSON counts.total');
  eq(qj.counts.correct, 4, 'JSON counts.correct');
  ok(!!qj.fields.question_id && !!qj.fields.explanation, 'JSON field docs present (questions)');
  eq(qj.test.test_name, 'NTSC Merit Test - 3', 'JSON test block');
  eq(qj.test.exam_id, '98765', 'JSON exam id');
  eq(qj.items.length, 8, 'JSON items length');
  const qi = qj.items.find((i) => i.question_id === '101');
  eq(qi.options.length, 4, 'JSON options array length');
  eq(qi.options[2], { key: 'C', text: 'Potato', id: '13' }, 'JSON option object shape');
  ok(!qi.question_text.includes('<b>'), 'JSON question text has no HTML');
  eq(qi.question_no, 1, 'JSON question_no is a number');

  const aj = JSON.parse(files.answers_json);
  eq(aj.kind, 'answers', 'answers JSON kind');
  eq(aj.items.length, 8, 'answers JSON items');
  const ai = aj.items.find((i) => i.question_id === '101');
  eq(ai.correct_answer, 'C', 'answers JSON correct_answer');
  eq(ai.user_answer, 'D', 'answers JSON user_answer');
  eq(ai.is_correct, false, 'answers JSON is_correct boolean');
  const ai203 = aj.items.find((i) => i.question_id === '203');
  eq(ai203.correct_answer, '42', 'answers JSON numeric answer');
  ok(!!aj.fields.status && !!aj.fields.is_correct, 'answers JSON documents its fields');

  // 3. auto-download ---------------------------------------------------------
  const dl = w.__TEST_DOWNLOADS;
  await waitFor(() => dl.some((d) => /_questions\.csv$/.test(d.name)) &&
    dl.some((d) => /_answers\.csv$/.test(d.name)), 25000, 'auto CSV downloads');
  ok(dl.every((d) => /^ntsc_ntsc-merit-test-3_\d{8}-\d{6}_(questions|answers)\.csv$/.test(d.name)),
    'download filenames standardised: ' + dl.map((d) => d.name).join(', '));
  await waitFor(() => dl.every((d) => d.text != null), 5000, 'downloaded blobs readable');
  const autoQ = dl.find((d) => /_questions\.csv$/.test(d.name));
  ok(autoQ.text.includes(qHeader), 'downloaded CSV has the standard header');
  const bytes = new Uint8Array(await autoQ.blob.arrayBuffer());
  ok(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF,
    'downloaded CSV bytes start with UTF-8 BOM (EF BB BF)');

  // 4. manual panel export ---------------------------------------------------
  const pill = w.document.querySelector('.ntsc-ex-pill');
  ok(!!pill, 'floating pill mounted');
  pill.click();
  const panel = w.document.querySelector('.ntsc-ex-panel');
  ok(panel && !panel.hidden, 'panel opens on pill click');
  ok(panel.textContent.includes('NTSC Merit Test - 3'), 'panel shows the test name');
  ok(panel.textContent.includes('8 question'), 'panel shows question count');
  const jsonBtn = panel.querySelector('[data-fmt="q-json"]');
  ok(!!jsonBtn, 'panel has Questions.json button');
  const before = dl.length;
  jsonBtn.click();
  await waitFor(() => dl.length > before, 5000, 'manual JSON download');
  const manual = dl[dl.length - 1];
  ok(/_questions\.json$/.test(manual.name), 'manual download is a .json file: ' + manual.name);
  await waitFor(() => manual.text != null, 5000, 'manual JSON readable');
  const parsed = JSON.parse(manual.text);
  eq(parsed.items.length, 8, 'manual JSON export contains all questions');

  ok(w.__TEST_ERRORS.length === 0, 'no jsdom errors' +
    (w.__TEST_ERRORS.length ? ' (' + w.__TEST_ERRORS.join('; ') + ')' : ''));

  w.close();
}

/* ------------------------------------------------------------------ *
 * Test 2 — gate: no capture outside solution context
 * ------------------------------------------------------------------ */
async function testGate(base) {
  console.log('\n== Test 2: capture gate + console ingest hook ==');
  const dom = await openPage(base + '/home');
  const w = dom.window;
  const hook = w.__NTSC_SOLUTION_EXPORT__;
  ok(!!hook, 'hook exposed on non-solution page');

  await sleep(1500); // give the trap XHR time to land
  eq(hook.state().count, 0,
    'question-shaped GetTests payload NOT captured outside solution context');
  eq(hook.state().meta.testName, '', 'no meta leaked from the trap payload');

  // console/manual import still works
  hook.ingest({
    data: {
      questions: [{
        question: 'Manual import works?',
        choices: ['yes', 'no'],
        rightAnswer: 'A',
        selectedAnswer: 'A',
        status: 'Correct'
      }]
    }
  }, 'manual');
  eq(hook.state().count, 1, 'manual ingest via console hook works');
  eq(hook.state().questions[0].correctKey, 'A', 'manual ingest mapped correctly');
  eq(hook.state().questions[0].status, 'correct', 'manual ingest status derived');

  w.close();
}

/* ------------------------------------------------------------------ *
 * Test 3 — coexistence with the repo's other NTSC userscript
 * ------------------------------------------------------------------ */
async function testCoexistence(base) {
  console.log('\n== Test 3: coexists with ntsc-force-result.user.js ==');
  const forceScript = fs.readFileSync(path.join(__dirname, '..', 'ntsc-force-result.user.js'), 'utf8');
  const dom = await openPage(base + '/result/98765', [forceScript]);
  const w = dom.window;
  const hook = w.__NTSC_SOLUTION_EXPORT__;
  ok(!!hook, 'export hook exposed with both scripts installed');
  ok(w.XMLHttpRequest.prototype.__ntscFrHooked === true, 'force-result XHR hook installed');
  ok(w.XMLHttpRequest.prototype.__ntscExHooked === true, 'export XHR hook installed (chained)');

  await waitFor(() => hook && hook.state().count === 8, 25000, '8 questions captured alongside force-result');
  eq(hook.state().counts.correct, 4, 'answers still mapped correctly with both hooks chained');

  const dl = w.__TEST_DOWNLOADS;
  await waitFor(() => dl.some((d) => /_questions\.csv$/.test(d.name)), 25000,
    'auto-download still fires with both scripts');
  ok(true, 'auto CSV download fired: ' + dl.map((d) => d.name).join(', '));

  w.close();
}

/* ------------------------------------------------------------------ *
 * Run
 * ------------------------------------------------------------------ */
const server = await startServer();
const base = 'http://127.0.0.1:' + server.address().port;
let exitCode = 0;
try {
  await testSolutionPage(base);
  await testGate(base);
  await testCoexistence(base);
} catch (e) {
  failed++;
  console.error('\nFATAL:', (e && e.stack) || e);
  exitCode = 1;
} finally {
  server.close();
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) exitCode = 1;
process.exit(exitCode);
