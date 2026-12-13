// ==UserScript==
// @name         NTSC Solution Exporter — Questions + Answers (JSON/CSV)
// @namespace    https://ntsc.narayanatalent.com/
// @version      1.0.0
// @description  On the NTSC solution / result-analysis page, captures questions, correct answers and your answers from the site's own APIs (plus DOM fallback) and exports standardised JSON + CSV files for analysis on any other platform (Excel, pandas, Anki, LMS import, etc).
// @author       arena
// @license      MIT
// @icon         https://ntsc.narayanatalent.com/favicon.ico
// @match        https://ntsc.narayanatalent.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

/*
 =============================================================================
 NTSC SOLUTION EXPORTER — what it does
 =============================================================================

 Open any NTSC solution / result-analysis page and this script:

   1. CAPTURES the site's own API responses in the background
      (XHR + fetch hooks installed at document-start, before the app bundle).
      It watches every /exam-service/api/* call — GetResultAnalysis,
      GetStudentResult, GetAppearedResult and anything else the solution
      page loads — and keeps the payloads in memory.

   2. EXTRACTS questions, correct answers and your answers from those
      payloads with a tolerant normaliser (it understands many field-name
      variants: questionText / question / stem, options / choices /
      optionA..E, correctAnswer / answerKey, userAnswer / selectedOption,
      subject grouping, marks, time taken, explanations, image URLs...).

   3. FALLS BACK to DOM scraping if the API shape is unknown or the page
      was already loaded before the script ran: it reads each rendered
      question card, its options, and the "Correct Answer / Your Answer"
      markers (classes, colours, ✓/✗ icons, text labels).

   4. EXPORTS two standardised files (plus CSV twins and a combined file):

        questions.json  — one record per question (text, options A-E,
                          correct key + text, subject, topic, marks...)
        answers.json    — one record per question (your key + text,
                          correct key + text, is_correct, is_skipped,
                          marks awarded, time taken)
        questions.csv / answers.csv — same data, flat, Excel-ready
        combined.json   — both in one file, joined on question_id
        raw-capture.json— the untouched API payloads (for debugging)

      Every file carries a header: schema_version, exported_at,
      source {site, url, exam_id, test_name}, total counts. Filenames are
      slugified: ntsc-questions-<test-name>-<date>.json

      The schema is deliberately boring and stable so it loads cleanly
      into pandas / Excel / Power BI / Anki / any LMS importer without
      reshaping. See "STANDARDISED SCHEMA" below.

 HOW TO USE
   - Open a solution page (Result -> Analysis / Solution / Review).
   - Wait 2-3 seconds for the API to load, then click the blue
     "📥 Export Q&A" pill (bottom-right) or press Alt+E.
   - Check the counts, preview the first rows, then click
     "Download questions" and "Download answers" (JSON or CSV).
   - Tampermonkey menu also has: Re-scan DOM, Download all, Clear capture.

 PRIVACY / SAFETY
   - Read-only. It never writes to the server, never submits anything,
     never changes your answers. It only reads what the page already
     received for your own attempt.
   - Captured data is kept in memory + local GM storage on your machine
     only, so a reload does not lose it. "Clear capture" wipes it.

 =============================================================================
 STANDARDISED SCHEMA (v1.0)
 =============================================================================

 questions.json
   {
     "schema_version": "1.0",
     "exported_at": "2026-12-13T...",
     "source": { "site": "ntsc.narayanatalent.com", "url": "...",
                 "exam_id": "...", "test_name": "..." },
     "total_questions": 100,
     "questions": [
       {
         "question_id": "12345",          // stable id from API, else Q1, Q2...
         "question_number": 1,            // 1-based position in the paper
         "subject": "Physics",
         "topic": "Optics",               // "" when unknown
         "question_text": "A lens ...",   // plain text, HTML stripped
         "question_type": "mcq",          // mcq | msq | fill | ...
         "options": [ {"key":"A","text":"..."}, {"key":"B","text":"..."} ],
         "correct_option_key": "B",
         "correct_option_text": "...",
         "marks": 4,
         "negative_marks": 1,
         "image_url": "https://...",      // "" when none
         "explanation": "..."             // solution text, "" when none
       }
     ]
   }

 answers.json
   {
     "schema_version": "1.0",
     "exported_at": "...",
     "source": { ... },
     "total_answers": 100,
     "answers": [
       {
         "question_id": "12345",
         "question_number": 1,
         "subject": "Physics",
         "user_option_key": "C",          // "" when skipped
         "user_option_text": "...",
         "correct_option_key": "B",
         "correct_option_text": "...",
         "is_correct": false,             // true | false | null (unknown)
         "is_skipped": false,
         "marks_awarded": -1,             // null when unknown
         "time_taken_sec": 42             // null when unknown
       }
     ]
   }

 CSV columns mirror the JSON fields 1:1 (options flattened to
 option_a..option_e, option_a_text..option_e_text) so the two formats
 can be joined on question_id in any tool.

 =============================================================================
*/

