// ==UserScript==
// @name         NTSC Solution Grabber — questions + correct/user answers
// @namespace    https://ntsc.narayanatalent.com/
// @version      1.0.0
// @description  On the NTSC solution / answer-review page, grabs every question (text, options, correct answer) into one standardized file and every question's correct + your answer into a second standardized file. Both export as JSON and CSV so they can be joined and analysed on any other platform (pandas, Excel, Sheets, a database…). Detects the data automatically from the page's own API; a DOM scrape fallback covers refactors. Open the grabber with the badge, Alt+G, or /#ntsc-grab.
// @author       arena
// @license      MIT
// @icon         https://ntsc.narayanatalent.com/favicon.ico
// @updateURL    https://raw.githubusercontent.com/Evo690/tamper/main/ntsc-solution-grabber.user.js
// @downloadURL  https://raw.githubusercontent.com/Evo690/tamper/main/ntsc-solution-grabber.user.js
// @match        https://ntsc.narayanatalent.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

/*
 ---------------------------------------------------------------------------
 WHAT THIS DOES
 ---------------------------------------------------------------------------
 When you open a *solution / answer-key / review* page on NTSC (the screen that
 shows each question, its options, the correct answer and the option you picked),
 this script:

   1. Captures every QUESTION  -> one standardized file
        ntsc-questions-<examId>.json   (+ .csv)
        question id, number, subject, topic, text, options A–D, correct answer,
        marks, image URLs.

   2. Captures every ANSWER    -> a second standardized file
        ntsc-answers-<examId>.json      (+ .csv)
        per question: the correct option, the option you chose, whether it was
        correct, and the marks obtained. Also a summary block.

 Both files share `questionId` and `number`, so on another platform you can JOIN
 them (SQL, Excel XLOOKUP, pandas merge) or just read the single combined.json.

 The two files (plus an optional combined.json and CSVs) are downloaded
 automatically the moment the data is ready (toggleable). You can also re-open
 the grabber panel and re-download / copy to clipboard at any time.

 ---------------------------------------------------------------------------
 HOW IT FINDS THE DATA  (no endpoint hard-coded)
 ---------------------------------------------------------------------------
 NTSC is a React/Redux SPA; every exam page pulls its data from
 /exam-service/api/... over axios (XHR). The exact solution endpoint's name and
 shape are not guaranteed to stay the same, so instead of guessing one URL this
 script:

   A. Hooks XHR + fetch at document-start and, for every JSON response on the
      page, runs a generic "looks like a question list?" detector. It recursively
      finds the largest array whose items each carry a question text plus options
      and/or answer fields, then normalizes each item into the schema below.

   B. Watches for the site's own ResultAnalysis payload (the summary with
      totalMarks / subjectData) so the answers file also gets a clean summary
      (totals, correct/incorrect/unattempted, score).

   C. Falls back to scraping the rendered DOM when an API capture is weak, so a
      site refactor that changes the JSON but keeps the on-screen solution still
      yields a usable export.

 Nothing is sent anywhere or written to the server. Everything stays in your
 browser; the only network use is reading responses the page already fetched.

 ---------------------------------------------------------------------------
 STANDARD SCHEMA  (versioned so consumers can trust the shape)
 ---------------------------------------------------------------------------
   questions.json  { schema:"ntsc.solution.questions/v1", source{...},
                     questions:[ {questionId,number,subject,topic,text,
                     hasImage,imageUrl,options:[{label,text,imageUrl}],
                     correctLabel,correctText,marks} ] }

   answers.json    { schema:"ntsc.solution.answers/v1", source{...},
                     summary:{total,attempted,correct,incorrect,unattempted,
                     score,maxMarks,percentage},
                     answers:[ {number,questionId,subject,userLabel,userText,
                     correctLabel,correctText,status,isCorrect,
                     marksObtained,maxMarks} ] }

   combined.json   both of the above plus summary, in one artifact.

   *.csv           flat, header-row tables with the same columns — the easiest
                   thing to drop into Excel / Google Sheets / pandas.

 See SOLUTION-GRABBER-SCHEMA.md (in this repo) for a worked pandas example.
 ---------------------------------------------------------------------------
*/