(function () {
  'use strict';

  /* ======================================================================
   * 0. Config + storage
   * ==================================================================== */
  const SCHEMA_VERSION = '1.0';
  const STORE_KEY = 'ntscSolutionExporter.v1';
  const DEFAULTS = {
    autoScanDom: true,   // scrape the DOM when the solution page renders
    showBadge: true,     // floating Export pill
    debug: false
  };

  function loadCfg() {
    try {
      if (typeof GM_getValue === 'function') return JSON.parse(GM_getValue(STORE_KEY + '.cfg', '{}')) || {};
      return JSON.parse(localStorage.getItem(STORE_KEY + '.cfg') || '{}') || {};
    } catch (e) { return {}; }
  }
  const cfg = Object.assign({}, DEFAULTS, loadCfg());
  function saveCfg() {
    try {
      const raw = JSON.stringify(cfg);
      if (typeof GM_setValue === 'function') GM_setValue(STORE_KEY + '.cfg', raw);
      else localStorage.setItem(STORE_KEY + '.cfg', raw);
    } catch (e) { /* ignore */ }
  }
  function log() {
    if (cfg.debug) console.log.apply(console, ['%c[NTSC·Exporter]', 'color:#007fbe;font-weight:600'].concat(Array.prototype.slice.call(arguments)));
  }

  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  const IS_TOP = (function () { try { return PAGE === PAGE.top; } catch (e) { return true; } })();

  /* ======================================================================
   * 1. Small helpers
   * ==================================================================== */
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cleanText = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const slugify = (s) =>
    String(s || 'paper').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'paper';
  const stamp = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  };
  const numOrNull = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return isNaN(n) ? null : n;
  };
  const pick = (obj, keys) => {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
    }
    // case-insensitive fallback
    const lower = {};
    Object.keys(obj).forEach((k) => { lower[k.toLowerCase()] = obj[k]; });
    for (const k of keys) {
      const v = lower[k.toLowerCase()];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  };
  const has = (obj, keys) => pick(obj, keys) !== undefined;

  /** Strip HTML to plain text (question text / explanations often contain markup). */
  function htmlToText(html) {
    if (html == null) return '';
    const s = String(html);
    if (!/<[a-z][\s\S]*>/i.test(s)) return cleanText(s);
    try {
      const div = document.createElement('div');
      div.innerHTML = s;
      return cleanText(div.textContent || '');
    } catch (e) {
      return cleanText(s.replace(/<[^>]+>/g, ' '));
    }
  }

  function download(filename, text, mime) {
    const blob = new Blob([text], { type: (mime || 'application/json') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} a.remove(); }, 400);
  }

  function csvEscape(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(rows, columns) {
    const head = columns.map(csvEscape).join(',');
    const body = rows.map((r) => columns.map((c) => csvEscape(r[c])).join(',')).join('\r\n');
    return '﻿' + head + '\r\n' + body + '\r\n'; // BOM so Excel opens UTF-8 cleanly
  }

  /* ======================================================================
   * 2. Capture state
   * ==================================================================== */
  // Raw API payloads seen on this page (newest last, capped).
  const CAPTURED = [];
  const MAX_CAPTURED = 40;

  // Normalised records, keyed by question_id (fallback: "Q<number>").
  const QUESTIONS = new Map(); // id -> question record
  const ANSWERS = new Map();   // id -> answer record
  const META = {
    examId: '',
    testName: '',
    sourceUrl: location.href,
    capturedAt: null,
    apiHits: 0,
    domHits: 0
  };

  function persist() {
    try {
      const data = {
        questions: Array.from(QUESTIONS.values()),
        answers: Array.from(ANSWERS.values()),
        meta: META,
        savedAt: Date.now()
      };
      const raw = JSON.stringify(data);
      if (typeof GM_setValue === 'function') GM_setValue(STORE_KEY, raw);
      else localStorage.setItem(STORE_KEY, raw);
    } catch (e) { /* storage full / unavailable — memory copy still works */ }
  }

  function restore() {
    try {
      const raw = (typeof GM_getValue === 'function')
        ? GM_getValue(STORE_KEY, '')
        : localStorage.getItem(STORE_KEY) || '';
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data) return;
      // Restore only for the SAME page. A cached solution for exam A must
      // never appear in an export for exam B.
      const cachedUrl = data.meta && (data.meta.sourceUrl || data.meta.url);
      const cachedPath = cachedUrl ? new URL(cachedUrl, location.origin).pathname : '';
      if (cachedPath && cachedPath !== location.pathname) return;
      if (Date.now() - (data.savedAt || 0) > 12 * 36e5) return; // stale
      const cachedPaper = (data.meta && data.meta.examId) || '';
      (data.questions || []).forEach((q) => {
        if (!q || !q.question_id) return;
        if (!q._paper) q._paper = cachedPaper;
        QUESTIONS.set(String(q.question_id), q);
      });
      (data.answers || []).forEach((a) => { if (a && a.question_id) ANSWERS.set(String(a.question_id), a); });
      // Keep META.examId empty so the live payload can set/validate it, but
      // carry over name/url for display until then.
      if (data.meta) {
        META.testName = META.testName || data.meta.testName || '';
        META.capturedAt = META.capturedAt || data.meta.capturedAt || null;
        META.apiHits = data.meta.apiHits || 0;
        META.domHits = data.meta.domHits || 0;
      }
    } catch (e) { /* ignore */ }
  }

  function clearCapture() {
    CAPTURED.length = 0;
    QUESTIONS.clear();
    ANSWERS.clear();
    META.examId = '';
    META.testName = '';
    META.apiHits = 0;
    META.domHits = 0;
    META.capturedAt = null;
    try {
      if (typeof GM_setValue === 'function') GM_setValue(STORE_KEY, '');
      else localStorage.removeItem(STORE_KEY);
    } catch (e) { /* ignore */ }
    updateBadge();
    if (panelOpen) renderPanelBody();
    toast('Capture cleared');
  }

  /* ======================================================================
   * 3. Network capture (XHR + fetch, page context)
   * ==================================================================== */
  const WATCH = [
    /exam-service\/api/i,
    /result/i,
    /analysis/i,
    /solution/i,
    /question/i,
    /paper/i,
    /attempt/i,
    /student/i
  ];
  const isWatched = (url) => {
    const u = String(url || '');
    return WATCH.some((rx) => rx.test(u));
  };

  /**
   * Learn which paper this page is about. Records carry the paper they came
   * from (_paper); anything from a different paper is dropped so an export
   * can never mix two tests together.
   */
  function adoptPaper(examId) {
    const id = String(examId);
    if (!id || META.examId === id) return;
    const firstLearn = !META.examId;
    META.examId = id;
    if (!firstLearn) return; // later payloads may use different id fields
    let purged = 0;
    QUESTIONS.forEach((q, k) => {
      if (q._paper && String(q._paper) !== id) { QUESTIONS.delete(k); ANSWERS.delete(k); purged++; }
    });
    if (purged) { log('dropped', purged, 'record(s) from another paper'); persist(); }
  }

  function noteMetaFromPayload(json, url) {
    if (!json || typeof json !== 'object') return;
    const d = json.data && typeof json.data === 'object' ? json.data : json;
    const examId = pick(d, ['examId', 'studentExamId', 'examID', 'testPaperId', 'paperId']);
    if (examId != null && !META.examId) adoptPaper(examId);
    const testName = pick(d, ['testName', 'examName', 'paperName', 'testTitle', 'title']);
    if (testName && typeof testName === 'string' && !META.testName) META.testName = testName;
    // examId often rides in the URL: .../GetResultAnalysis/<examId>
    if (!META.examId && url) {
      const m = String(url).match(/GetResultAnalysis\/([^/?#]+)/i) || String(url).match(/GetStudentResult\/([^/?#]+)/i);
      if (m) META.examId = decodeURIComponent(m[1]);
    }
  }

  function handlePayload(url, json, method) {
    if (!json || typeof json !== 'object') return;
    META.apiHits++;
    META.capturedAt = new Date().toISOString();
    noteMetaFromPayload(json, url);
    CAPTURED.push({ url: String(url), method: method || 'GET', at: META.capturedAt, body: json });
    if (CAPTURED.length > MAX_CAPTURED) CAPTURED.splice(0, CAPTURED.length - MAX_CAPTURED);
    const n = extractFromJson(json);
    if (n > 0) {
      log('extracted', n, 'question(s) from', url);
      persist();
      updateBadge();
      if (panelOpen) renderPanelBody();
    }
  }

  function installXhrHook() {
    const XHR = PAGE.XMLHttpRequest || XMLHttpRequest;
    const proto = XHR.prototype;
    if (proto.__ntscExHooked) return;
    proto.__ntscExHooked = true;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function (method, url) {
      try { this.__ntscExUrl = typeof url === 'string' ? url : String(url); } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    proto.send = function (body) {
      try {
        const url = this.__ntscExUrl || '';
        if (isWatched(url)) {
          const xhr = this;
          xhr.addEventListener('load', function () {
            try {
              const text = xhr.responseText;
              if (!text) return;
              const json = JSON.parse(text);
              handlePayload(url, json, xhr.__ntscExMethod || 'GET');
            } catch (e) { /* not JSON */ }
          });
        }
      } catch (e) { log('xhr hook error', e); }
      return origSend.apply(this, arguments);
    };
  }

  function installFetchHook() {
    if (typeof PAGE.fetch !== 'function' || PAGE.fetch.__ntscExHooked) return;
    const origFetch = PAGE.fetch;
    const patched = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = (init && init.method) || (input && input.method) || 'GET';
      const p = origFetch.apply(this, arguments);
      if (!isWatched(url)) return p;
      return p.then((res) => {
        try {
          res.clone().text().then((text) => {
            try { handlePayload(url, JSON.parse(text), method); } catch (e) {}
          }).catch(() => {});
        } catch (e) {}
        return res;
      });
    };
    patched.__ntscExHooked = true;
    PAGE.fetch = patched;
  }

  /* ======================================================================
   * 4. JSON extraction + normalisation
   * ==================================================================== */
  const Q_TEXT_KEYS = ['questionText', 'question', 'questionName', 'questionContent', 'qText', 'questionDesc', 'questionDescription', 'stem', 'prompt', 'text', 'description', 'content'];
  // Only true identity fields. Positional fields (questionNumber, sNo, index)
  // are NOT ids — they restart per subject and would collide.
  const Q_ID_KEYS = ['questionId', 'questionID', 'question_id', 'qid', 'qId', 'id'];
  const Q_NUM_KEYS = ['questionNumber', 'questionNo', 'qNo', 'questionNum', 'sNo', 'serialNo', 'index', 'questionIndex'];
  const OPT_KEYS = ['options', 'optionList', 'choices', 'answerOptions', 'questionOptions', 'option', 'answers', 'choiceList'];
  const CORRECT_KEYS = ['correctAnswer', 'correctOption', 'correctAnswerKey', 'answerKey', 'rightAnswer', 'correctAns', 'correct', 'solutionAnswer', 'answer', 'correctOptionKey', 'correctAnswerId'];
  const USER_KEYS = ['userAnswer', 'selectedAnswer', 'studentAnswer', 'chosenOption', 'userSelected', 'attemptedAnswer', 'selectedOption', 'myAnswer', 'answerGiven', 'response', 'userOption', 'studentOption', 'attemptedOption'];
  const SUBJECT_KEYS = ['subjectName', 'subject', 'subjectId'];
  const TOPIC_KEYS = ['topicName', 'topic', 'chapterName', 'chapter', 'unitName', 'unit'];
  const MARKS_KEYS = ['marks', 'mark', 'maxMarks', 'fullMarks', 'questionMarks', 'totalMarks'];
  const NEG_KEYS = ['negativeMarks', 'negativeMark', 'negMarks', 'negative'];
  const TIME_KEYS = ['timeTaken', 'timeTakenSec', 'timeSpent', 'time', 'duration', 'timeTakenInSec'];
  const IMAGE_KEYS = ['imageUrl', 'questionImage', 'image', 'img', 'diagram', 'figure', 'questionImageUrl'];
  const EXPL_KEYS = ['explanation', 'solution', 'solutionText', 'hint', 'description', 'answerExplanation', 'detailedSolution'];
  const ISCORRECT_KEYS = ['isCorrect', 'isRight', 'isAnswerCorrect', 'correctFlag'];
  const MARKS_AWARDED_KEYS = ['marksAwarded', 'obtainedMarks', 'awardedMarks', 'score', 'marksObtained'];

  const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

  function looksLikeQuestion(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const hasText = has(obj, Q_TEXT_KEYS);
    const hasOpts = has(obj, OPT_KEYS) || has(obj, ['optionA', 'optionB', 'optionC', 'optionD']);
    const hasAns = has(obj, CORRECT_KEYS) || has(obj, USER_KEYS);
    // A question needs text + (options or an answer). Subject-summary rows
    // (subjectName + totalMarks only) must NOT match.
    if (hasText && (hasOpts || hasAns)) return true;
    if (hasOpts && hasAns) return true;
    return false;
  }

  /** Normalise any option shape into [{key, text}]. */
  function normalizeOptions(obj) {
    let raw = pick(obj, OPT_KEYS);
    const out = [];

    if (Array.isArray(raw)) {
      raw.forEach((o, i) => {
        const key = LETTERS[i] || String(i + 1);
        if (o == null) return;
        if (typeof o === 'string' || typeof o === 'number') {
          out.push({ key, text: htmlToText(o) });
        } else if (typeof o === 'object') {
          const k = pick(o, ['key', 'optionKey', 'optionId', 'id', 'value', 'label', 'name']);
          const t = pick(o, ['text', 'optionText', 'value', 'label', 'name', 'content', 'option']);
          const key = (k != null && String(k).length <= 2) ? String(k).toUpperCase() : key;
          out.push({ key, text: htmlToText(t != null ? t : o) });
        }
      });
    } else if (raw && typeof raw === 'object') {
      // {A: "...", B: "..."} or {optionA: "..."}
      Object.keys(raw).forEach((k) => {
        const m = String(k).match(/option[_-]?([a-h])/i) || String(k).match(/^([a-h])$/i);
        const key = m ? m[1].toUpperCase() : String(k).toUpperCase().slice(0, 1);
        out.push({ key, text: htmlToText(raw[k]) });
      });
      out.sort((a, b) => a.key.localeCompare(b.key));
    }

    if (!out.length) {
      // separate optionA..optionE fields
      LETTERS.forEach((L) => {
        const v = pick(obj, ['option' + L, 'option_' + L, 'option' + L.toLowerCase()]);
        if (v != null) out.push({ key: L, text: htmlToText(v) });
      });
    }
    return out.filter((o) => o.text !== '' || o.key);
  }

  /** Resolve an answer value (key / index / text / object) to {key, text}. */
  function resolveAnswer(value, options) {
    if (value == null || value === '') return { key: '', text: '' };
    if (typeof value === 'object') {
      const k = pick(value, ['key', 'optionKey', 'optionId', 'id', 'value', 'selectedOption', 'answer']);
      const t = pick(value, ['text', 'optionText', 'value', 'label', 'name']);
      if (k != null) return resolveAnswer(k, options);
      if (t != null) return resolveAnswer(t, options);
      return { key: '', text: '' };
    }
    const s = String(value).trim();
    if (!s) return { key: '', text: '' };

    // single letter A-H
    if (/^[a-h]$/i.test(s)) {
      const key = s.toUpperCase();
      const hit = options.find((o) => o.key === key);
      return { key, text: hit ? hit.text : '' };
    }
    // numeric: 1-based index (1..n) or 0-based when out of range for 1-based
    let numericMiss = false;
    if (/^\d+$/.test(s)) {
      const n = parseInt(s, 10);
      const hit = options[n - 1] || options[n];
      if (hit) return { key: hit.key, text: hit.text };
      numericMiss = true; // maybe the option *text* is the number itself
    }
    // "B. Some text" / "Option B" / "(B)"
    const m = s.match(/^(?:option\s*)?\(?([a-h])\)?[\s\.\-:]/i);
    if (m) {
      const key = m[1].toUpperCase();
      const hit = options.find((o) => o.key === key);
      if (hit) return { key, text: hit.text };
    }
    // full text match against options
    const norm = cleanText(s).toLowerCase();
    const hit = options.find((o) => cleanText(o.text).toLowerCase() === norm);
    if (hit) return { key: hit.key, text: hit.text };
    // partial: option text starts with the answer text (or vice versa)
    const partial = options.find((o) => {
      const t = cleanText(o.text).toLowerCase();
      return t && (t.startsWith(norm) || norm.startsWith(t));
    });
    if (partial) return { key: partial.key, text: partial.text };
    if (numericMiss) return { key: s, text: '' };
    return { key: '', text: htmlToText(s) };
  }

  let SEQ = 0; // insertion order, used to keep subject blocks intact when sorting

  function upsertQuestion(rec) {
    if (!rec.question_id) return false;
    const id = String(rec.question_id);
    const prev = QUESTIONS.get(id);
    if (!prev) {
      rec._seq = ++SEQ;
      if (!rec._paper) rec._paper = META.examId || '';
      QUESTIONS.set(id, rec);
      return true;
    }
    if (prev._paper && !rec._paper) rec._paper = prev._paper;
    if (prev._seq != null) SEQ = Math.max(SEQ, prev._seq);
    // Merge: fill blanks, prefer non-empty values. Never overwrite a
    // known correct/user answer with an empty one.
    const merged = Object.assign({}, prev);
    Object.keys(rec).forEach((k) => {
      const v = rec[k];
      if (v === '' || v == null) return;
      if (k === 'options' && Array.isArray(v) && v.length && (!merged.options || !merged.options.length)) merged.options = v;
      else if (merged[k] === '' || merged[k] == null) merged[k] = v;
    });
    if (JSON.stringify(merged) !== JSON.stringify(prev)) {
      QUESTIONS.set(id, merged);
      return true;
    }
    return false;
  }

  function upsertAnswer(rec) {
    if (!rec.question_id) return false;
    const id = String(rec.question_id);
    const prev = ANSWERS.get(id);
    if (!prev) { ANSWERS.set(id, rec); return true; }
    const merged = Object.assign({}, prev);
    Object.keys(rec).forEach((k) => {
      const v = rec[k];
      if (v === '' || v == null) return;
      if (merged[k] === '' || merged[k] == null) merged[k] = v;
    });
    if (JSON.stringify(merged) !== JSON.stringify(prev)) {
      ANSWERS.set(id, merged);
      return true;
    }
    return false;
  }

  /** Keep ids unique when positional numbers collide across subjects. */
  function uniqueQuestionId(base, text) {
    const norm = cleanText(text).toLowerCase();
    let id = base;
    let i = 2;
    while (QUESTIONS.has(id)) {
      const ex = QUESTIONS.get(id);
      const exNorm = cleanText(ex.question_text || '').toLowerCase();
      // Same id and same (or unknown) text => same question, merge into it.
      if (!norm || !exNorm || exNorm === norm) break;
      id = base + '-' + i++;
    }
    return id;
  }

  function buildRecords(obj, ctx, counter) {
    const options = normalizeOptions(obj);
    const correct = resolveAnswer(pick(obj, CORRECT_KEYS), options);
    const user = resolveAnswer(pick(obj, USER_KEYS), options);

    counter.n++;
    const questionText = htmlToText(pick(obj, Q_TEXT_KEYS));
    const subject = String(pick(obj, SUBJECT_KEYS) || ctx.subject || '');
    const topic = String(pick(obj, TOPIC_KEYS) || ctx.topic || '');
    const rawId = pick(obj, Q_ID_KEYS);
    const qNum = numOrNull(pick(obj, Q_NUM_KEYS));
    const hasId = rawId != null && String(rawId).trim() !== '';
    const idBase = hasId
      ? String(rawId).trim()
      : (subject ? slugify(subject).slice(0, 12) + '-' : '') + 'q' + (qNum != null ? qNum : counter.n);
    const questionId = uniqueQuestionId(idBase, questionText);

    const imageRaw = pick(obj, IMAGE_KEYS);
    const imageUrl = typeof imageRaw === 'string' ? imageRaw : (imageRaw && (imageRaw.url || imageRaw.src)) || '';

    const qRec = {
      question_id: questionId,
      question_number: qNum != null ? qNum : counter.n,
      subject,
      topic,
      question_text: questionText,
      question_type: String(pick(obj, ['questionType', 'type', 'qType']) || 'mcq'),
      options,
      correct_option_key: correct.key,
      correct_option_text: correct.text,
      marks: numOrNull(pick(obj, MARKS_KEYS)),
      negative_marks: numOrNull(pick(obj, NEG_KEYS)),
      image_url: String(imageUrl || ''),
      explanation: htmlToText(pick(obj, EXPL_KEYS)) || ''
    };

    const isCorrectRaw = pick(obj, ISCORRECT_KEYS);
    let isCorrect = null;
    if (typeof isCorrectRaw === 'boolean') isCorrect = isCorrectRaw;
    else if (correct.key && user.key) isCorrect = correct.key === user.key;
    else if (correct.text && user.text) isCorrect = correct.text === user.text;

    const aRec = {
      question_id: questionId,
      question_number: qRec.question_number,
      subject,
      user_option_key: user.key,
      user_option_text: user.text,
      correct_option_key: correct.key,
      correct_option_text: correct.text,
      is_correct: isCorrect,
      is_skipped: !user.key && !user.text,
      marks_awarded: numOrNull(pick(obj, MARKS_AWARDED_KEYS)),
      time_taken_sec: numOrNull(pick(obj, TIME_KEYS))
    };

    upsertQuestion(qRec);
    // Only create an answer row when the payload actually carries answer
    // info; otherwise the answers file would be all-skipped noise.
    if (has(obj, USER_KEYS) || has(obj, CORRECT_KEYS) || has(obj, ISCORRECT_KEYS)) {
      upsertAnswer(aRec);
    } else if (!ANSWERS.has(questionId)) {
      // Keep a placeholder so counts line up; is_correct stays null.
      upsertAnswer(aRec);
    }
    return 1;
  }

  /** Recursive walk with inherited subject/topic context. */
  function walk(node, ctx, counter, depth) {
    if (depth > 12 || node == null) return 0;
    if (Array.isArray(node)) {
      let n = 0;
      node.forEach((item) => { n += walk(item, ctx, counter, depth + 1); });
      return n;
    }
    if (typeof node !== 'object') return 0;

    if (looksLikeQuestion(node)) {
      return buildRecords(node, ctx, counter);
    }

    // Propagate subject/topic context downwards (subject-grouped payloads).
    const childCtx = {
      subject: String(pick(node, SUBJECT_KEYS) || ctx.subject || ''),
      topic: String(pick(node, TOPIC_KEYS) || ctx.topic || '')
    };

    let n = 0;
    Object.keys(node).forEach((k) => {
      // Skip huge blobs that cannot contain questions (leaderboard rows etc.)
      if (/leaderboard|rank|studentName/i.test(k) && !looksLikeQuestion(node[k])) return;
      n += walk(node[k], childCtx, counter, depth + 1);
    });
    return n;
  }

  function extractFromJson(json) {
    // Pick up exam identity even when the caller skips handlePayload (tests,
    // or payloads read from the DOM/cache).
    try { noteMetaFromPayload(json); } catch (e) {}
    const counter = { n: QUESTIONS.size };
    return walk(json, { subject: '', topic: '' }, counter, 0);
  }

  /* ======================================================================
   * 5. DOM scraping fallback
   * ==================================================================== */
  const QUESTION_SEL =
    '.question-card, .question-container, .question-item, .question-box, ' +
    '.q-card, .solution-question, .analysis-question, [class*="question-card"], ' +
    '[class*="question-container"], [class*="question-item"], [class*="questionBox"]';
  const OPTION_SEL = '.option, .option-item, .option-row, .choices li, .options li, li[class*="option"], label[class*="option"], [class*="option-item"]';
  // Section headings that name a subject/part — never the "Question 3" label.
  const HEADING_SEL = 'h1,h2,h3,h4,h5,h6,[class*="section-title"],[class*="subject-name"],[class*="subjectName"]';
  const isQuestionLabel = (t) => /^\s*(question|q\.?|ques)\s*[\-–:]?\s*\d+/i.test(t || '');

  /** All subject-ish headings on the page, in document order. */
  function sectionHeadings() {
    return $$(HEADING_SEL).filter((h) => {
      const t = cleanText(h.textContent);
      if (!t || t.length > 60) return false;
      if (isQuestionLabel(t)) return false;
      if (h.closest && h.closest(QUESTION_SEL)) return false; // heading inside a card
      return true;
    });
  }

  /** Clean one option's visible text ("A. zero" -> "zero"). */
  function cleanOptionText(raw) {
    let t = cleanText(raw || '')
      .replace(/^[✓✔✗✘×]\s*/, '')
      .replace(/^(correct answer|your answer|your response|user answer)\s*[:\-]?\s*/i, '');
    const prefixes = [
      /^\(\s*[A-Ha-h]\s*\)\s*/,          // "(A) text"
      /^[A-Ha-h]\s*[\.\)]\s+/,            // "A. text" / "A) text"
      /^[A-Ha-h]\s+[-–:]\s+/,               // "A - text"
      /^option\s+[A-Ha-h]\s*[\.\):\-]?\s+/i // "Option A text"
    ];
    for (const rx of prefixes) {
      if (rx.test(t)) { t = t.replace(rx, '').trim(); break; }
    }
    return t;
  }

  function isSolutionPage() {
    const u = location.href.toLowerCase();
    if (/result|analysis|solution|review|attempt|report/.test(u)) return true;
    if ($('.result-analysis, .content.result-analysis, .score-card-table, [class*="result-analysis"], [class*="solution"]')) return true;
    if ($$(QUESTION_SEL).length >= 2) return true;
    return false;
  }

  function findQuestionContainers() {
    let els = $$(QUESTION_SEL);
    if (els.length >= 2) return els;
    // Generic fallback: any element whose heading says "Question N"
    const all = $$('div, section, article, li');
    const hits = all.filter((el) => {
      const h = el.querySelector('h1,h2,h3,h4,h5,strong,b,span');
      if (!h) return false;
      return /^\s*(question|q\.?)\s*\d+/i.test(h.textContent || '');
    });
    // Keep only the outermost hits (avoid nested duplicates).
    return hits.filter((el) => !hits.some((o) => o !== el && o.contains(el)));
  }

  function optionMarkerState(el) {
    const cls = (el.className && String(el.className)) || '';
    const txt = el.textContent || '';
    const style = '';
    let correct = /correct|right|answer-key|solution/i.test(cls);
    let user = /selected|chosen|user|your|attempted|picked/i.test(cls);
    let wrong = /wrong|incorrect|error/i.test(cls);
    if (/[✓✔]/.test(txt) && !/[✗✘×]/.test(txt)) correct = true;
    if (/[✗✘]/.test(txt)) wrong = true;
    // Inline colour hints (green = correct, red = wrong) — weak signal only.
    try {
      const bg = getComputedStyle(el).backgroundColor || '';
      const col = getComputedStyle(el).color || '';
      if (/0,\s*128|0,\s*176|34,\s*197|22,\s*163/.test(bg + col)) correct = true;
      if (/220,\s*38|239,\s*68|185,\s*28/.test(bg + col)) wrong = true;
    } catch (e) {}
    return { correct, user, wrong };
  }

  function scrapeDom() {
    const containers = findQuestionContainers();
    if (!containers.length) return 0;

    const headings = sectionHeadings();
    // Fallback subject context for pages that render no section headings.
    let currentSubject = '';
    let added = 0;

    containers.forEach((el, idx) => {
      try {
        // --- question number + text ---
        let qNum = idx + 1;
        let qText = '';
        const heads = $$('h1,h2,h3,h4,h5,h6,strong,b', el);
        for (const h of heads) {
          const t = cleanText(h.textContent);
          if (isQuestionLabel(t)) {
            const m = t.match(/(\d+)/);
            if (m) { qNum = parseInt(m[1], 10); break; }
          }
        }

        const textEl =
          el.querySelector('[class*="question-text"], [class*="questionText"], [class*="question-content"], [class*="questionContent"], [class*="stem"], [class*="q-text"]') ||
          el.querySelector('p');
        if (textEl) qText = cleanText(textEl.textContent);
        if (!qText) {
          // Longest paragraph-ish block inside the card.
          const blocks = $$('p, div, span', el).map((n) => cleanText(n.textContent)).filter((t) => t.length > 20);
          blocks.sort((a, b) => b.length - a.length);
          qText = blocks[0] || '';
        }
        if (!qText) return; // not really a question card

        // --- options ---
        let optEls = $$(OPTION_SEL, el);
        if (!optEls.length) optEls = $$('li, label', el).filter((n) => n.textContent && n.textContent.trim().length > 0);
        const options = [];
        const states = [];
        optEls.forEach((oEl) => {
          const t = cleanOptionText(oEl.textContent || '');
          if (!t) return;
          const key = LETTERS[options.length] || String(options.length + 1);
          options.push({ key, text: t });
          states.push(optionMarkerState(oEl));
        });

        // --- correct / user from labels inside the card ---
        let correctKey = '';
        let userKey = '';
        const fullText = el.textContent || '';
        const corrLabel = fullText.match(/correct\s*answer\s*[:\-]?\s*([A-H])\b/i);
        const userLabel = fullText.match(/(?:your|user|selected|attempted)\s*answer\s*[:\-]?\s*([A-H])\b/i);
        if (corrLabel) correctKey = corrLabel[1].toUpperCase();
        if (userLabel) userKey = userLabel[1].toUpperCase();
        if (!correctKey) {
          const i = states.findIndex((s) => s.correct);
          if (i >= 0) correctKey = options[i].key;
        }
        if (!userKey) {
          const i = states.findIndex((s) => s.user || s.wrong);
          if (i >= 0) userKey = options[i].key;
        }

        // --- explanation / solution ---
        const explEl = el.querySelector('[class*="solution"], [class*="explanation"], [class*="hint"], [class*="answer-explanation"]');
        const explanation = explEl ? cleanText(explEl.textContent) : '';

        // --- image ---
        const img = el.querySelector('img');
        const imageUrl = img ? (img.currentSrc || img.src || '') : '';

        // --- subject: nearest preceding section heading outside the card ---
        let subject = '';
        if (headings && headings.length) {
          for (const h of headings) {
            if (h === el || h.contains(el) || el.contains(h)) continue;
            // bitmask 2 = DOCUMENT_POSITION_PRECEDING: h comes before the card
            if (el.compareDocumentPosition(h) & 2) subject = cleanText(h.textContent);
          }
        }
        if (!subject) subject = currentSubject;
        if (subject) currentSubject = subject;

        const idBase = (subject ? slugify(subject).slice(0, 12) + '-' : '') + 'q' + qNum;
        const questionId = uniqueQuestionId(idBase, qText);
        const correctOpt = options.find((o) => o.key === correctKey);
        const userOpt = options.find((o) => o.key === userKey);

        upsertQuestion({
          question_id: questionId,
          question_number: qNum,
          subject,
          topic: '',
          question_text: qText,
          question_type: 'mcq',
          options,
          correct_option_key: correctKey,
          correct_option_text: correctOpt ? correctOpt.text : '',
          marks: null,
          negative_marks: null,
          image_url: imageUrl,
          explanation
        });

        upsertAnswer({
          question_id: questionId,
          question_number: qNum,
          subject,
          user_option_key: userKey,
          user_option_text: userOpt ? userOpt.text : '',
          correct_option_key: correctKey,
          correct_option_text: correctOpt ? correctOpt.text : '',
          is_correct: correctKey && userKey ? correctKey === userKey : null,
          is_skipped: !userKey,
          marks_awarded: null,
          time_taken_sec: null
        });
        added++;
      } catch (e) { log('scrape card error', e); }
    });

    if (added) {
      META.domHits += added;
      META.capturedAt = new Date().toISOString();
      persist();
      updateBadge();
    }
    return added;
  }

  /* ======================================================================
   * 6. Export builders (standardised)
   * ==================================================================== */
  function sortedQuestions() {
    const all = Array.from(QUESTIONS.values());
    // Rank subjects by first appearance so subject blocks stay together, then
    // order by question number inside each block. Papers without subjects
    // degrade to plain numeric order.
    const rank = new Map();
    all.slice().sort((a, b) => (a._seq || 0) - (b._seq || 0)).forEach((q) => {
      const subj = q.subject || '';
      if (!rank.has(subj)) rank.set(subj, rank.size);
    });
    return all.sort((a, b) => {
      const ra = rank.get(a.subject || '') || 0;
      const rb = rank.get(b.subject || '') || 0;
      return (ra - rb) ||
        ((a.question_number || 0) - (b.question_number || 0)) ||
        ((a._seq || 0) - (b._seq || 0)) ||
        String(a.question_id).localeCompare(String(b.question_id));
    });
  }
  function sortedAnswers() {
    const order = new Map(sortedQuestions().map((q, i) => [String(q.question_id), i]));
    return Array.from(ANSWERS.values()).sort((a, b) => {
      const ia = order.has(String(a.question_id)) ? order.get(String(a.question_id)) : 9999;
      const ib = order.has(String(b.question_id)) ? order.get(String(b.question_id)) : 9999;
      return (ia - ib) || ((a.question_number || 0) - (b.question_number || 0));
    });
  }

  function sourceBlock() {
    return {
      site: 'ntsc.narayanatalent.com',
      url: META.sourceUrl || location.href,
      exam_id: META.examId || '',
      test_name: META.testName || ''
    };
  }

  function buildQuestionsFile() {
    const qs = sortedQuestions();
    return {
      schema_version: SCHEMA_VERSION,
      exported_at: new Date().toISOString(),
      source: sourceBlock(),
      total_questions: qs.length,
      questions: qs.map((q) => ({
        question_id: String(q.question_id),
        question_number: q.question_number,
        subject: q.subject || '',
        topic: q.topic || '',
        question_text: q.question_text || '',
        question_type: q.question_type || 'mcq',
        options: (q.options || []).map((o) => ({ key: o.key, text: o.text })),
        correct_option_key: q.correct_option_key || '',
        correct_option_text: q.correct_option_text || '',
        marks: q.marks != null ? q.marks : null,
        negative_marks: q.negative_marks != null ? q.negative_marks : null,
        image_url: q.image_url || '',
        explanation: q.explanation || ''
      }))
    };
  }

  function buildAnswersFile() {
    const as = sortedAnswers();
    return {
      schema_version: SCHEMA_VERSION,
      exported_at: new Date().toISOString(),
      source: sourceBlock(),
      total_answers: as.length,
      answers: as.map((a) => ({
        question_id: String(a.question_id),
        question_number: a.question_number,
        subject: a.subject || '',
        user_option_key: a.user_option_key || '',
        user_option_text: a.user_option_text || '',
        correct_option_key: a.correct_option_key || '',
        correct_option_text: a.correct_option_text || '',
        is_correct: a.is_correct != null ? a.is_correct : null,
        is_skipped: !!a.is_skipped,
        marks_awarded: a.marks_awarded != null ? a.marks_awarded : null,
        time_taken_sec: a.time_taken_sec != null ? a.time_taken_sec : null
      }))
    };
  }

  function buildCombinedFile() {
    const qf = buildQuestionsFile();
    const af = buildAnswersFile();
    const byId = new Map(af.answers.map((a) => [a.question_id, a]));
    const joined = qf.questions.map((q) => {
      const a = byId.get(q.question_id) || {};
      return Object.assign({}, q, {
        user_option_key: a.user_option_key || '',
        user_option_text: a.user_option_text || '',
        is_correct: a.is_correct != null ? a.is_correct : null,
        is_skipped: a.is_skipped != null ? a.is_skipped : null,
        marks_awarded: a.marks_awarded != null ? a.marks_awarded : null,
        time_taken_sec: a.time_taken_sec != null ? a.time_taken_sec : null
      });
    });
    return {
      schema_version: SCHEMA_VERSION,
      exported_at: new Date().toISOString(),
      source: sourceBlock(),
      total_questions: qf.total_questions,
      total_answers: af.total_answers,
      questions: joined
    };
  }

  function questionsCSV() {
    const rows = buildQuestionsFile().questions.map((q) => {
      const r = {
        question_id: q.question_id,
        question_number: q.question_number,
        subject: q.subject,
        topic: q.topic,
        question_text: q.question_text,
        question_type: q.question_type,
        correct_option_key: q.correct_option_key,
        correct_option_text: q.correct_option_text,
        marks: q.marks,
        negative_marks: q.negative_marks,
        image_url: q.image_url,
        explanation: q.explanation
      };
      LETTERS.forEach((L) => {
        const o = (q.options || []).find((x) => x.key === L);
        r['option_' + L.toLowerCase()] = o ? o.key : '';
        r['option_' + L.toLowerCase() + '_text'] = o ? o.text : '';
      });
      return r;
    });
    const cols = ['question_id', 'question_number', 'subject', 'topic', 'question_text', 'question_type',
      'option_a', 'option_a_text', 'option_b', 'option_b_text', 'option_c', 'option_c_text',
      'option_d', 'option_d_text', 'option_e', 'option_e_text',
      'correct_option_key', 'correct_option_text', 'marks', 'negative_marks', 'image_url', 'explanation'];
    return toCSV(rows, cols);
  }

  function answersCSV() {
    const rows = buildAnswersFile().answers.map((a) => ({
      question_id: a.question_id,
      question_number: a.question_number,
      subject: a.subject,
      user_option_key: a.user_option_key,
      user_option_text: a.user_option_text,
      correct_option_key: a.correct_option_key,
      correct_option_text: a.correct_option_text,
      is_correct: a.is_correct == null ? '' : String(a.is_correct),
      is_skipped: String(!!a.is_skipped),
      marks_awarded: a.marks_awarded,
      time_taken_sec: a.time_taken_sec
    }));
    const cols = ['question_id', 'question_number', 'subject', 'user_option_key', 'user_option_text',
      'correct_option_key', 'correct_option_text', 'is_correct', 'is_skipped', 'marks_awarded', 'time_taken_sec'];
    return toCSV(rows, cols);
  }

  function fileBase() {
    return 'ntsc-' + slugify(META.testName || 'solution') + '-' + stamp();
  }

  function exportQuestionsJSON() { download(fileBase() + '-questions.json', JSON.stringify(buildQuestionsFile(), null, 2)); toast('Questions JSON downloaded (' + QUESTIONS.size + ')'); }
  function exportAnswersJSON() { download(fileBase() + '-answers.json', JSON.stringify(buildAnswersFile(), null, 2)); toast('Answers JSON downloaded (' + ANSWERS.size + ')'); }
  function exportQuestionsCSV() { download(fileBase() + '-questions.csv', questionsCSV(), 'text/csv'); toast('Questions CSV downloaded (' + QUESTIONS.size + ')'); }
  function exportAnswersCSV() { download(fileBase() + '-answers.csv', answersCSV(), 'text/csv'); toast('Answers CSV downloaded (' + ANSWERS.size + ')'); }
  function exportCombined() { download(fileBase() + '-combined.json', JSON.stringify(buildCombinedFile(), null, 2)); toast('Combined JSON downloaded'); }
  function exportRaw() {
    download(fileBase() + '-raw-capture.json', JSON.stringify({ exported_at: new Date().toISOString(), source: sourceBlock(), captured: CAPTURED }, null, 2));
    toast('Raw capture downloaded (' + CAPTURED.length + ' payloads)');
  }
  async function exportAll() {
    exportQuestionsJSON();
    await sleep(350);
    exportAnswersJSON();
    await sleep(350);
    exportQuestionsCSV();
    await sleep(350);
    exportAnswersCSV();
    await sleep(350);
    exportCombined();
    toast('All files downloaded');
  }

  /* ======================================================================
   * 7. UI — badge, panel, toast
   * ==================================================================== */
  const CSS = `
  .ntsc-ex-badge{position:fixed;right:14px;bottom:14px;z-index:2147483000;display:flex;align-items:center;gap:7px;padding:8px 13px;border-radius:999px;background:#007fbe;color:#fff;font:600 12px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 6px 20px rgba(0,60,120,.28);cursor:pointer;user-select:none;opacity:.94;transition:transform .15s ease,opacity .15s ease;border:0}
  .ntsc-ex-badge:hover{opacity:1;transform:translateY(-1px)}
  .ntsc-ex-badge .ntsc-ex-dot{width:7px;height:7px;border-radius:50%;background:#94a3b8}
  .ntsc-ex-badge.ntsc-ex-ready .ntsc-ex-dot{background:#8ef0b0;box-shadow:0 0 0 3px rgba(142,240,176,.25)}
  .ntsc-ex-badge.ntsc-ex-page .ntsc-ex-dot{background:#fde68a;box-shadow:0 0 0 3px rgba(253,230,138,.25)}
  .ntsc-ex-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%) translateY(10px);z-index:2147483647;background:#0f172a;color:#fff;padding:10px 16px;border-radius:10px;font:600 12.5px system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 12px 30px rgba(15,23,42,.35);opacity:0;pointer-events:none;transition:opacity .2s ease,transform .2s ease;max-width:78vw;text-align:center}
  .ntsc-ex-toast.ntsc-ex-show{opacity:1;transform:translateX(-50%) translateY(0)}
  .ntsc-ex-panel{position:fixed;right:14px;bottom:60px;z-index:2147483001;width:min(560px,calc(100vw - 28px));max-height:min(78vh,720px);display:flex;flex-direction:column;background:#fff;color:#0f172a;border-radius:14px;box-shadow:0 24px 60px rgba(15,23,42,.35);font:13px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow:hidden;border:1px solid #e2e8f0;animation:ntsc-ex-fade .16s ease}
  @keyframes ntsc-ex-fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .ntsc-ex-head{display:flex;align-items:center;gap:10px;padding:12px 14px;background:#f8fbff;border-bottom:1px solid #eef2f7}
  .ntsc-ex-head b{font-size:13.5px;color:#0b4f7a}
  .ntsc-ex-head .ntsc-ex-x{margin-left:auto;border:0;background:transparent;font-size:20px;line-height:1;color:#64748b;cursor:pointer}
  .ntsc-ex-head .ntsc-ex-x:hover{color:#0f172a}
  .ntsc-ex-body{padding:14px;overflow:auto}
  .ntsc-ex-meta{color:#64748b;font-size:12px;margin-bottom:10px;word-break:break-word}
  .ntsc-ex-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin-bottom:12px}
  .ntsc-ex-stat{background:#f8fbff;border:1px solid #e6eef7;border-radius:10px;padding:8px 10px;text-align:center}
  .ntsc-ex-stat span{display:block;font-size:18px;font-weight:700;color:#007fbe}
  .ntsc-ex-stat b{display:block;font-size:10.5px;font-weight:500;color:#64748b;margin-top:2px}
  .ntsc-ex-btns{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
  .ntsc-ex-btn{border:1px solid #cbd5e1;background:#fff;border-radius:9px;padding:8px 12px;font-size:12.5px;font-weight:600;color:#0f172a;cursor:pointer}
  .ntsc-ex-btn:hover{background:#eff6ff;border-color:#bfdbfe}
  .ntsc-ex-btn.ntsc-ex-primary{background:#007fbe;border-color:#007fbe;color:#fff}
  .ntsc-ex-btn.ntsc-ex-primary:hover{background:#006ba3}
  .ntsc-ex-btn.ntsc-ex-danger{color:#b91c1c;border-color:#fecaca}
  .ntsc-ex-btn.ntsc-ex-danger:hover{background:#fef2f2}
  .ntsc-ex-btn:disabled{opacity:.45;cursor:not-allowed}
  .ntsc-ex-preview{border:1px solid #eef2f7;border-radius:10px;overflow:auto;max-height:280px}
  .ntsc-ex-table{width:100%;border-collapse:collapse;font-size:11.5px}
  .ntsc-ex-table th{text-align:left;background:#f1f5f9;color:#475569;font-weight:600;padding:6px 8px;white-space:nowrap;position:sticky;top:0}
  .ntsc-ex-table td{padding:6px 8px;border-top:1px solid #f1f5f9;vertical-align:top}
  .ntsc-ex-ok{color:#15803d;font-weight:700}
  .ntsc-ex-bad{color:#b91c1c;font-weight:700}
  .ntsc-ex-skip{color:#94a3b8}
  .ntsc-ex-note{margin-top:10px;color:#94a3b8;font-size:11px}
  .ntsc-ex-empty{padding:14px;color:#64748b;text-align:center}
  `;

  let badgeEl = null;
  let panelEl = null;
  let panelOpen = false;
  let toastEl = null;
  let toastTimer = null;

  function injectStyle() {
    if (document.getElementById('ntsc-ex-style')) return;
    const host = document.head || document.documentElement || document.body;
    if (!host) return;
    const st = document.createElement('style');
    st.id = 'ntsc-ex-style';
    st.textContent = CSS;
    host.appendChild(st);
  }

  function toast(msg) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'ntsc-ex-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    void toastEl.offsetWidth;
    toastEl.classList.add('ntsc-ex-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('ntsc-ex-show'), 2600);
  }

  function updateBadge() {
    if (!badgeEl) return;
    const n = QUESTIONS.size;
    const onPage = isSolutionPage();
    badgeEl.classList.toggle('ntsc-ex-ready', n > 0);
    badgeEl.classList.toggle('ntsc-ex-page', onPage && n === 0);
    badgeEl.querySelector('.ntsc-ex-text').textContent =
      n > 0 ? '📥 Export Q&A · ' + n : (onPage ? '📥 Export Q&A' : '📥 Export Q&A');
    badgeEl.title = n > 0
      ? n + ' question(s) captured — click to export'
      : 'NTSC Solution Exporter — open a solution page, then click to export';
  }

  function buildBadge() {
    if (badgeEl || !IS_TOP) return;
    badgeEl = document.createElement('button');
    badgeEl.type = 'button';
    badgeEl.className = 'ntsc-ex-badge';
    badgeEl.innerHTML = '<span class="ntsc-ex-dot"></span><span class="ntsc-ex-text">📥 Export Q&A</span>';
    badgeEl.addEventListener('click', togglePanel);
    document.body.appendChild(badgeEl);
    badgeEl.style.display = cfg.showBadge ? '' : 'none';
    updateBadge();
  }

  function previewRows() {
    const qs = sortedQuestions().slice(0, 25);
    const amap = new Map(Array.from(ANSWERS.values()).map((a) => [String(a.question_id), a]));
    if (!qs.length) return '<div class="ntsc-ex-empty">No questions captured yet.<br>Open a solution page and wait a few seconds, or click “Re-scan DOM”.</div>';
    const rows = qs.map((q) => {
      const a = amap.get(String(q.question_id)) || {};
      const verdict = a.is_correct === true ? '<span class="ntsc-ex-ok">✓</span>'
        : a.is_correct === false ? '<span class="ntsc-ex-bad">✗</span>'
        : '<span class="ntsc-ex-skip">—</span>';
      return '<tr><td>' + esc(q.question_number) + '</td>' +
        '<td>' + esc((q.question_text || '').slice(0, 90)) + (q.question_text && q.question_text.length > 90 ? '…' : '') + '</td>' +
        '<td>' + esc(q.correct_option_key || '—') + '</td>' +
        '<td>' + esc(a.user_option_key || '—') + '</td>' +
        '<td>' + verdict + '</td></tr>';
    }).join('');
    return '<div class="ntsc-ex-preview"><table class="ntsc-ex-table"><thead><tr><th>#</th><th>Question</th><th>Correct</th><th>Yours</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      (sortedQuestions().length > 25 ? '<div class="ntsc-ex-note">Showing first 25 of ' + sortedQuestions().length + '.</div>' : '');
  }

  function renderPanelBody() {
    if (!panelEl) return;
    const body = panelEl.querySelector('.ntsc-ex-body');
    if (!body) return;
    const hasData = QUESTIONS.size > 0;
    const withCorrect = sortedQuestions().filter((q) => q.correct_option_key).length;
    const withUser = sortedAnswers().filter((a) => a.user_option_key).length;
    body.innerHTML =
      '<div class="ntsc-ex-meta">' +
        (META.testName ? '<b>' + esc(META.testName) + '</b> · ' : '') +
        (META.examId ? 'exam <code>' + esc(META.examId) + '</code> · ' : '') +
        'schema v' + esc(SCHEMA_VERSION) + (META.capturedAt ? ' · captured ' + esc(META.capturedAt.slice(0, 19).replace('T', ' ')) : '') +
      '</div>' +
      '<div class="ntsc-ex-stats">' +
        '<div class="ntsc-ex-stat"><span>' + QUESTIONS.size + '</span><b>questions</b></div>' +
        '<div class="ntsc-ex-stat"><span>' + withCorrect + '</span><b>with correct ans</b></div>' +
        '<div class="ntsc-ex-stat"><span>' + withUser + '</span><b>with your ans</b></div>' +
        '<div class="ntsc-ex-stat"><span>' + CAPTURED.length + '</span><b>API payloads</b></div>' +
      '</div>' +
      '<div class="ntsc-ex-btns">' +
        '<button type="button" class="ntsc-ex-btn ntsc-ex-primary" data-act="qjson" ' + (hasData ? '' : 'disabled') + '>⬇ Questions JSON</button>' +
        '<button type="button" class="ntsc-ex-btn ntsc-ex-primary" data-act="ajson" ' + (hasData ? '' : 'disabled') + '>⬇ Answers JSON</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="qcsv" ' + (hasData ? '' : 'disabled') + '>⬇ Questions CSV</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="acsv" ' + (hasData ? '' : 'disabled') + '>⬇ Answers CSV</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="combined" ' + (hasData ? '' : 'disabled') + '>⬇ Combined JSON</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="all" ' + (hasData ? '' : 'disabled') + '>⬇ Download all</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="rescan">🔍 Re-scan DOM</button>' +
        '<button type="button" class="ntsc-ex-btn" data-act="raw" ' + (CAPTURED.length ? '' : 'disabled') + '>Raw capture</button>' +
        '<button type="button" class="ntsc-ex-btn ntsc-ex-danger" data-act="clear">Clear</button>' +
      '</div>' +
      previewRows() +
      '<div class="ntsc-ex-note">Files are standardised (schema v' + esc(SCHEMA_VERSION) + ') and join on <code>question_id</code> — open in Excel, pandas, Power BI, Anki or any LMS importer. Nothing is sent to the server.</div>';

    body.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', () => {
        const act = b.getAttribute('data-act');
        if (act === 'qjson') exportQuestionsJSON();
        else if (act === 'ajson') exportAnswersJSON();
        else if (act === 'qcsv') exportQuestionsCSV();
        else if (act === 'acsv') exportAnswersCSV();
        else if (act === 'combined') exportCombined();
        else if (act === 'all') exportAll();
        else if (act === 'raw') exportRaw();
        else if (act === 'clear') clearCapture();
        else if (act === 'rescan') {
          const n = scrapeDom();
          toast(n ? 'Re-scanned: ' + n + ' question(s) found' : 'No question cards found on this page');
          renderPanelBody();
        }
      });
    });
  }

  function openPanel() {
    if (!IS_TOP) return;
    if (panelEl) { renderPanelBody(); return; }
    panelOpen = true;
    panelEl = document.createElement('div');
    panelEl.className = 'ntsc-ex-panel';
    panelEl.innerHTML =
      '<div class="ntsc-ex-head"><b>📥 NTSC Solution Exporter</b>' +
      '<button type="button" class="ntsc-ex-x" aria-label="Close">×</button></div>' +
      '<div class="ntsc-ex-body"></div>';
    panelEl.querySelector('.ntsc-ex-x').addEventListener('click', closePanel);
    document.body.appendChild(panelEl);
    renderPanelBody();
  }

  function closePanel() {
    panelOpen = false;
    if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
    panelEl = null;
  }

  function togglePanel() {
    if (panelOpen) closePanel();
    else openPanel();
  }

  /* ======================================================================
   * 8. Lifecycle
   * ==================================================================== */
  function boot() {
    injectStyle();
    buildBadge();
    restore();
    updateBadge();
    if (cfg.autoScanDom && isSolutionPage()) {
      // Give the app a moment to render, then scrape; also re-scan once
      // more in case questions stream in.
      setTimeout(() => { try { scrapeDom(); } catch (e) { log('auto scrape error', e); } }, 1200);
      setTimeout(() => { try { scrapeDom(); } catch (e) {} }, 3500);
    }
    // Keep the badge honest as the page changes.
    setInterval(updateBadge, 2500);
    log('booted · solution page:', isSolutionPage(), '· captured:', QUESTIONS.size);
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('Open exporter panel', () => { openPanel(); });
    GM_registerMenuCommand('Download questions (JSON)', () => { if (QUESTIONS.size) exportQuestionsJSON(); else toast('No questions captured yet'); });
    GM_registerMenuCommand('Download answers (JSON)', () => { if (ANSWERS.size) exportAnswersJSON(); else toast('No answers captured yet'); });
    GM_registerMenuCommand('Download all files', () => { if (QUESTIONS.size) exportAll(); else toast('No questions captured yet'); });
    GM_registerMenuCommand('Re-scan DOM now', () => { const n = scrapeDom(); toast(n ? 'Found ' + n + ' question(s)' : 'No question cards found'); });
    GM_registerMenuCommand('Clear capture', () => { clearCapture(); });
  }

  document.addEventListener('keydown', (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === 'KeyE' || (e.key && e.key.toLowerCase() === 'e'))) {
      e.preventDefault();
      togglePanel();
    }
    if (panelOpen && e.key === 'Escape') closePanel();
  }, true);

  // Network hooks MUST be installed before the app bundle runs.
  try { installXhrHook(); } catch (e) { console.warn('[NTSC·Exporter] xhr hook failed', e); }
  try { installFetchHook(); } catch (e) { console.warn('[NTSC·Exporter] fetch hook failed', e); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
  registerMenu();
})();