(function () {
  'use strict';

  /* ======================================================================
   * 0. Config
   * ==================================================================== */
  const CFG_STORE_KEY = 'ntscSolutionGrabberConfig';
  const DEFAULTS = {
    autoGrab: true,          // detect solution data automatically
    autoDownload: true,      // download the files as soon as data is ready
    downloadJson: true,      // emit .json files
    downloadCsv: true,       // emit .csv files
    downloadCombined: true,  // also emit combined.json
    captureImageUrls: true,  // keep image URLs (we never download images)
    showBadge: true,         // floating badge top-right
    debug: false,

    openOnHotkey: true,      // Alt + G
    openOnUrl: true,         // /#ntsc-grab  or  /g.ntsc
    typePhrase: 'g.ntsc'     // type this anywhere on the page to open
  };

  const cfg = Object.assign({}, DEFAULTS, loadCfg());

  function loadCfg() {
    try {
      if (typeof GM_getValue === 'function') return JSON.parse(GM_getValue(CFG_STORE_KEY, '{}')) || {};
      return JSON.parse(localStorage.getItem(CFG_STORE_KEY) || '{}') || {};
    } catch (e) { return {}; }
  }
  function saveCfg() {
    try {
      const raw = JSON.stringify(cfg);
      if (typeof GM_setValue === 'function') GM_setValue(CFG_STORE_KEY, raw);
      else localStorage.setItem(CFG_STORE_KEY, raw);
    } catch (e) { /* ignore */ }
  }
  function log(...args) {
    if (cfg.debug) console.log('%c[NTSC·Grabber]', 'color:#0a7d5a;font-weight:600', ...args);
  }

  /* ======================================================================
   * 1. Page context + helpers
   * ==================================================================== */
  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
  const stripTags = (s) => String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  const cleanText = (s) => norm(stripTags(s)).replace(/\s{2,}/g, ' ').trim();
  const letter = (i) => (i >= 0 && i < 26) ? String.fromCharCode(65 + i) : String(i + 1);
  const pickFirst = (o, keys) => {
    if (!o || typeof o !== 'object') return null;
    for (const k of keys) {
      const v = o[k];
      if (v != null && v !== '') return v;
    }
    return null;
  };

  function safeJsonParse(raw) {
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  function clone(obj) {
    try { return structuredClone(obj); } catch (e) { /* fall through */ }
    try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return obj; }
  }

  // Shared capture state. Questions + answers come from the same source; the
  // summary often arrives in a different (analysis) response, so we merge.
  const state = {
    questions: [],
    answers: [],
    meta: null,        // { examId, testPaperId, testName, className, subjects[] }
    summary: null,     // { total, attempted, correct, incorrect, unattempted, score, maxMarks, percentage }
    source: null,      // full source descriptor for the export
    downloadedFor: null,
    ready: false
  };

  /* ======================================================================
   * 2. FIELD-NAME DICTIONARIES  (handles several naming conventions)
   * ==================================================================== */
  const Q_TEXT_KEYS = ['question', 'questionText', 'questionDesc', 'questionStem',
    'questionStatement', 'questionContent', 'ques', 'stem', 'qText', 'q', 'questionBody'];
  const Q_TEXT_OBJ_KEYS = ['text', 'questionText', 'content', 'description', 'html', 'title'];
  const OPT_ARR_KEYS = ['options', 'optionList', 'choices', 'answersList', 'mcqOptions'];
  const OPT_ID_KEYS = ['id', 'optionId', 'value', 'uid', 'key'];
  const OPT_TEXT_KEYS = ['text', 'optionText', 'value', 'option', 'label', 'content', 'description'];
  const OPT_IMG_KEYS = ['imageUrl', 'image', 'optionImage', 'img', 'diagram'];
  const CORRECT_KEYS = ['correctOption', 'correctAnswer', 'answerKey', 'correctAns', 'rightAnswer',
    'correctAnswerId', 'answer', 'key', 'correctOptionId', 'solutionOption', 'correctOptionLabel',
    'answerOption', 'rightOption', 'correct'];
  const USER_KEYS = ['userOption', 'selectedOption', 'yourOption', 'attemptedOption', 'studentAnswer',
    'userAnswer', 'chosenOption', 'responseOption', 'selectedOptionId', 'userOptionId', 'selectedAnswer',
    'studentOption', 'givenAnswer', 'markedOption'];
  const IS_CORRECT_KEYS = ['isCorrect', 'correct', 'isRight', 'isAnswerCorrect'];
  const RESPONSE_STATUS_KEYS = ['responseStatus', 'status', 'answerStatus', 'questionStatus', 'attemptStatus'];
  const OBTAINED_MARKS_KEYS = ['marksObtained', 'obtainedMarks', 'marks', 'score', 'questionMarksObtained', 'earnedMarks'];
  const MAX_MARKS_KEYS = ['marks', 'questionMarks', 'maxMarks', 'totalMarks', 'marksPerQuestion', 'fullMarks'];
  const QID_KEYS = ['questionId', 'questionIdPk', 'quesId', 'qId', 'questionUID', 'questionUniqueId'];
  const QNO_KEYS = ['questionNo', 'questionNumber', 'serialNo', 'qNo', 'srNo', 'questionSrNo', 'no', 'sequenceNo'];
  const SUBJECT_KEYS = ['subjectName', 'subject', 'sectionName', 'topic', 'chapter', 'section', 'paper'];
  const TOPIC_KEYS = ['topic', 'chapter', 'topicName', 'subTopic', 'subtopic', 'concept'];
  const IMG_KEYS = ['imageUrl', 'image', 'questionImage', 'diagramUrl', 'diagram', 'img'];
  const EXAM_ID_KEYS = ['examId', 'studentExamId', 'examPaperId', 'examinationId'];
  const PAPER_ID_KEYS = ['testPaperId', 'paperId', 'testPaperCode', 'paperCode'];
  const TEST_NAME_KEYS = ['testName', 'examName', 'paperName', 'testPaperName', 'paperTitle'];
  const CLASS_KEYS = ['className', 'class', 'grade', 'standard', 'classLevel'];

  /* ======================================================================
   * 3. NORMALIZATION — one question item -> { question, answer }
   * ==================================================================== */
  function getQuestionText(o) {
    for (const k of Q_TEXT_KEYS) {
      const v = o[k];
      if (v == null) continue;
      if (typeof v === 'string') {
        const t = cleanText(v);
        if (t.length >= 4) return { text: t, imageUrl: null };
        // short/empty string but maybe an image-only question
        const img = pickFirst(o, IMG_KEYS);
        if (img) return { text: '', imageUrl: String(img) };
      } else if (typeof v === 'object') {
        let t = '';
        for (const ik of Q_TEXT_OBJ_KEYS) { if (typeof v[ik] === 'string') { t = cleanText(v[ik]); break; } }
        let img = null;
        for (const ik of IMG_KEYS) { if (v[ik]) { img = String(v[ik]); break; } }
        if (t.length >= 4 || img) return { text: t, imageUrl: img ? img : null };
      }
    }
    // question text might sit in a dedicated image field with no text key
    const img = pickFirst(o, IMG_KEYS);
    if (img) return { text: '', imageUrl: String(img) };
    return null;
  }

  function getQuestionImage(o) {
    const img = pickFirst(o, IMG_KEYS);
    return img ? String(img) : null;
  }

  function normOption(opt, idx) {
    if (typeof opt === 'string') {
      return { label: letter(idx), text: cleanText(opt), imageUrl: null, id: null };
    }
    if (opt && typeof opt === 'object') {
      let text = '';
      for (const tk of OPT_TEXT_KEYS) { if (typeof opt[tk] === 'string') { text = cleanText(opt[tk]); break; } }
      let img = null;
      if (cfg.captureImageUrls) { for (const ik of OPT_IMG_KEYS) { if (opt[ik]) { img = String(opt[ik]); break; } } }
      let id = null;
      for (const ik of OPT_ID_KEYS) { if (opt[ik] != null) { id = opt[ik]; break; } }
      return { label: letter(idx), text, imageUrl: img, id };
    }
    return { label: letter(idx), text: '', imageUrl: null, id: null };
  }

  function extractOptions(o) {
    const out = [];
    // array form
    for (const ak of OPT_ARR_KEYS) {
      const arr = o[ak];
      if (Array.isArray(arr) && arr.length) {
        arr.forEach((opt, i) => out.push(normOption(opt, i)));
        if (out.length) return out;
      }
    }
    // flat option1..option4 / opt1..opt4 / optionA..optionD
    const prfx = ['option', 'opt', 'ans', 'choice'];
    for (let i = 0; i < 8; i++) {
      let found = false;
      const letterKey = letter(i);
      for (const p of prfx) {
        const cand = o[p + (i + 1)] || o[p + letterKey] || o[p.toLowerCase() + (i + 1)] || o[p.toLowerCase() + letterKey];
        if (cand != null) {
          out.push(normOption(cand, i));
          found = true;
          break;
        }
      }
      if (!found && i >= 4) break; // stop once we run out of consecutive options
    }
    return out;
  }

  function resolveLabel(value, options) {
    if (value == null) return null;
    if (typeof value === 'number') {
      let l = options.find((x) => x.id != null && Number(x.id) === value);
      if (l) return l.label;
      if (value >= 0 && value < options.length) return options[value].label;
      if (value >= 0 && value < 26) return letter(value);
      return null;
    }
    const s = String(value).trim();
    if (/^[A-Za-z]$/.test(s)) return s.toUpperCase();
    if (/^\d+$/.test(s)) {
      const n = parseInt(s, 10);
      if (n >= 1 && n <= options.length) return options[n - 1].label;
      if (n >= 0 && n < options.length) return options[n].label;
    }
    let l = options.find((x) => x.id != null && String(x.id) === s);
    if (l) return l.label;
    const t = norm(s);
    l = options.find((x) => norm(x.text) === t);
    if (l) return l.label;
    return null;
  }

  function deriveStatus(o, userLabel, correctLabel) {
    const ic = pickFirst(o, IS_CORRECT_KEYS);
    if (ic === true) return 'correct';
    if (ic === false) return (userLabel == null ? 'unattempted' : 'incorrect');
    const rs = pickFirst(o, RESPONSE_STATUS_KEYS);
    if (typeof rs === 'number') {
      if (rs === 1) return 'correct';
      if (rs === 2) return 'incorrect';
      return 'unattempted'; // 0 / 3 / anything else = not answered
    }
    if (userLabel == null) return 'unattempted';
    if (correctLabel == null) return null;
    return userLabel === correctLabel ? 'correct' : 'incorrect';
  }

  function looksLikeQuestion(o) {
    if (!o || typeof o !== 'object') return false;
    const qt = getQuestionText(o);
    if (!qt) return false;
    const hasOpts = extractOptions(o).length > 0;
    const hasAns = pickFirst(o, CORRECT_KEYS) != null || pickFirst(o, USER_KEYS) != null ||
      pickFirst(o, IS_CORRECT_KEYS) != null || pickFirst(o, RESPONSE_STATUS_KEYS) != null;
    return hasOpts || hasAns;
  }

  /** Normalize a candidate array into { questions, answers }. */
  function normalizeQuestionArray(arr) {
    const questions = [];
    const answers = [];
    let metaSeen = {};

    arr.forEach((o, idx) => {
      if (!o || typeof o !== 'object') return;
      const qt = getQuestionText(o);
      if (!qt) return;

      const options = extractOptions(o);
      const correctRaw = pickFirst(o, CORRECT_KEYS);
      const userRaw = pickFirst(o, USER_KEYS);
      const correctLabel = resolveLabel(correctRaw, options);
      let userLabel = resolveLabel(userRaw, options);

      // Some items carry the answer only as a boolean/tick on each option.
      if (!correctLabel && options.length) {
        const ticked = options.find((x) => x.id != null && (o.correctOptionId === x.id || o.answerKey === x.id));
        if (ticked) correctLabel = ticked.label;
      }

      const status = deriveStatus(o, userLabel, correctLabel);
      const isCorrect = status === 'correct' ? true : (status === 'incorrect' ? false : null);

      const number = (() => {
        const n = pickFirst(o, QNO_KEYS);
        if (n != null && !isNaN(Number(n))) return Number(n);
        return idx + 1;
      })();

      let qid = pickFirst(o, QID_KEYS);
      if (qid == null) {
        const examId = pickFirst(o, EXAM_ID_KEYS) || (state.meta && state.meta.examId);
        qid = 'q-' + (examId ? examId + '-' : '') + number;
      }
      qid = String(qid);

      const subject = pickFirst(o, SUBJECT_KEYS) ? String(pickFirst(o, SUBJECT_KEYS)) : '';
      const topic = pickFirst(o, TOPIC_KEYS) ? String(pickFirst(o, TOPIC_KEYS)) : '';

      const marksRaw = pickFirst(o, MAX_MARKS_KEYS);
      const maxMarks = (marksRaw != null && !isNaN(Number(marksRaw))) ? Number(marksRaw) : 4;
      const obtainedRaw = pickFirst(o, OBTAINED_MARKS_KEYS);
      let marksObtained = null;
      if (obtainedRaw != null && !isNaN(Number(obtainedRaw))) marksObtained = Number(obtainedRaw);
      else if (isCorrect === true) marksObtained = maxMarks;
      else if (isCorrect === false) marksObtained = 0;

      const correctText = correctLabel ? (options.find((x) => x.label === correctLabel) || {}).text || '' : '';
      const userText = userLabel ? (options.find((x) => x.label === userLabel) || {}).text || '' : '';

      // remember any meta we can recover from items
      const m = {
        examId: pickFirst(o, EXAM_ID_KEYS),
        testPaperId: pickFirst(o, PAPER_ID_KEYS),
        testName: pickFirst(o, TEST_NAME_KEYS),
        className: pickFirst(o, CLASS_KEYS),
        subject: subject
      };
      Object.keys(m).forEach((k) => { if (m[k] != null) metaSeen[k] = m[k]; });

      questions.push({
        questionId: qid,
        number,
        subject,
        topic,
        text: qt.text,
        hasImage: !!(qt.imageUrl),
        imageUrl: cfg.captureImageUrls ? (qt.imageUrl || null) : null,
        options: options.map((x) => ({
          label: x.label,
          text: x.text,
          imageUrl: cfg.captureImageUrls ? (x.imageUrl || null) : null
        })),
        correctLabel: correctLabel || null,
        correctText,
        marks: maxMarks
      });

      answers.push({
        number,
        questionId: qid,
        subject,
        userLabel: userLabel || null,
        userText,
        correctLabel: correctLabel || null,
        correctText,
        status: status || 'unknown',
        isCorrect,
        marksObtained,
        maxMarks
      });
    });

    return { questions, answers, metaSeen };
  }

  /* ======================================================================
   * 4. RECURSIVE SCAN for the question array inside any JSON response
   * ==================================================================== */
  function findQuestionArrays(root) {
    const arrays = [];
    const visited = new Set();
    let count = 0;

    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || count > 300000) return;
      if (visited.has(node)) return;
      visited.add(node);
      count++;
      if (Array.isArray(node)) {
        if (node.length >= 3 && node.every((x) => x && typeof x === 'object')) arrays.push(node);
        for (const it of node) walk(it, depth + 1);
      } else {
        for (const k in node) {
          if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
        }
      }
    })(root);

    const scored = arrays.map((a) => {
      let hits = 0;
      for (const it of a) if (looksLikeQuestion(it)) hits++;
      return { a, score: hits / a.length, hits };
    }).filter((s) => s.hits >= 3 && s.score >= 0.6)
      .sort((x, y) => (y.hits - x.hits) || (y.score - x.score));

    return scored.map((s) => s.a);
  }

  /** Pull a ResultAnalysis-style summary if this response is that shape. */
  function extractAnalysisSummary(json) {
    const d = (json && (json.data)) || json;
    if (!d || typeof d !== 'object') return null;

    const subj = (d.result && Array.isArray(d.result.subjectData)) ? d.result.subjectData
      : Array.isArray(d.subjectData) ? d.subjectData : null;

    const examId = pickFirst(d, EXAM_ID_KEYS);
    const paperId = pickFirst(d, PAPER_ID_KEYS);
    const testName = pickFirst(d, TEST_NAME_KEYS);

    // Only treat as analysis if we actually see summary numbers.
    const hasTotals = d.totalMarks != null || d.percentage != null || (subj && subj.length);
    if (!hasTotals && !examId && !paperId) return null;

    let correct = 0, incorrect = 0, unattempted = 0, maxMarks = 0, score = 0;
    if (subj) {
      subj.forEach((s) => {
        correct += Number(s.totalCorrect) || 0;
        incorrect += Number(s.totalIncorrect) || 0;
        unattempted += Number(s.totalUnattempted) || 0;
        maxMarks += Number(s.totalSubjectMarks) || 0;
        score += Number(s.totalMarks) || 0;
      });
    }
    if (d.totalMarks != null) maxMarks = maxMarks || Number(d.totalMarks);
    if (d.percentage != null) { /* keep */ }

    const total = correct + incorrect + unattempted;
    const summary = {
      total: total || (subj ? subj.length : null),
      attempted: correct + incorrect,
      correct: correct || null,
      incorrect: incorrect || null,
      unattempted: unattempted || null,
      score: d.totalMarks != null ? Number(d.totalMarks) : score || null,
      maxMarks: maxMarks || null,
      percentage: d.percentage != null ? Number(d.percentage) : null,
      rank: d.rank != null ? d.rank : null,
      average: d.totalAvg != null ? Number(d.totalAvg) : null
    };
    const meta = { examId: examId || null, testPaperId: paperId || null, testName: testName || null };
    return { summary, meta };
  }

  /* ======================================================================
   * 5. INGEST a captured response
   * ==================================================================== */
  function consider(json, url, raw) {
    if (!json || typeof json !== 'object') return;

    // Cheap guard: only the heavy question-array scan needs exam-shaped data.
    const rawLower = (raw || '').toLowerCase();
    const looksLikeExamData = /question|option|answer|subjectdata/.test(rawLower);

    let updated = false;

    // summary / meta from an analysis response
    const an = extractAnalysisSummary(json);
    if (an) {
      if (an.summary) { state.summary = an.summary; updated = true; }
      if (an.meta) { mergeMeta(an.meta); updated = true; }
      log('analysis summary captured', an.summary);
    }

    // question list
    const arrays = looksLikeExamData ? findQuestionArrays(json) : [];
    if (arrays.length) {
      // take the biggest; smaller ones are usually answer-key fragments
      const best = arrays[0];
      const { questions, answers, metaSeen } = normalizeQuestionArray(best);
      if (questions.length > state.questions.length) {
        state.questions = questions;
        state.answers = answers;
        mergeMeta(metaSeen);
        updated = true;
        log('question array captured', questions.length, 'items from', url);
      }
    }

    if (updated) onCaptureUpdated();
  }

  function mergeMeta(m) {
    if (!m) return;
    state.meta = state.meta || {};
    Object.keys(m).forEach((k) => { if (m[k] != null) state.meta[k] = m[k]; });
    // also lift a subject list
    if (m.subject && state.meta.subjects && !state.meta.subjects.includes(m.subject)) {
      state.meta.subjects.push(m.subject);
    } else if (m.subject && !state.meta.subjects) {
      state.meta = state.meta || {}; state.meta.subjects = [m.subject];
    }
  }

  function onCaptureUpdated() {
    state.ready = state.questions.length > 0;
    renderPanelIfOpen();
    syncBadge();
    const id = currentExamId() || 'ntsc';
    if (cfg.autoGrab && cfg.autoDownload && state.ready && id && state.downloadedFor !== id) {
      state.downloadedFor = id;
      setTimeout(() => doExport({ auto: true }), 300);
    }
  }

  function currentExamId() {
    const m = state.meta || {};
    return String(m.examId || m.testPaperId || (state.questions[0] && state.questions[0].questionId) || '').replace(/[^\w.-]/g, '_');
  }

  function buildSource() {
    const m = state.meta || {};
    return {
      site: 'ntsc.narayanatalent.com',
      url: location.href,
      examId: m.examId || null,
      testPaperId: m.testPaperId || null,
      testName: m.testName || null,
      className: m.className || null,
      subjects: Array.isArray(m.subjects) ? m.subjects : null,
      capturedAt: new Date().toISOString(),
      scrapedBy: 'ntsc-solution-grabber@1.0.0'
    };
  }

  /* ======================================================================
   * 6. EXPORT BUILDERS  (standard schema)
   * ==================================================================== */
  function buildQuestionsFile() {
    return {
      schema: 'ntsc.solution.questions/v1',
      generatedAt: new Date().toISOString(),
      source: buildSource(),
      questionCount: state.questions.length,
      questions: state.questions
    };
  }

  function buildAnswersFile() {
    return {
      schema: 'ntsc.solution.answers/v1',
      generatedAt: new Date().toISOString(),
      source: buildSource(),
      summary: state.summary || {
        total: state.answers.length,
        attempted: state.answers.filter((a) => a.status !== 'unattempted').length,
        correct: state.answers.filter((a) => a.status === 'correct').length,
        incorrect: state.answers.filter((a) => a.status === 'incorrect').length,
        unattempted: state.answers.filter((a) => a.status === 'unattempted').length,
        score: null, maxMarks: null, percentage: null
      },
      answerCount: state.answers.length,
      answers: state.answers
    };
  }

  function buildCombined() {
    return {
      schema: 'ntsc.solution.combined/v1',
      generatedAt: new Date().toISOString(),
      source: buildSource(),
      summary: (buildAnswersFile().summary),
      questions: state.questions,
      answers: state.answers
    };
  }

  function toCsv(rows, cols) {
    const esc = (v) => {
      if (v == null) return '';
      let s = (typeof v === 'object') ? JSON.stringify(v) : String(v);
      if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const head = cols.join(',');
    const body = rows.map((r) => cols.map((c) => esc(r[c])).join(',')).join('\r\n');
    return head + '\r\n' + body;
  }

  function buildQuestionsCsv() {
    const cols = ['question_id', 'number', 'subject', 'topic', 'text', 'has_image', 'image_url',
      'option_a', 'option_b', 'option_c', 'option_d',
      'option_a_image', 'option_b_image', 'option_c_image', 'option_d_image',
      'correct_label', 'correct_text', 'marks', 'exam_id', 'test_name', 'source_url'];
    const rows = state.questions.map((q) => {
      const opt = (l) => (q.options.find((o) => o.label === l) || {});
      const src = buildSource();
      return {
        question_id: q.questionId, number: q.number, subject: q.subject, topic: q.topic,
        text: q.text, has_image: q.hasImage ? 1 : 0, image_url: q.imageUrl || '',
        option_a: opt('A').text || '', option_b: opt('B').text || '',
        option_c: opt('C').text || '', option_d: opt('D').text || '',
        option_a_image: opt('A').imageUrl || '', option_b_image: opt('B').imageUrl || '',
        option_c_image: opt('C').imageUrl || '', option_d_image: opt('D').imageUrl || '',
        correct_label: q.correctLabel || '', correct_text: q.correctText, marks: q.marks,
        exam_id: src.examId || '', test_name: src.testName || '', source_url: src.url
      };
    });
    return toCsv(rows, cols);
  }

  function buildAnswersCsv() {
    const cols = ['number', 'question_id', 'subject', 'user_label', 'user_text',
      'correct_label', 'correct_text', 'status', 'is_correct', 'marks_obtained', 'max_marks'];
    const rows = state.answers.map((a) => ({
      number: a.number, question_id: a.questionId, subject: a.subject,
      user_label: a.userLabel || '', user_text: a.userText,
      correct_label: a.correctLabel || '', correct_text: a.correctText,
      status: a.status, is_correct: a.isCorrect == null ? '' : (a.isCorrect ? 1 : 0),
      marks_obtained: a.marksObtained == null ? '' : a.marksObtained, max_marks: a.maxMarks
    }));
    return toCsv(rows, cols);
  }

  /* ======================================================================
   * 7. DOWNLOAD
   * ==================================================================== */
  function downloadFile(filename, content, mime) {
    try {
      // Excel-friendly UTF-8 BOM for CSV.
      const body = (mime && mime.indexOf('text/csv') === 0 && !/^﻿/.test(content)) ? '﻿' + content : content;
      const blob = new Blob([body], { type: mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => {
        if (a.parentNode) a.parentNode.removeChild(a);
        URL.revokeObjectURL(url);
      }, 1200);
      return true;
    } catch (e) {
      log('download failed', e);
      return false;
    }
  }

  function doExport(opts) {
    opts = opts || {};
    if (!state.ready) { toast('Nothing captured yet — open a solution page first.'); return; }
    const id = currentExamId() || 'ntsc';
    const base = 'ntsc-' + id;
    let n = 0;

    if (cfg.downloadJson) {
      const q = buildQuestionsFile();
      const a = buildAnswersFile();
      downloadFile(base + '-questions.json', JSON.stringify(q, null, 2), 'application/json');
      downloadFile(base + '-answers.json', JSON.stringify(a, null, 2), 'application/json');
      n += 2;
      if (cfg.downloadCombined) {
        downloadFile(base + '-combined.json', JSON.stringify(buildCombined(), null, 2), 'application/json');
        n += 1;
      }
    }
    if (cfg.downloadCsv) {
      downloadFile(base + '-questions.csv', buildQuestionsCsv(), 'text/csv');
      downloadFile(base + '-answers.csv', buildAnswersCsv(), 'text/csv');
      n += 2;
    }
    toast('Exported ' + n + ' file' + (n === 1 ? '' : 's') + ' · ' + state.questions.length + ' questions');
    log('exported', n, 'files for', id);
  }

  /* ======================================================================
   * 8. DOM SCRAPE FALLBACK
   * ==================================================================== */
  function scrapeDom() {
    if (!document.body) return false;
    // Find question blocks. NTSC usually wraps each in a card with a question
    // number and a set of option rows; the correct one is marked, and the
    // user's choice is marked separately. We try several common class patterns.
    const blockSels = ['.question-card', '.question-paper', '.solution-card', '.ques-block',
      '.question-container', '.review-question', '.exam-question', '.q-card', 'article'];
    let blocks = [];
    for (const s of blockSels) {
      const els = document.querySelectorAll(s);
      if (els.length >= 3) { blocks = Array.from(els); break; }
    }
    if (!blocks.length) {
      // last resort: any element that contains an "Option"/"A." style list
      blocks = Array.from(document.querySelectorAll('div')).filter((d) => {
        const txt = d.textContent || '';
        return /question/i.test(txt) && d.querySelectorAll('li, .option, [class*="option"]').length >= 3;
      }).slice(0, 200);
    }
    if (!blocks.length) return false;

    const collected = [];
    blocks.forEach((block, idx) => {
      const qTextEl = block.querySelector('.question-text, .question, .stem, [class*="question"] p, .q-text');
      const qText = cleanText(qTextEl ? qTextEl.textContent : (block.getAttribute('data-question') || ''));
      if (!qText && !block.querySelector('img')) return;

      const optEls = block.querySelectorAll('.option, li, .choice, [class*="option"], [data-option]');
      const options = [];
      optEls.forEach((oe, i) => {
        const t = cleanText(oe.textContent);
        const img = oe.querySelector('img');
        const isCorrect = oe.classList.contains('correct') || oe.classList.contains('right') ||
          oe.getAttribute('data-correct') === 'true' || oe.querySelector('.correct, .right, .tick, .fa-check');
        const isUser = oe.classList.contains('selected') || oe.classList.contains('user-answer') ||
          oe.getAttribute('data-selected') === 'true' || oe.querySelector('.selected, .user, .fa-dot-circle');
        options.push({
          label: letter(i),
          text: t,
          imageUrl: img ? img.src : null,
          _correct: !!isCorrect,
          _user: !!isUser
        });
      });
      if (!options.length) return;

      const correctLabel = (options.find((o) => o._correct) || {}).label || null;
      const userLabel = (options.find((o) => o._user) || {}).label || null;
      const status = userLabel == null ? 'unattempted' : (userLabel === correctLabel ? 'correct' : 'incorrect');

      const qid = 'q-dom-' + (state.meta && state.meta.examId ? state.meta.examId + '-' : '') + (idx + 1);
      const number = idx + 1;

      state.questions.push({
        questionId: qid, number,
        subject: '', topic: '',
        text: qText, hasImage: !!block.querySelector('img'),
        imageUrl: cfg.captureImageUrls ? (block.querySelector('img') ? block.querySelector('img').src : null) : null,
        options: options.map((o) => ({ label: o.label, text: o.text, imageUrl: cfg.captureImageUrls ? o.imageUrl : null })),
        correctLabel, correctText: (options.find((o) => o.label === correctLabel) || {}).text || '',
        marks: 4
      });
      state.answers.push({
        number, questionId: qid, subject: '',
        userLabel, userText: (options.find((o) => o.label === userLabel) || {}).text || '',
        correctLabel, correctText: (options.find((o) => o.label === correctLabel) || {}).text || '',
        status, isCorrect: status === 'correct' ? true : (status === 'incorrect' ? false : null),
        marksObtained: status === 'correct' ? 4 : (status === 'incorrect' ? 0 : null), maxMarks: 4
      });
      collected.push(qid);
    });

    if (collected.length) {
      state.ready = true;
      renderPanelIfOpen();
      syncBadge();
      toast('Scraped ' + collected.length + ' questions from the page DOM.');
      log('dom scrape captured', collected.length);
      return true;
    }
    return false;
  }

  /* ======================================================================
   * 9. NETWORK HOOKS  (read-only; never mutate a response)
   * ==================================================================== */
  function installXhrHook() {
    const XHR = PAGE.XMLHttpRequest || XMLHttpRequest;
    const proto = XHR.prototype;
    if (proto.__ntscSgHooked) return;
    proto.__ntscSgHooked = true;

    const origOpen = proto.open;
    const origSend = proto.send;

    proto.open = function (method, url) {
      try { this.__ntscSgUrl = typeof url === 'string' ? url : String(url); } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };
    proto.send = function (body) {
      try {
        if (this.__ntscSgUrl && /\/api\//i.test(this.__ntscSgUrl)) {
          this.addEventListener('load', () => {
            try {
              const raw = this.responseText;
              if (typeof raw === 'string' && raw.length > 2) {
                const json = safeJsonParse(raw);
                if (json) consider(json, this.__ntscSgUrl, raw);
              }
            } catch (e) { log('xhr read error', e); }
          });
        }
      } catch (e) { log('xhr hook error', e); }
      return origSend.apply(this, arguments);
    };
  }

  function installFetchHook() {
    if (typeof PAGE.fetch !== 'function') return;
    if (PAGE.fetch.__ntscSgHooked) return;
    const origFetch = PAGE.fetch;
    const patched = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const p = origFetch.apply(this, arguments);
      if (!/\/api\//i.test(url)) return p;
      return p.then(async (res) => {
        try {
          const raw = await res.clone().text();
          const json = safeJsonParse(raw);
          if (json) consider(json, url, raw);
        } catch (e) { /* ignore */ }
        return res;
      });
    };
    patched.__ntscSgHooked = true;
    PAGE.fetch = patched;
  }

  /* ======================================================================
   * 10. UI — badge, panel, toast  (top-right to avoid the Result Unlock badge)
   * ==================================================================== */
  const VERSION = '1.0.0';
  const SETTINGS_HASH = '#ntsc-grab';
  const DEFAULT_PHRASE = 'g.ntsc';

  const CSS = `
  .ntsc-sg-badge{position:fixed;right:14px;top:14px;z-index:2147483000;display:flex;align-items:center;gap:7px;padding:7px 12px;border-radius:999px;background:#0a7d5a;color:#fff;font:600 12px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 6px 20px rgba(0,90,60,.28);cursor:pointer;user-select:none;opacity:.94;transition:transform .15s ease,opacity .15s ease}
  .ntsc-sg-badge:hover{opacity:1;transform:translateY(1px)}
  .ntsc-sg-badge .ntsc-sg-dot{width:7px;height:7px;border-radius:50%;background:#9af5c9;box-shadow:0 0 0 3px rgba(154,245,201,.25)}
  .ntsc-sg-badge.ntsc-sg-off{background:#64748b}
  .ntsc-sg-badge.ntsc-sg-off .ntsc-sg-dot{background:#cbd5e1;box-shadow:none}
  .ntsc-sg-badge .ntsc-sg-count{background:rgba(255,255,255,.22);border-radius:999px;padding:1px 7px;font-size:11px}
  .ntsc-sg-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%) translateY(10px);z-index:2147483647;background:#0f172a;color:#fff;padding:10px 16px;border-radius:10px;font:600 12.5px system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 12px 30px rgba(15,23,42,.35);opacity:0;pointer-events:none;transition:opacity .2s ease,transform .2s ease;max-width:80vw;text-align:center}
  .ntsc-sg-toast.ntsc-sg-show{opacity:1;transform:translateX(-50%) translateY(0)}
  .ntsc-sg-panel{position:fixed;right:14px;top:54px;z-index:2147483000;width:340px;max-width:92vw;background:#fff;color:#0f172a;border-radius:14px;box-shadow:0 18px 50px rgba(15,23,42,.3);font:13px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow:hidden;border:1px solid #e2e8f0}
  .ntsc-sg-head{display:flex;align-items:center;gap:9px;padding:12px 14px;background:#0a7d5a;color:#fff}
  .ntsc-sg-head .ntsc-sg-logo{width:26px;height:26px;border-radius:7px;background:rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;font-weight:800}
  .ntsc-sg-head h3{margin:0;font-size:14px;font-weight:700}
  .ntsc-sg-head p{margin:1px 0 0;font-size:11px;opacity:.85}
  .ntsc-sg-x{margin-left:auto;border:0;background:transparent;color:#fff;font-size:19px;line-height:1;cursor:pointer;opacity:.85}
  .ntsc-sg-x:hover{opacity:1}
  .ntsc-sg-body{padding:12px 14px;max-height:62vh;overflow:auto}
  .ntsc-sg-stat{display:flex;gap:8px;margin-bottom:10px}
  .ntsc-sg-stat div{flex:1;background:#f1faf6;border:1px solid #d7efe6;border-radius:10px;padding:8px 10px;text-align:center}
  .ntsc-sg-stat b{display:block;font-size:18px;color:#0a7d5a}
  .ntsc-sg-stat span{font-size:10.5px;color:#52716a}
  .ntsc-sg-meta{font-size:11.5px;color:#52716a;margin-bottom:10px;word-break:break-word}
  .ntsc-sg-btns{display:flex;flex-direction:column;gap:7px}
  .ntsc-sg-btn{border:1px solid #cbd5e1;background:#fff;border-radius:9px;padding:9px 12px;font-size:12.5px;font-weight:600;color:#0f172a;cursor:pointer;text-align:left}
  .ntsc-sg-btn:hover{background:#effaf5;border-color:#9bd9c4}
  .ntsc-sg-btn.ntsc-sg-primary{background:#0a7d5a;color:#fff;border-color:#0a7d5a}
  .ntsc-sg-btn.ntsc-sg-primary:hover{background:#096647}
  .ntsc-sg-btn small{display:block;font-weight:500;opacity:.8;font-size:10.5px;margin-top:2px}
  .ntsc-sg-opts{margin-top:10px;border-top:1px solid #eef2f7;padding-top:10px}
  .ntsc-sg-opt{display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;color:#334155}
  .ntsc-sg-opt input{width:15px;height:15px}
  .ntsc-sg-note{margin-top:10px;font-size:10.5px;color:#94a3b8}
  .ntsc-sg-empty{color:#64748b;padding:8px 2px;font-size:12.5px}
  `;

  let badgeEl = null, panelEl = null, toastEl = null, toastTimer = null, panelOpen = false;

  function injectStyle() {
    if (document.getElementById('ntsc-sg-style')) return;
    const host = document.head || document.documentElement || document.body;
    if (!host) return;
    const st = document.createElement('style');
    st.id = 'ntsc-sg-style';
    st.textContent = CSS;
    host.appendChild(st);
  }

  function buildBadge() {
    if (badgeEl) return;
    badgeEl = document.createElement('div');
    badgeEl.className = 'ntsc-sg-badge';
    badgeEl.innerHTML = '<span class="ntsc-sg-dot"></span><span class="ntsc-sg-text">NTSC Grabber</span><span class="ntsc-sg-count">0</span>';
    badgeEl.title = 'NTSC Solution Grabber — questions + answers\nClick to open · Alt+G · or type g.ntsc';
    badgeEl.addEventListener('click', togglePanel);
    (document.body || document.documentElement).appendChild(badgeEl);
    badgeEl.style.display = cfg.showBadge ? '' : 'none';
    syncBadge();
  }

  function syncBadge() {
    if (!badgeEl) return;
    const n = state.questions.length;
    const on = state.ready;
    badgeEl.classList.toggle('ntsc-sg-off', !on);
    badgeEl.querySelector('.ntsc-sg-count').textContent = String(n);
    const t = badgeEl.querySelector('.ntsc-sg-text');
    if (t) t.textContent = on ? 'NTSC Grabber' : 'NTSC Grabber · idle';
  }

  function toast(msg) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'ntsc-sg-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    void toastEl.offsetWidth;
    toastEl.classList.add('ntsc-sg-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('ntsc-sg-show'), 2800);
  }

  function panelHTML() {
    const src = buildSource();
    const sm = (state.summary) || {};
    const meta = [
      src.testName && ('Test: ' + src.testName),
      src.className && ('Class: ' + src.className),
      src.examId && ('Exam: ' + src.examId),
      (state.meta && state.meta.testPaperId) && ('Paper: ' + state.meta.testPaperId)
    ].filter(Boolean).join('  ·  ') || 'No test metadata captured yet.';

    const counts = state.ready ? `
      <div class="ntsc-sg-stat">
        <div><b>${state.questions.length}</b><span>questions</span></div>
        <div><b>${sm.correct != null ? sm.correct : state.answers.filter(a => a.status === 'correct').length}</b><span>correct</span></div>
        <div><b>${sm.incorrect != null ? sm.incorrect : state.answers.filter(a => a.status === 'incorrect').length}</b><span>wrong</span></div>
        <div><b>${sm.unattempted != null ? sm.unattempted : state.answers.filter(a => a.status === 'unattempted').length}</b><span>skip</span></div>
      </div>` : '<div class="ntsc-sg-empty">No solution data captured on this page yet. Open a solution / answer-key / review page, or click “Grab from page”.</div>';

    return `
      <div class="ntsc-sg-head">
        <div class="ntsc-sg-logo">G</div>
        <div><h3>NTSC Grabber</h3><p>questions + answers → files</p></div>
        <button type="button" class="ntsc-sg-x" id="ntsc-sg-x" aria-label="Close">×</button>
      </div>
      <div class="ntsc-sg-body">
        ${counts}
        <div class="ntsc-sg-meta">${meta}</div>
        <div class="ntsc-sg-btns">
          <button type="button" class="ntsc-sg-btn ntsc-sg-primary" id="ntsc-sg-export">⬇ Download both files<small>questions + answers (JSON &amp; CSV)</small></button>
          <button type="button" class="ntsc-sg-btn" id="ntsc-sg-q">Questions only<small>ntsc-questions.* (json + csv)</small></button>
          <button type="button" class="ntsc-sg-btn" id="ntsc-sg-a">Answers only<small>ntsc-answers.* (json + csv)</small></button>
          <button type="button" class="ntsc-sg-btn" id="ntsc-sg-scrape">Grab from page (DOM)<small>use when the API capture is empty</small></button>
          <button type="button" class="ntsc-sg-btn" id="ntsc-sg-copy">Copy combined JSON<small>to clipboard, for pasting elsewhere</small></button>
        </div>
        <div class="ntsc-sg-opts">
          ${optRow('autoDownload', 'Auto-download on open', 'Save the files the moment a solution page loads.')}
          ${optRow('downloadJson', 'Emit JSON', 'questions.json / answers.json / combined.json')}
          ${optRow('downloadCsv', 'Emit CSV', 'questions.csv / answers.csv (Excel / Sheets ready)')}
          ${optRow('downloadCombined', 'Emit combined.json', 'one file = questions + answers + summary')}
          ${optRow('captureImageUrls', 'Keep image URLs', 'record diagram URLs (images are not downloaded)')}
          ${optRow('debug', 'Debug logs', 'print capture activity to the console')}
        </div>
        <div class="ntsc-sg-note">Files are versioned (ntsc.solution.*/v1) and share questionId + number so they join on any analysis platform. See SOLUTION-GRABBER-SCHEMA.md.</div>
      </div>`;
  }

  function optRow(k, label, desc) {
    return `<label class="ntsc-sg-opt"><input type="checkbox" data-k="${k}" ${cfg[k] ? 'checked' : ''}> <span><b>${label}</b><br><span style="font-weight:400;color:#64748b">${desc}</span></span></label>`;
  }

  function renderPanelIfOpen() {
    if (!panelOpen || !panelEl) return;
    panelEl.innerHTML = panelHTML();
    wirePanel();
  }

  function wirePanel() {
    if (!panelEl) return;
    const x = panelEl.querySelector('#ntsc-sg-x');
    if (x) x.addEventListener('click', closePanel);

    const exp = panelEl.querySelector('#ntsc-sg-export');
    if (exp) exp.addEventListener('click', () => doExport({}));
    const q = panelEl.querySelector('#ntsc-sg-q');
    if (q) q.addEventListener('click', () => exportPartial('q'));
    const a = panelEl.querySelector('#ntsc-sg-a');
    if (a) a.addEventListener('click', () => exportPartial('a'));
    const sc = panelEl.querySelector('#ntsc-sg-scrape');
    if (sc) sc.addEventListener('click', () => {
      if (!state.ready) scrapeDom();
      else { const before = state.questions.length; if (!scrapeDom()) toast('DOM scrape found nothing new.'); else toast('DOM scrape added ' + (state.questions.length - before) + ' questions.'); }
    });
    const cp = panelEl.querySelector('#ntsc-sg-copy');
    if (cp) cp.addEventListener('click', copyCombined);

    panelEl.querySelectorAll('.ntsc-sg-opt input').forEach((inp) => {
      inp.addEventListener('change', () => {
        const k = inp.getAttribute('data-k');
        cfg[k] = inp.checked;
        saveCfg();
        if (k === 'showBadge' && badgeEl) badgeEl.style.display = cfg.showBadge ? '' : 'none';
        log('setting', k, '=', cfg[k]);
      });
    });
  }

  function exportPartial(which) {
    if (!state.ready) { toast('Nothing captured yet.'); return; }
    const id = currentExamId() || 'ntsc';
    if (which === 'q') {
      if (cfg.downloadJson) downloadFile('ntsc-' + id + '-questions.json', JSON.stringify(buildQuestionsFile(), null, 2), 'application/json');
      if (cfg.downloadCsv) downloadFile('ntsc-' + id + '-questions.csv', buildQuestionsCsv(), 'text/csv');
      toast('Exported questions file(s).');
    } else {
      if (cfg.downloadJson) downloadFile('ntsc-' + id + '-answers.json', JSON.stringify(buildAnswersFile(), null, 2), 'application/json');
      if (cfg.downloadCsv) downloadFile('ntsc-' + id + '-answers.csv', buildAnswersCsv(), 'text/csv');
      toast('Exported answers file(s).');
    }
  }

  async function copyCombined() {
    if (!state.ready) { toast('Nothing captured yet.'); return; }
    const text = JSON.stringify(buildCombined(), null, 2);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else fallbackCopy(text);
      toast('Combined JSON copied to clipboard.');
    } catch (e) { fallbackCopy(text); toast('Copied (fallback).'); }
  }
  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
    } catch (e) { console.log('[NTSC·Grabber] combined:', text); }
  }

  function openPanel() {
    if (panelOpen) { renderPanelIfOpen(); return; }
    panelOpen = true;
    panelEl = document.createElement('div');
    panelEl.className = 'ntsc-sg-panel';
    panelEl.id = 'ntsc-sg-panel';
    renderPanelIfOpen();
    (document.body || document.documentElement).appendChild(panelEl);
  }
  function closePanel() {
    panelOpen = false;
    if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
    panelEl = null;
  }
  function togglePanel() { if (panelOpen) closePanel(); else openPanel(); }

  /* ======================================================================
   * 11. TRIGGERS — hotkey, typed phrase, URL hash
   * ==================================================================== */
  const phraseBuf = { s: '', at: 0 };

  function urlWantsPanel() {
    if (!cfg.openOnUrl) return false;
    try {
      const u = new URL(location.href);
      if (u.hash === SETTINGS_HASH) return true;
      if (u.pathname.replace(/\/+$/, '').toLowerCase() === '/g.ntsc') return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function onKeyDown(e) {
    if (panelOpen && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePanel(); return; }
    if (cfg.openOnHotkey && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
        (e.code === 'KeyG' || (e.key && e.key.toLowerCase() === 'g'))) {
      e.preventDefault(); e.stopPropagation(); togglePanel(); return;
    }
    if (!cfg.typePhrase) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!e.key || e.key.length !== 1) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const now = Date.now();
    if (now - phraseBuf.at > 1500) phraseBuf.s = '';
    phraseBuf.at = now;
    phraseBuf.s = (phraseBuf.s + String(e.key).toLowerCase()).slice(-64);
    const phrase = String(cfg.typePhrase || DEFAULT_PHRASE).toLowerCase();
    if (phrase && phraseBuf.s.endsWith(phrase)) { phraseBuf.s = ''; openPanel(); }
  }

  function installTriggers() {
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('hashchange', () => { if (urlWantsPanel()) openPanel(); });
    if (urlWantsPanel()) {
      try { if ((location.pathname || '/').replace(/\/+$/, '').toLowerCase() === '/g.ntsc') history.replaceState(null, '', '/' + (location.search || '')); } catch (e) {}
      if (document.body) openPanel(); else document.addEventListener('DOMContentLoaded', () => openPanel(), { once: true });
    }
  }

  /* ======================================================================
   * 12. LIFECYCLE
   * ==================================================================== */
  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('Grab solution now', () => { if (!state.ready) scrapeDom(); openPanel(); });
    GM_registerMenuCommand('Open grabber panel', () => openPanel());
    GM_registerMenuCommand('Download both files', () => doExport({}));
    GM_registerMenuCommand('Toggle auto-download', () => { cfg.autoDownload = !cfg.autoDownload; saveCfg(); syncBadge(); toast('Auto-download: ' + (cfg.autoDownload ? 'ON' : 'OFF')); });
    GM_registerMenuCommand('Toggle debug logs', () => { cfg.debug = !cfg.debug; saveCfg(); toast('Debug: ' + (cfg.debug ? 'ON' : 'OFF')); });
  }

  function boot() {
    injectStyle();
    buildBadge();
    installTriggers();
    log('booted');
  }

  // Network hooks before the app bundle runs.
  try { installXhrHook(); } catch (e) { console.warn('[NTSC·Grabber] xhr hook failed', e); }
  try { installFetchHook(); } catch (e) { console.warn('[NTSC·Grabber] fetch hook failed', e); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
    const early = setInterval(() => { if (document.body) { clearInterval(early); boot(); } }, 10);
  } else {
    boot();
  }
  registerMenu();
})();
