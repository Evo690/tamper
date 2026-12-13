// ==UserScript==
// @name         NTSC Solution Export — Questions & Answers → CSV/JSON
// @namespace    https://ntsc.narayanatalent.com/
// @version      1.0.0
// @description  Opens on an NTSC solution/result page, grabs every question plus the correct answer and your answer, and exports two standardised files (questions file + answers file) as CSV and JSON — ready for Excel, pandas, R, Google Sheets or any analysis platform. Auto-downloads when the page settles; floating panel for manual exports.
// @author       arena
// @license      MIT
// @icon         https://ntsc.narayanatalent.com/favicon.ico
// @updateURL    https://raw.githubusercontent.com/Evo690/tamper/main/ntsc-solution-export.user.js
// @downloadURL  https://raw.githubusercontent.com/Evo690/tamper/main/ntsc-solution-export.user.js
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
 WHAT IT DOES
 ---------------------------------------------------------------------------
 Open a solution / result-analysis page of the NTSC portal
 (ntsc.narayanatalent.com) and this script quietly collects every question
 it can see, together with

     · the question text (HTML stripped, entities decoded)
     · the answer options
     · the CORRECT answer
     · YOUR answer
     · verdict (correct / incorrect / unattempted), marks, explanation

 …then writes two standardised files:

     ntsc_<test>_questions_<stamp>.csv   ← one row per question
     ntsc_<test>_answers_<stamp>.csv     ← one row per question (answers)

 JSON variants of both files are one click away in the floating panel.
 All four formats share the same snake_case field names, so the files can
 be joined on `question_id` / `content_hash` and loaded anywhere.

 WHERE THE DATA COMES FROM (two independent sources)

   1. NETWORK (primary, survives any redesign of the visible DOM)
      The script wraps the page's XHR/fetch from document-start and watches
      every JSON response served under an *result / question / solution /
      answer / analysis* API path (GetResultAnalysis, GetQuestionAnalysis,
      GetAppearedResult, …). It walks the payload for arrays of
      question-shaped objects, maps ~40 known field spellings
      (questionText / question / ques / rightAnswer / givenAnswer /
      correctOptionId / isCorrect / selected …) onto one canonical record,
      and merges pages of questions as they stream in (no duplicates).

   2. DOM (filler, best-effort)
      While a solution view is on screen, question blocks in the page
      (`.question-box`, `.question-card`, `.question`, …) are scraped as a
      fallback for anything the network missed — e.g. text rendered only in
      the browser. DOM records merge into API records by content hash.

 Nothing is ever written back to the server; the script only reads.

 ---------------------------------------------------------------------------
 STANDARDISED FILE SCHEMA (v1.0) — for analysis elsewhere
 ---------------------------------------------------------------------------

 questions file — one row per question
   schema_version   "1.0"
   test_id          test / paper identifier (when known)
   test_name        e.g. "NTSC Merit Test - 3"
   exam_id          attempt identifier (when known)
   exported_at      ISO-8601 UTC timestamp of this export
   source_url       page the export was taken from
   seq              global capture order, 1..N (stable join key #1)
   question_id      API question id, else "h-<hash>" (stable join key #2)
   question_no      number shown on the paper (per subject, when known)
   content_hash     8-hex FNV-1a of the normalised question text
   subject          subject / section name (when known)
   section          finer grouping (when the API provides one)
   question_type    MCQ / numerical / … (when known)
   question_text    plain text, HTML tags stripped
   option_1..N      answer options in paper order (≥4 columns, A,B,C…)
   explanation      solution / explanation text (when known)

 answers file — one row per question, same key columns
   … schema_version, test_id, test_name, exam_id, exported_at, source_url,
     seq, question_id, question_no, content_hash, subject, question_type
   correct_answer   option key (A, B, C, …) when the question has options,
                    otherwise the literal answer text (e.g. "42")
   user_answer      same convention; empty when you did not answer
   is_correct       1 | 0 | "" ("" = could not be determined)
   status           correct | incorrect | unattempted | answered | unknown
   marks_obtained   marks you got (when known)
   marks_possible   max marks for the question (when known)
   time_taken       time as provided by the API (seconds or clock string)

   CSV: UTF-8 **with BOM** (Excel-friendly), CRLF line endings, RFC-4180
        quoting — loads cleanly in Excel, Sheets, pandas `read_csv()`,
        R `read.csv()`, SPSS/CSV importers.
   JSON: { schema, schema_version, kind, generated_at, source_url, test,
           counts, fields, items[] } — self-describing, every field
           documented in `fields`.

 ---------------------------------------------------------------------------
 USAGE
 ---------------------------------------------------------------------------

   · Just open the solution page — after the questions settle (~2.5 s with
     no new data) the two CSV files download automatically (toggle in the
     panel / Tampermonkey menu).
   · Floating pill (bottom right, above the Force-Result badge):
       click            → panel with counts + export buttons
       Questions/Answers CSV · Questions/Answers JSON · All (CSV/JSON)
   · Tampermonkey menu: open panel, download all, toggle auto-download,
     toggle debug logging.
   · Console hook (also handy for manual imports):
       __NTSC_SOLUTION_EXPORT__.buildFiles()      → all four file contents
       __NTSC_SOLUTION_EXPORT__.state()           → captured questions
       __NTSC_SOLUTION_EXPORT__.ingest(payload)   → import a saved API JSON

 Runs happily next to ntsc-force-result.user.js (both hook XHR without
 fighting each other — this one only *reads* responses).
 ---------------------------------------------------------------------------
*/

(function () {
  'use strict';

  /* =====================================================================
   * 0. Config + storage
   * =================================================================== */
  const VERSION = '1.0.0';
  const SCHEMA_VERSION = '1.0';
  const CFG_KEY = 'ntscSolutionExportConfig';
  const DONE_KEY = 'ntscSolutionExportDone';

  const DEFAULTS = {
    autoDownload: true,   // auto-export once the data settles
    autoFormat: 'csv',    // 'csv' | 'json' | 'both' — what auto-download writes
    stableMs: 2500,       // quiet period before auto-export counts as "settled"
    showPill: true,       // floating pill
    domScrape: true,      // DOM fallback scraper
    debug: false
  };

  const cfg = Object.assign({}, DEFAULTS, loadJson(CFG_KEY, {}));

  function loadJson(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') return JSON.parse(GM_getValue(key, '')) || fallback;
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) || fallback) : fallback;
    } catch (e) { return fallback; }
  }
  function saveJson(key, value) {
    try {
      const raw = JSON.stringify(value);
      if (typeof GM_setValue === 'function') GM_setValue(key, raw);
      else localStorage.setItem(key, raw);
    } catch (e) { /* ignore */ }
  }
  const saveCfg = () => saveJson(CFG_KEY, cfg);

  function log(...args) {
    if (cfg.debug) console.log('%c[NTSC·Export]', 'color:#0a7d54;font-weight:600', ...args);
  }

  // Tampermonkey sandbox: XHR/fetch must be patched on the real page window.
  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* =====================================================================
   * 1. Text helpers
   * =================================================================== */
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();

  function decodeEntities(s) {
    if (!s || s.indexOf('&') === -1) return s;
    try {
      const ta = document.createElement('textarea');
      ta.innerHTML = s;
      return ta.value;
    } catch (e) {
      return String(s)
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
    }
  }

  /** Plain, analysis-friendly text: entities decoded, tags stripped.
      Inline tags (<b>, <i>, …) vanish without adding whitespace —
      `<b>"Apple"</b>,` must hash the same as the DOM's `"Apple",`.
      Only real breaks (<br>, </p>, </li>, …) become a space. */
  function cleanText(s) {
    if (s == null) return '';
    let out = String(s);
    if (typeof s === 'object') {
      try { out = JSON.stringify(s); } catch (e) { out = String(s); }
    }
    out = decodeEntities(out);
    out = out.replace(/<\s*(?:br\s*\/?|\/p|\/div|\/li|\/tr|\/h[1-6]|\/blockquote)\s*>/gi, ' ');
    out = out.replace(/<[^>]*>/g, '');
    out = decodeEntities(out); // second pass for double-escaped entities
    return out.replace(/\s+/g, ' ').trim();
  }

  /** 8-hex FNV-1a — stable content hash used as join key across exports. */
  function fnv1a(str) {
    let h = 0x811c9dc5;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function contentHashOf(text) {
    const t = norm(text);
    return t ? fnv1a(t) : '';
  }

  function slugify(s, max) {
    const out = String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max || 40)
      .replace(/-+$/, '');
    return out || 'test';
  }

  function stampNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  const isoNow = () => new Date().toISOString();

  /* =====================================================================
   * 2. Canonical store — meta + questions (deduped, merged)
   * =================================================================== */
  const META = {
    testId: '', testPaperId: '', examId: '', testName: '',
    studentName: '', attemptDate: '', rank: ''
  };

  /** uid → canonical record, insertion order = capture order */
  const STORE = new Map();
  /** content_hash → uid (secondary index for cross-source dedupe) */
  const HASH_INDEX = new Map();
  let autoSeq = 0;

  const storeListeners = [];
  const onStoreChange = (fn) => storeListeners.push(fn);
  function storeChanged(reason) {
    log('store:', reason, '→', STORE.size, 'question(s)');
    for (const fn of storeListeners) {
      try { fn(reason); } catch (e) { log('listener error', e); }
    }
  }

  function resetStore(reason) {
    STORE.clear();
    HASH_INDEX.clear();
    autoSeq = 0;
    log('store reset:', reason || '');
    storeChanged('reset');
  }

  /* =====================================================================
   * 3. Field mapping — many spellings → one canonical record
   * =================================================================== */
  const ck = (k) => String(k).toLowerCase().replace(/[_\-\s]/g, '');

  const KEY_CACHE = new WeakMap();
  function keyMap(obj) {
    let m = KEY_CACHE.get(obj);
    if (!m) {
      m = Object.create(null);
      for (const k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) m[ck(k)] = obj[k];
      }
      KEY_CACHE.set(obj, m);
    }
    return m;
  }

  /** First present, non-null value among priority-ordered (already compacted) keys. */
  function pick(obj, names) {
    if (!obj || typeof obj !== 'object') return undefined;
    const m = keyMap(obj);
    for (const n of names) {
      const v = m[n];
      if (v !== undefined && v !== null) return v;
    }
    return undefined;
  }

  /** Same, but skips booleans (a bare `correct: true` is a flag, not an answer). */
  function pickVal(obj, names) {
    if (!obj || typeof obj !== 'object') return undefined;
    const m = keyMap(obj);
    for (const n of names) {
      const v = m[n];
      if (v !== undefined && v !== null && typeof v !== 'boolean') return v;
    }
    return undefined;
  }

  const K = {
    id: ['id', 'questionid', 'qid', 'questionuid', 'uniqueid', 'questionpaperquestionid', 'guid'],
    no: ['questionno', 'questionnumber', 'qno', 'qnumber', 'sno', 'serialno', 'serial',
      'sequenceno', 'sequence', 'qn', 'questionindex', 'index', 'orderno', 'order'],
    text: ['questiontext', 'question', 'questionname', 'questiondesc', 'ques', 'questext',
      'qtext', 'problemstatement', 'statement', 'prompt', 'description', 'problem',
      'title', 'text'],
    subject: ['subjectname', 'subject', 'sectionname', 'section', 'chaptername', 'chapter',
      'topicname', 'topic', 'module'],
    type: ['questiontype', 'qtype', 'typeofquestion', 'answertype', 'type'],
    options: ['options', 'optiondata', 'optionlist', 'optiondetails', 'optionitems',
      'optionsdata', 'choices', 'choicedata', 'choicelist', 'answeroptions', 'mcqoptions'],
    explanation: ['explanation', 'explanationtext', 'solutiontext', 'solutiondescription',
      'answerexplanation', 'solution', 'justification', 'detail', 'concept'],
    correct: ['correctanswer', 'rightanswer', 'correctans', 'correctoptiontext',
      'correctchoice', 'correctresponse', 'answerkey', 'expectedanswer', 'keyanswer',
      'correctoptionid', 'correctanswerid', 'answeroptionid', 'correctid', 'rightoptionid',
      'correct', 'answer', 'officialanswer'],
    user: ['givenanswer', 'selectedanswer', 'studentanswer', 'useranswer', 'youranswer',
      'chosenanswer', 'markedanswer', 'userresponse', 'selectedoptiontext',
      'selectedoptionid', 'givenoptionid', 'useroptionid', 'chosenoptionid',
      'markedoptionid', 'selectedid', 'givenid', 'selectedchoice', 'chosenoption',
      'attemptedanswer', 'myanswer', 'response', 'selected', 'given'],
    status: ['questionstatus', 'resultstatus', 'attemptstatus', 'responsestatus',
      'evaluationstatus', 'verdict', 'outcome', 'status'],
    isCorrect: ['iscorrect', 'isright', 'isanswercorrect', 'iscorrectanswer',
      'evaluatedcorrect', 'answeriscorrect'],
    attempted: ['isattempted', 'isanswered', 'isresponded', 'attempted', 'answered'],
    marksObtained: ['marksobtained', 'obtainedmarks', 'markscored', 'scoredmarks',
      'earnedmarks', 'positivemarks', 'actualmarks', 'obtained', 'score'],
    marksPossible: ['maxmarks', 'totalmarks', 'fullmarks', 'marksofquestion',
      'markspossible', 'possiblemarks', 'allottedmarks', 'allotedmarks', 'marks'],
    time: ['timetaken', 'timespent', 'timetakenseconds', 'timeconsumed', 'duration', 'time']
  };
  // compact all key lists once
  for (const kk of Object.keys(K)) K[kk] = K[kk].map(ck);

  const OPT_TEXT = ['optiontext', 'text', 'label', 'description', 'content', 'value',
    'option', 'name', 'caption'].map(ck);
  const OPT_ID = ['optionid', 'id', 'optionvalue', 'value', 'optionkey', 'key'].map(ck);
  const OPT_CORRECT = ['iscorrect', 'isright', 'correct', 'isanswer', 'iskey',
    'optionstatus', 'status'].map(ck);
  const OPT_USER = ['isselected', 'isselect', 'isuserselected', 'ismarked', 'selected',
    'chosen', 'ischosen', 'isattempted', 'userselected', 'ispicked', 'picked'].map(ck);

  const LETTER = (i) => String.fromCharCode(65 + i); // 0 → A

  function truthy(v) {
    if (v === true) return true;
    if (v == null || v === false) return false;
    if (typeof v === 'number') return v === 1;
    const s = String(v).trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === 'y' || s === '1' ||
      s === 'correct' || s === 'right' || s === 'selected' || s === 'selectedanswer';
  }

  /** Map a free-form status string onto our vocabulary (null = no opinion). */
  function statusFrom(v) {
    if (v === true) return 'correct';
    if (v == null || v === false || v === '') return null;
    const s = norm(v);
    if (!s) return null;
    if (/incorrect|in-?correct|wrong|not\s*correct/.test(s)) return 'incorrect';
    if (/correct|right/.test(s)) return 'correct';
    if (/unattempted|unanswered|skipped|not\s*attempted|not\s*answered|blank/.test(s)) return 'unattempted';
    if (/attempted|answered/.test(s)) return 'answered';
    return null;
  }

  /**
   * Resolve an answer value (letter, id, number, text, object) against the
   * option list → { key: 'A'..'H' | '', raw: 'literal value' }.
   */
  function normalizeAnswer(value, options) {
    const none = { key: '', raw: '' };
    if (value == null || value === '' || typeof value === 'boolean') return none;

    if (typeof value === 'object') {
      const m = keyMap(value);
      // prefer id-ish, then text-ish fields inside the object
      for (const n of ['optionid', 'id', 'optionvalue', 'option', 'value', 'answer', 'optiontext', 'text', 'key']) {
        const v = m[ck(n)];
        if (v !== undefined && v !== null && typeof v !== 'boolean') {
          const r = normalizeAnswer(v, options);
          if (r.key || r.raw) return r;
        }
      }
      return none;
    }

    const s = String(value).trim();
    if (!s) return none;

    if (options && options.length) {
      // 1) match by option id
      for (let i = 0; i < options.length; i++) {
        if (options[i].id != null && String(options[i].id) === s) {
          return { key: options[i].key || LETTER(i), raw: options[i].text || s };
        }
      }
      // 2) match by option text
      const ns = norm(s);
      for (let i = 0; i < options.length; i++) {
        if (options[i].text && norm(options[i].text) === ns) {
          return { key: options[i].key || LETTER(i), raw: options[i].text };
        }
      }
      // 3) single letter A..H
      if (/^[A-Ha-h]$/.test(s)) {
        const idx = s.toUpperCase().charCodeAt(0) - 65;
        if (idx < options.length) {
          const opt = options[idx];
          return { key: opt.key || LETTER(idx), raw: opt.text || s };
        }
        return { key: s.toUpperCase(), raw: s };
      }
    } else if (/^[A-Ha-h]$/.test(s)) {
      return { key: s.toUpperCase(), raw: s };
    }

    return { key: '', raw: s };
  }

  /** Normalise one raw option entry → { key, id, text, raw }. */
  function mapOption(opt, index) {
    if (opt == null) return null;
    if (typeof opt !== 'object') {
      const text = cleanText(opt);
      return { key: LETTER(index), id: '', text, raw: String(opt), correct: null, user: null };
    }
    const m = keyMap(opt);
    let text = '';
    for (const n of OPT_TEXT) {
      const v = m[n];
      if (v !== undefined && v !== null && typeof v !== 'boolean') { text = cleanText(v); break; }
    }
    let id = '';
    for (const n of OPT_ID) {
      const v = m[n];
      if (v !== undefined && v !== null && typeof v !== 'boolean') { id = String(v); break; }
    }
    // explicit option key/label like "(b)" / "B."
    let key = '';
    const explicit = pickVal(opt, ['optionkey', 'key', 'letter', 'optionletter']);
    if (explicit != null && /^[A-Ha-h]$/.test(String(explicit).trim())) {
      key = String(explicit).trim().toUpperCase();
    }
    // "B. Mars" style prefixes carry their own key
    if (!key && text) {
      const mm = text.match(/^\s*[\(\[]?([A-Ha-h])[\)\].:-]\s+(.*)$/);
      if (mm) { key = mm[1].toUpperCase(); text = mm[2].trim(); }
    }
    if (!key) key = LETTER(index);

    let correct = null;
    for (const n of OPT_CORRECT) {
      const v = m[n];
      if (v === undefined || v === null) continue;
      if (n === 'status' || n === 'optionstatus') {
        const st = statusFrom(v);
        if (st) { correct = st === 'correct'; break; }
        continue;
      }
      correct = truthy(v);
      break;
    }
    let user = null;
    for (const n of OPT_USER) {
      const v = m[n];
      if (v === undefined || v === null) continue;
      user = truthy(v);
      break;
    }
    return { key, id, text, raw: text || String(opt), correct, user };
  }

  function mapOptions(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const o = mapOption(raw[i], i);
      if (o) out.push(o);
    }
    return out;
  }

  /**
   * Raw question object → canonical record (fields all filled or '').
   * ctx: { subject } inherited from the walk.
   */
  function mapQuestion(raw, ctx) {
    const q = raw && typeof raw === 'object' ? raw : {};
    const inheritedSubject = (ctx && ctx.subject) || '';

    const text = cleanText(pickVal(q, K.text));
    const subject = cleanText(pickVal(q, K.subject)) || inheritedSubject;
    const section = cleanText(pickVal(q, ['sectionname', 'subsection', 'category', 'blockname']));
    const type = cleanText(pickVal(q, K.type));

    let options = mapOptions(pickVal(q, K.options));

    // answer fields (resolved against options → key letters where possible)
    const correct = normalizeAnswer(pickVal(q, K.correct), options);
    const user = normalizeAnswer(pickVal(q, K.user), options);

    // option-level flags as fallback
    if (!correct.key && options.some((o) => o.correct === true)) {
      const o = options.find((x) => x.correct === true);
      correct.key = o.key; correct.raw = correct.raw || o.text;
    }
    if (!user.key && options.some((o) => o.user === true)) {
      const o = options.find((x) => x.user === true);
      user.key = o.key; user.raw = user.raw || o.text;
    }

    // verdict
    let status = statusFrom(pickVal(q, K.status));
    const isCorrectFlag = pickVal(q, K.isCorrect);
    if (!status && typeof isCorrectFlag === 'boolean') {
      status = isCorrectFlag ? 'correct' : 'incorrect';
    }
    const attemptedFlag = pick(q, K.attempted);
    if (!status) {
      if (user.key || user.raw) {
        if (correct.key || correct.raw) {
          const a = user.key || norm(user.raw);
          const b = correct.key || norm(correct.raw);
          status = a === b ? 'correct' : 'incorrect';
        } else {
          status = 'answered';
        }
      } else if (attemptedFlag !== undefined && !truthy(attemptedFlag)) {
        status = 'unattempted';
      } else if (attemptedFlag !== undefined && truthy(attemptedFlag)) {
        status = 'answered';
      } else {
        status = 'unknown';
      }
    }
    if (status === 'answered' && !user.key && !user.raw) status = 'unattempted';

    let isCorrect = null;
    if (status === 'correct') isCorrect = true;
    else if (status === 'incorrect') isCorrect = false;

    const idRaw = pickVal(q, K.id);
    const id = idRaw != null && idRaw !== '' ? String(idRaw) : '';

    const noRaw = pickVal(q, K.no);
    let no = '';
    if (noRaw != null && noRaw !== '' && !Array.isArray(noRaw)) {
      const n = Number(noRaw);
      no = Number.isFinite(n) ? String(n) : cleanText(noRaw);
    }

    const explanation = cleanText(pickVal(q, K.explanation));
    const marksObtainedRaw = pickVal(q, K.marksObtained);
    const marksPossibleRaw = pickVal(q, K.marksPossible);
    const timeRaw = pickVal(q, K.time);

    const hash = contentHashOf(text);

    return {
      id, no, subject, section, type, text, hash,
      options,
      correctKey: correct.key, correctRaw: correct.raw,
      userKey: user.key, userRaw: user.raw,
      status, isCorrect,
      marksObtained: marksObtainedRaw != null ? String(marksObtainedRaw) : '',
      marksPossible: marksPossibleRaw != null ? String(marksPossibleRaw) : '',
      timeTaken: timeRaw != null ? String(timeRaw) : '',
      explanation,
      source: (ctx && ctx.source) || 'network',
      filled: 0
    };
  }

  /* ---- does this object look like a question? ------------------------- */
  const Q_TEXT_KEYS = ['questiontext', 'question', 'questionname', 'questiondesc', 'ques',
    'questext', 'qtext', 'problemstatement', 'statement', 'prompt', 'description', 'problem']
    .map(ck);
  const Q_NO_KEYS = ['questionno', 'questionnumber', 'qno', 'qnumber', 'sno', 'serialno',
    'qn', 'questionindex'].map(ck);
  const Q_ID_KEYS = ['questionid', 'qid', 'questionuid'].map(ck);
  const ANS_KEYS = ['correctanswer', 'rightanswer', 'givenanswer', 'selectedanswer',
    'useranswer', 'youranswer', 'correctoptionid', 'answer', 'status', 'iscorrect',
    'selectedoptionid', 'chosenanswer'].map(ck);

  function hasAnyKey(obj, names) {
    const m = keyMap(obj);
    for (const n of names) if (m[n] !== undefined && m[n] !== null) return true;
    return false;
  }

  function isQuestionLike(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (hasAnyKey(o, Q_TEXT_KEYS)) return true;
    const hasOpts = (() => {
      const m = keyMap(o);
      return ['options', 'optiondata', 'optionlist', 'choices', 'answeroptions', 'option']
        .some((n) => Array.isArray(m[n]) && m[n].length > 0);
    })();
    if (hasOpts && hasAnyKey(o, ANS_KEYS)) return true;
    if (hasAnyKey(o, Q_ID_KEYS) && (hasOpts || hasAnyKey(o, ANS_KEYS) || hasAnyKey(o, Q_NO_KEYS))) return true;
    if (hasAnyKey(o, Q_NO_KEYS) && (hasOpts || hasAnyKey(o, ANS_KEYS))) return true;
    return false;
  }

  /* =====================================================================
   * 4. Ingest — walk payloads, map questions, merge into the store
   * =================================================================== */
  function mergeIntoStore(rec) {
    if (!rec) return false;

    // dedupe: uid first, content hash second (API id vs DOM text)
    let uid = rec.id ? 'id:' + rec.id : (rec.hash ? 'h:' + rec.hash : 'auto:' + (++autoSeq));
    let existing = STORE.get(uid);

    if (!existing && rec.hash) {
      const alt = HASH_INDEX.get(rec.hash);
      if (alt) {
        existing = STORE.get(alt);
        // upgrade a synthetic uid to a real API id when one arrives
        if (existing && alt.startsWith('h:') && rec.id) {
          STORE.delete(alt);
          uid = 'id:' + rec.id;
          existing.id = rec.id;
          STORE.set(uid, existing);
          if (existing.hash) HASH_INDEX.set(existing.hash, uid);
        } else if (existing) {
          uid = alt;
        }
      }
    }

    if (!existing) {
      rec.filled = countFilled(rec);
      STORE.set(uid, rec);
      if (rec.hash) HASH_INDEX.set(rec.hash, uid);
      return true;
    }

    // merge: first writer wins per field, network beats DOM
    let changed = false;
    const fields = ['id', 'no', 'subject', 'section', 'type', 'text', 'correctKey',
      'correctRaw', 'userKey', 'userRaw', 'status', 'marksObtained', 'marksPossible',
      'timeTaken', 'explanation'];
    for (const f of fields) {
      if ((existing[f] === '' || existing[f] == null) && rec[f] !== '' && rec[f] != null) {
        existing[f] = rec[f];
        changed = true;
      }
    }
    if (!existing.options.length && rec.options.length) {
      existing.options = rec.options;
      changed = true;
    }
    if (existing.isCorrect == null && rec.isCorrect != null) {
      existing.isCorrect = rec.isCorrect;
      changed = true;
    }
    if (rec.source === 'network' && existing.source === 'dom') {
      existing.source = 'network';
      changed = true;
    }
    if (rec.hash && !existing.hash) {
      existing.hash = rec.hash;
      HASH_INDEX.set(rec.hash, uid);
      changed = true;
    }
    existing.filled = countFilled(existing);
    return changed;
  }

  function countFilled(r) {
    let n = 0;
    if (r.text) n++;
    if (r.options.length) n++;
    if (r.correctKey || r.correctRaw) n++;
    if (r.userKey || r.userRaw) n++;
    if (r.status && r.status !== 'unknown') n++;
    if (r.subject) n++;
    if (r.explanation) n++;
    if (r.marksPossible) n++;
    return n;
  }

  /** Find arrays of question-shaped objects anywhere in the payload.
      Recursive, document-order walk so exported seq matches paper order. */
  function collectQuestionArrays(root) {
    const found = [];
    const visited = new Set();
    let budget = 400000;

    function walk(node, depth, subject) {
      if (node == null || depth > 14 || budget <= 0) return;
      budget--;

      if (Array.isArray(node)) {
        if (!node.length || visited.has(node)) return;
        visited.add(node);
        let qCount = 0;
        for (const it of node) if (isQuestionLike(it)) qCount++;
        const enough = qCount > 0 &&
          (qCount === node.length || qCount >= Math.max(3, Math.ceil(node.length * 0.6)));
        if (enough) found.push({ items: node, subject });
        for (const it of node) walk(it, depth + 1, subject);
        return;
      }

      if (typeof node === 'object') {
        const sub = cleanText(pickVal(node, ['subjectname', 'subject', 'sectionname', 'section'])) || subject;
        for (const k in node) {
          if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
          budget--;
          if (budget <= 0) return;
          walk(node[k], depth + 1, sub);
        }
        return;
      }

      // stringified JSON blobs (some .NET endpoints nest payloads as text)
      if (typeof node === 'string' && depth < 12) {
        const s = node.trim();
        if ((s.startsWith('[') || s.startsWith('{')) && s.length > 20 && s.length < 8e6) {
          try { walk(JSON.parse(s), depth + 1, subject); } catch (e) { /* not JSON */ }
        }
      }
    }

    walk(root, 0, '');
    return found;
  }

  /** Shallow meta harvest from a response (+ request context). */
  function harvestMeta(json, ctx) {
    if (!json || typeof json !== 'object') return;
    const bags = [];
    const d = json.data;
    bags.push(json);
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      bags.push(d);
      if (d.result && typeof d.result === 'object' && !Array.isArray(d.result)) bags.push(d.result);
      if (Array.isArray(d.result) && d.result[0] && typeof d.result[0] === 'object') bags.push(d.result[0]);
    }

    const setIf = (field, value) => {
      const v = cleanText(value);
      if (v && !META[field]) META[field] = v;
    };
    const setNum = (field, value) => {
      if (value == null || value === '' || Array.isArray(value)) return;
      if (!META[field]) META[field] = String(value);
    };

    let incoming = {};
    for (const b of bags) {
      const testName = pickVal(b, ['testname', 'testtitle', 'papername', 'examname', 'testpapername']);
      const student = pickVal(b, ['studentname', 'studentfullname', 'fullname', 'candidate name', 'candidatename']);
      const examId = pickVal(b, ['examid', 'studentexamid', 'appearedexamid']);
      const paperId = pickVal(b, ['testpaperid', 'paperid', 'testid']);
      const testId = pickVal(b, ['testid']);
      const attempt = pickVal(b, ['attemptdate', 'testdate', 'appearedon', 'examdate']);
      const rank = pickVal(b, ['rank', 'rankposition', 'ranked']);

      if (testName) { setIf('testName', testName); incoming.testName = cleanText(testName); }
      if (student) { setIf('studentName', student); }
      if (examId != null && examId !== '') {
        if (!incoming.examId) incoming.examId = String(examId);
        setNum('examId', examId);
      }
      if (paperId != null && paperId !== '') {
        if (!incoming.testPaperId) incoming.testPaperId = String(paperId);
        setNum('testPaperId', paperId);
      }
      if (testId != null && testId !== '' && !incoming.testId) incoming.testId = String(testId);
      if (attempt) { setIf('attemptDate', attempt); }
      if (rank != null && rank !== '') setNum('rank', rank);
    }

    // request side: exam id in the URL, test id in the body
    if (ctx) {
      const mU = String(ctx.url || '').match(/GetResultAnalysis\/(\d+)/i) ||
        String(ctx.url || '').match(/GetStudentResult\/(\d+)/i);
      if (mU && !incoming.examId) { incoming.examId = mU[1]; setNum('examId', mU[1]); }
      if (ctx.body) {
        try {
          const b = typeof ctx.body === 'string' ? JSON.parse(ctx.body) : ctx.body;
          if (b && b.id != null && /appearedresult|getscheduleexam|\/gettests/i.test(String(ctx.url))) {
            if (!incoming.testId) incoming.testId = String(b.id);
          }
        } catch (e) { /* not JSON body */ }
      }
    }

    maybeResetIdentity(incoming);
    if (!META.testId && incoming.testId) META.testId = incoming.testId;
  }

  /** A different exam/paper arriving means the store must start fresh. */
  function maybeResetIdentity(incoming) {
    const idsChanged =
      (incoming.examId && META.examId && incoming.examId !== META.examId) ||
      (incoming.testPaperId && META.testPaperId && incoming.testPaperId !== META.testPaperId);
    const noIds = !(incoming.examId || META.examId || incoming.testPaperId || META.testPaperId);
    const nameChanged = noIds && incoming.testName && META.testName &&
      norm(incoming.testName) !== norm(META.testName);
    if (STORE.size && (idsChanged || nameChanged)) {
      resetStore('new test identity (' + (incoming.testName || incoming.examId || incoming.testPaperId || '') + ')');
      META.testName = '';
      META.examId = '';
      META.testPaperId = '';
      META.testId = '';
    }
  }

  /**
   * Entry point for one JSON response.
   * @param {*} json    parsed payload
   * @param {string} url request url (gate + meta)
   * @param {string|null} body request body (meta)
   * @returns {number} questions added
   */
  function ingest(json, url, body) {
    if (!json || typeof json !== 'object') return 0;
    const ctx = { url: url || '', body: body || null, source: 'network' };
    harvestMeta(json, ctx);

    const arrays = collectQuestionArrays(json);
    let added = 0;
    for (const arr of arrays) {
      for (const raw of arr.items) {
        const rec = mapQuestion(raw, { subject: arr.subject, source: 'network' });
        if (!rec.text && !rec.options.length && !rec.correctRaw && !rec.userRaw) continue;
        if (mergeIntoStore(rec)) added++;
      }
    }
    if (added) storeChanged('network:' + (url || '').split('/').pop());
    else log('ingested payload with no new questions', url);
    return added;
  }

  /* =====================================================================
   * 5. Capture gate — which responses may contain questions?
   * =================================================================== */
  // any API path mentioning result / question / solution / answer / analysis
  const CAPTURE_RX = /\/api\/.*(result|question|solution|answer|analysis)/i;

  function solutionLikeUrl() {
    return /solution|answer[-_ ]?key|question[-_ ]?analysis|q[-_ ]?analysis|result[-_ ]?analysis/i
      .test(String(location.href || ''));
  }

  const SOL_SEL = [
    '[class*="solution" i]', '[id*="solution" i]',
    '[class*="answer-key" i]', '[class*="answerkey" i]',
    '[class*="question-analysis" i]', '[class*="questionanalysis" i]',
    '[class*="q-analysis" i]', '[class*="result-analysis" i]',
    '[class*="answerKey" i]'
  ].join(',');

  let solDomCached = { at: 0, val: false };
  function solutionLikeDom() {
    const now = Date.now();
    if (now - solDomCached.at < 1500) return solDomCached.val;
    let v = false;
    try { v = !!document.querySelector(SOL_SEL); } catch (e) { v = false; }
    solDomCached = { at: now, val: v };
    return v;
  }

  const solutionLike = () => solutionLikeUrl() || solutionLikeDom();

  function shouldCapture(url) {
    if (!url) return false;
    if (CAPTURE_RX.test(url)) return true;
    return solutionLike();
  }

  /* =====================================================================
   * 6. Network hooks (XHR load listener + fetch wrapper) — read-only
   * =================================================================== */
  function considerPayload(json, url, body) {
    try {
      if (!shouldCapture(url)) return;
      ingest(json, url, body);
    } catch (e) {
      log('ingest error', e, url);
    }
  }

  function parseMaybe(text) {
    if (typeof text !== 'string') return null;
    const t = text.trim();
    if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  function installXhrHook() {
    const XHR = PAGE.XMLHttpRequest || window.XMLHttpRequest;
    if (!XHR || !XHR.prototype) return;
    const proto = XHR.prototype;
    if (proto.__ntscExHooked) return;
    proto.__ntscExHooked = true;

    const origOpen = proto.open;
    const origSend = proto.send;

    proto.open = function (method, url) {
      try {
        this.__exUrl = typeof url === 'string' ? url : String(url);
        this.__exMethod = method;
      } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };

    proto.send = function (body) {
      try {
        const self = this;
        const url = self.__exUrl || '';
        const reqBody = typeof body === 'string' ? body : null;
        if (url && shouldCapture(url)) {
          self.addEventListener('load', function onExLoad() {
            try {
              self.removeEventListener('load', onExLoad);
              let json = null;
              const rt = self.responseType;
              if (rt === 'json' && self.response && typeof self.response === 'object') {
                json = self.response;
              } else if (rt === '' || rt === 'text') {
                json = parseMaybe(self.responseText);
              }
              if (json) considerPayload(json, url, reqBody);
            } catch (e) {
              log('xhr load error', e);
            }
          });
        }
      } catch (e) {
        log('xhr send hook error', e);
      }
      return origSend.apply(this, arguments);
    };
  }

  function installFetchHook() {
    if (typeof PAGE.fetch !== 'function') return;
    const origFetch = PAGE.fetch;
    if (origFetch.__ntscExHooked) return;

    const patched = function (input, init) {
      let url = '';
      try {
        url = typeof input === 'string' ? input
          : (input && (input.url || String(input))) || '';
      } catch (e) { url = ''; }
      const reqBody = init && typeof init.body === 'string' ? init.body : null;
      const p = origFetch.apply(this, arguments);
      if (!url || !CAPTURE_RX.test(url)) return p; // only mirror API-result calls

      return p.then(async (res) => {
        try {
          const clone = res.clone();
          const text = await clone.text();
          const json = parseMaybe(text);
          if (json) considerPayload(json, url, reqBody);
        } catch (e) {
          log('fetch capture error', e);
        }
        return res;
      });
    };
    patched.__ntscExHooked = true;
    PAGE.fetch = patched;
  }

  /* =====================================================================
   * 7. DOM fallback scraper — question blocks in the solution view
   * =================================================================== */
  const QBLOCK_SEL = [
    '[class*="question-box" i]', '[class*="question-card" i]', '[class*="question-item" i]',
    '[class*="question-block" i]', '[class*="question-wrap" i]', '[class*="single-question" i]',
    '[class*="ques-box" i]', '[class*="ques-card" i]', '[class*="questionContainer" i]',
    '.question'
  ].join(',');

  const OPT_SEL = '[class*="option" i]';
  const QTEXT_SEL = [
    '[class*="question-text" i]', '[class*="questiontext" i]', '[class*="q-text" i]',
    '[class*="ques-text" i]', '[class*="statement" i]'
  ].join(',');
  const QNO_SEL = [
    '[class*="q-no" i]', '[class*="qno" i]', '[class*="q-number" i]', '[class*="qnum" i]',
    '[class*="question-no" i]', '[class*="question-number" i]', '[class*="q-index" i]'
  ].join(',');
  const MARK_CORRECT_SEL = '[class*="correct" i],[class*="right-answer" i],[class*="answer-key" i]';
  const MARK_USER_SEL = '[class*="your-answer" i],[class*="selected-answer" i],[class*="chosen" i],[class*="your-answer" i]';

  function scrapeDomSolutions() {
    if (!cfg.domScrape) return 0;
    if (!solutionLike()) return 0;

    let containers = [];
    try { containers = Array.from(document.querySelectorAll(SOL_SEL)); } catch (e) { return 0; }
    if (!containers.length) return 0;

    // question blocks: deepest candidates that still look like questions
    let blocks = [];
    const seen = new Set();
    for (const c of containers) {
      let list = [];
      try { list = Array.from(c.querySelectorAll(QBLOCK_SEL)); } catch (e) { continue; }
      for (const b of list) {
        if (!seen.has(b)) { seen.add(b); blocks.push(b); }
      }
      if (c.matches && c.matches(QBLOCK_SEL) && !seen.has(c)) { seen.add(c); blocks.push(c); }
    }
    // drop wrappers that contain other candidates (keep one block per question)
    blocks = blocks.filter((b) => !blocks.some((o) => o !== b && b.contains(o)));

    let added = 0;
    for (const block of blocks) {
      try {
        const rec = scrapeBlock(block);
        if (rec && mergeIntoStore(rec)) added++;
      } catch (e) {
        log('dom block error', e);
      }
    }
    if (added) storeChanged('dom');
    return added;
  }

  function scrapeBlock(block) {
    // require something question-ish inside before treating it as one
    if (!block.querySelector(QTEXT_SEL + ',' + OPT_SEL + ',' + QNO_SEL + ',' + MARK_CORRECT_SEL)) {
      // long free text still counts
      const t = cleanText(block.textContent);
      if (t.length < 20) return null;
    }

    // question number
    let no = '';
    const noAttr = block.getAttribute('data-qno') || block.getAttribute('data-q-number') ||
      block.getAttribute('data-question-no');
    if (noAttr && /^\d+$/.test(noAttr)) no = noAttr;
    if (!no) {
      const noEl = (() => {
        try { return block.querySelector(QNO_SEL); } catch (e) { return null; }
      })();
      if (noEl) {
        const m = cleanText(noEl.textContent).match(/(\d{1,4})/);
        if (m) no = m[1];
      }
    }
    if (!no) {
      const m = cleanText(block.textContent).match(/^\s*Q?\s*\.?\s*(\d{1,4})\s*[).]/i);
      if (m) no = m[1];
    }

    // question text
    let text = '';
    const textEl = (() => {
      try { return block.querySelector(QTEXT_SEL); } catch (e) { return null; }
    })();
    if (textEl) text = cleanText(textEl.textContent);
    if (!text) {
      const clone = block.cloneNode(true);
      clone.querySelectorAll(
        OPT_SEL + ',' + QNO_SEL + ',' + MARK_CORRECT_SEL + ',' + MARK_USER_SEL +
        ',[class*="solution" i],[class*="answer" i],[class*="explanation" i],[class*="footer" i]'
      ).forEach((el) => el.remove());
      text = cleanText(clone.textContent);
      // strip a leading "Q.12 " style prefix
      text = text.replace(/^\s*Q?\s*\.?\s*\d{1,4}\s*[).:-]\s*/i, '');
    }
    if (!text || text.length < 3) return null;

    // options (keep only those belonging to THIS block)
    let optEls = [];
    try {
      optEls = Array.from(block.querySelectorAll(OPT_SEL))
        .filter((el) => {
          const owner = el.closest(QBLOCK_SEL);
          return owner === block;
        });
    } catch (e) { optEls = []; }

    const options = [];
    let correctKey = '', userKey = '';
    for (let i = 0; i < optEls.length; i++) {
      const el = optEls[i];
      const o = mapOption(cleanText(el.textContent), i);
      if (!o || (!o.text && !o.key)) continue;
      const cls = String(el.className || '');
      if (/\b(correct|right|answer-key|correct-answer)\b/i.test(cls)) {
        correctKey = o.key;
      }
      if (/\b(selected|chosen|marked|your|user|picked|active)\b/i.test(cls)) {
        userKey = o.key;
      }
      const input = el.querySelector ? el.querySelector('input:checked') : null;
      if (input && !userKey) userKey = o.key;
      options.push(o);
    }

    // standalone markers, e.g. "Correct Answer: B" / "Your answer: C"
    if (!correctKey) {
      const el = safeQuery(block, MARK_CORRECT_SEL);
      if (el) correctKey = answerLetterFromText(cleanText(el.textContent), 'correct');
    }
    if (!userKey) {
      const el = safeQuery(block, MARK_USER_SEL);
      if (el) userKey = answerLetterFromText(cleanText(el.textContent), 'user');
    }

    const correct = normalizeAnswer(correctKey, options);
    const user = normalizeAnswer(userKey, options);

    let status = 'unknown';
    if (user.key || user.raw) {
      if (correct.key || correct.raw) {
        const a = user.key || norm(user.raw);
        const b = correct.key || norm(correct.raw);
        status = a === b ? 'correct' : 'incorrect';
      } else status = 'answered';
    } else {
      status = 'unattempted';
    }
    let isCorrect = null;
    if (status === 'correct') isCorrect = true;
    else if (status === 'incorrect') isCorrect = false;

    const subject = cleanText(
      (block.closest('[class*="subject" i]') || {}).textContent || ''
    ).slice(0, 60);

    const hash = contentHashOf(text);
    return {
      id: '', no, subject, section: '', type: '', text, hash,
      options,
      correctKey: correct.key, correctRaw: correct.raw,
      userKey: user.key, userRaw: user.raw,
      status, isCorrect,
      marksObtained: '', marksPossible: '', timeTaken: '',
      explanation: '',
      source: 'dom',
      filled: 0
    };
  }

  function safeQuery(root, sel) {
    try { return root.querySelector(sel); } catch (e) { return null; }
  }

  /** "Correct Answer: B" / "Your answer: C" / "D) Jupiter" → 'B' etc. */
  function answerLetterFromText(text, kind) {
    const t = cleanText(text);
    if (!t) return '';
    const afterLabel = t.match(/(?:answer|choice|option)\s*[:\-]?\s*([A-Ha-h])\b/i);
    if (afterLabel) return afterLabel[1].toUpperCase();
    if (kind === 'correct' || kind === 'user') {
      const bare = t.match(/\b([A-Ha-h])\b/);
      if (bare && t.length <= 60) return bare[1].toUpperCase();
    }
    return '';
  }

  /* =====================================================================
   * 8. Export builders — the standardised files
   * =================================================================== */
  const Q_COLS = [
    'schema_version', 'test_id', 'test_name', 'exam_id', 'exported_at', 'source_url',
    'seq', 'question_id', 'question_no', 'content_hash', 'subject', 'section',
    'question_type', 'question_text'
  ];
  const Q_TAIL_COLS = ['explanation'];
  const A_COLS = [
    'schema_version', 'test_id', 'test_name', 'exam_id', 'exported_at', 'source_url',
    'seq', 'question_id', 'question_no', 'content_hash', 'subject', 'question_type',
    'correct_answer', 'user_answer', 'is_correct', 'status', 'marks_obtained',
    'marks_possible', 'time_taken'
  ];

  function orderedQuestions() {
    return Array.from(STORE.values());
  }

  /** Stable join keys + seq, shared by both files. */
  function keyFields(rec, seq) {
    return {
      schema_version: SCHEMA_VERSION,
      test_id: META.testId || META.testPaperId || '',
      test_name: META.testName || '',
      exam_id: META.examId || '',
      exported_at: isoNow(),
      source_url: String(location.href || ''),
      seq: String(seq),
      question_id: rec.id ? String(rec.id) : (rec.hash ? 'h-' + rec.hash : 'q-' + seq),
      question_no: rec.no || '',
      content_hash: rec.hash || '',
      subject: rec.subject || '',
      question_type: rec.type || ''
    };
  }

  function optionColumnCount(recs) {
    let max = 4;
    for (const r of recs) if (r.options.length > max) max = r.options.length;
    return max;
  }

  function questionsRows() {
    const recs = orderedQuestions();
    const nOpts = optionColumnCount(recs);
    const optCols = [];
    for (let i = 1; i <= nOpts; i++) optCols.push('option_' + i);
    const header = Q_COLS.concat(optCols, Q_TAIL_COLS);
    const rows = recs.map((rec, i) => {
      const kf = keyFields(rec, i + 1);
      const row = {};
      for (const c of Q_COLS) row[c] = kf[c] !== undefined ? kf[c] : '';
      row.section = rec.section || '';
      row.question_text = rec.text || '';
      for (let j = 0; j < nOpts; j++) {
        row['option_' + (j + 1)] = rec.options[j] ? rec.options[j].text : '';
      }
      row.explanation = rec.explanation || '';
      return row;
    });
    return { header, rows };
  }

  function answersRows() {
    const recs = orderedQuestions();
    const rows = recs.map((rec, i) => {
      const kf = keyFields(rec, i + 1);
      const row = Object.assign({}, kf);
      row.correct_answer = rec.correctKey || rec.correctRaw || '';
      row.user_answer = rec.userKey || rec.userRaw || '';
      row.is_correct = rec.isCorrect === true ? '1' : rec.isCorrect === false ? '0' : '';
      row.status = rec.status || 'unknown';
      row.marks_obtained = rec.marksObtained || '';
      row.marks_possible = rec.marksPossible || '';
      row.time_taken = rec.timeTaken || '';
      const out = {};
      for (const c of A_COLS) out[c] = row[c] !== undefined ? row[c] : '';
      return out;
    });
    return { header: A_COLS.slice(), rows };
  }

  /* ---- CSV (UTF-8 BOM, CRLF, RFC-4180) ------------------------------ */
  function csvCell(v) {
    if (v == null) return '';
    const s = String(v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function toCsv(header, rows) {
    const lines = [header.map(csvCell).join(',')];
    for (const r of rows) lines.push(header.map((c) => csvCell(r[c])).join(','));
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  /* ---- JSON (self-describing) --------------------------------------- */
  const FIELD_DOCS = {
    schema_version: 'Export schema version (currently "1.0")',
    test_id: 'Test / paper identifier on the NTSC portal',
    test_name: 'Human readable test name',
    exam_id: 'Attempt (exam) identifier',
    exported_at: 'ISO-8601 UTC timestamp of this export',
    source_url: 'Page URL the export was taken from',
    seq: 'Global capture order of the question, 1..N',
    question_id: 'Stable question id: API id when known, else "h-<content_hash>"',
    question_no: 'Question number as shown on the paper (per subject)',
    content_hash: '8-hex FNV-1a hash of the normalised question text — join key across exports',
    subject: 'Subject / section name',
    section: 'Finer grouping when the API provides one',
    question_type: 'MCQ, numerical, … when the API provides one',
    question_text: 'Question text, HTML stripped and entities decoded',
    option_1: 'Answer option 1 (paper order = A)',
    explanation: 'Solution / explanation text when provided',
    correct_answer: 'Option key (A, B, C…) when options exist, else the literal answer',
    user_answer: 'Same convention as correct_answer; empty when not answered',
    is_correct: '1 = correct, 0 = incorrect, "" = unknown',
    status: 'correct | incorrect | unattempted | answered | unknown',
    marks_obtained: 'Marks you received for this question',
    marks_possible: 'Maximum marks for this question',
    time_taken: 'Time spent as provided by the API (seconds or clock string)'
  };

  function counts() {
    const c = { correct: 0, incorrect: 0, unattempted: 0, answered: 0, unknown: 0 };
    for (const r of STORE.values()) {
      const s = c[r.status] != null ? r.status : 'unknown';
      c[s]++;
    }
    return c;
  }

  function jsonEnvelope(kind, items) {
    const c = counts();
    const fields = {};
    const cols = kind === 'questions'
      ? Q_COLS.concat(['option_1', 'option_2', 'option_3', 'option_4'], Q_TAIL_COLS)
      : A_COLS;
    for (const col of cols) if (FIELD_DOCS[col]) fields[col] = FIELD_DOCS[col];
    if (kind === 'questions') {
      fields.options = 'Array of { key, text, id } — key is the answer letter used in the answers file';
    }
    return {
      schema: 'ntsc-solution-export',
      schema_version: SCHEMA_VERSION,
      kind,
      generated_at: isoNow(),
      source_url: String(location.href || ''),
      test: {
        test_id: META.testId || META.testPaperId || '',
        test_paper_id: META.testPaperId || '',
        exam_id: META.examId || '',
        test_name: META.testName || '',
        student_name: META.studentName || '',
        attempt_date: META.attemptDate || '',
        rank: META.rank || ''
      },
      counts: Object.assign({ total: STORE.size }, c),
      fields,
      items
    };
  }

  function questionsJsonItems() {
    const recs = orderedQuestions();
    return recs.map((rec, i) => {
      const kf = keyFields(rec, i + 1);
      return {
        schema_version: kf.schema_version,
        test_id: kf.test_id,
        test_name: kf.test_name,
        exam_id: kf.exam_id,
        exported_at: kf.exported_at,
        source_url: kf.source_url,
        seq: i + 1,
        question_id: kf.question_id,
        question_no: rec.no ? (/^\d+$/.test(rec.no) ? Number(rec.no) : rec.no) : null,
        content_hash: kf.content_hash,
        subject: rec.subject || '',
        section: rec.section || '',
        question_type: rec.type || '',
        question_text: rec.text || '',
        options: rec.options.map((o) => ({ key: o.key, text: o.text, id: o.id || null })),
        explanation: rec.explanation || ''
      };
    });
  }

  function answersJsonItems() {
    const recs = orderedQuestions();
    return recs.map((rec, i) => {
      const kf = keyFields(rec, i + 1);
      return {
        schema_version: kf.schema_version,
        test_id: kf.test_id,
        test_name: kf.test_name,
        exam_id: kf.exam_id,
        exported_at: kf.exported_at,
        source_url: kf.source_url,
        seq: i + 1,
        question_id: kf.question_id,
        question_no: rec.no ? (/^\d+$/.test(rec.no) ? Number(rec.no) : rec.no) : null,
        content_hash: kf.content_hash,
        subject: rec.subject || '',
        question_type: rec.type || '',
        correct_answer: rec.correctKey || rec.correctRaw || null,
        user_answer: rec.userKey || rec.userRaw || null,
        is_correct: rec.isCorrect,
        status: rec.status || 'unknown',
        marks_obtained: rec.marksObtained !== '' ? Number(rec.marksObtained) || rec.marksObtained : null,
        marks_possible: rec.marksPossible !== '' ? Number(rec.marksPossible) || rec.marksPossible : null,
        time_taken: rec.timeTaken || null
      };
    });
  }

  /** All four file contents (also the console/test hook). */
  function buildFiles() {
    const q = questionsRows();
    const a = answersRows();
    return {
      questions_csv: toCsv(q.header, q.rows),
      answers_csv: toCsv(a.header, a.rows),
      questions_json: JSON.stringify(jsonEnvelope('questions', questionsJsonItems()), null, 2),
      answers_json: JSON.stringify(jsonEnvelope('answers', answersJsonItems()), null, 2)
    };
  }

  function baseName() {
    const d = stampNow();
    return 'ntsc_' + slugify(META.testName || 'test') + '_' + d;
  }

  /* ---- download ------------------------------------------------------ */
  const downloads = []; // { name, text } — also read by tests / console

  function downloadFile(filename, text, mime) {
    const type = mime || (filename.endsWith('.json') ? 'application/json' : 'text/csv;charset=utf-8');
    let href = '';
    try {
      const blob = new Blob([text], { type });
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        href = URL.createObjectURL(blob);
      }
    } catch (e) { href = ''; }
    if (!href) {
      // data-URI fallback (very old engines / restricted contexts)
      href = 'data:' + type + ';charset=utf-8,' + encodeURIComponent(text);
    }
    try {
      const a = document.createElement('a');
      a.href = href;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try { a.remove(); } catch (e) { /* ignore */ }
        if (href.startsWith('blob:') && typeof URL !== 'undefined' && URL.revokeObjectURL) {
          try { URL.revokeObjectURL(href); } catch (e) { /* ignore */ }
        }
      }, 4000);
    } catch (e) {
      log('download failed', e);
      toast('Download failed — see console');
      return null;
    }
    downloads.push({ name: filename, text, at: Date.now() });
    log('downloaded', filename, text.length, 'bytes');
    return filename;
  }

  function fileSet(formats) {
    const files = [];
    const base = baseName();
    const f = buildFiles();
    const want = formats === 'both' ? ['csv', 'json'] : [formats];
    if (want.includes('csv')) {
      files.push({ name: base + '_questions.csv', text: f.questions_csv, mime: 'text/csv;charset=utf-8' });
      files.push({ name: base + '_answers.csv', text: f.answers_csv, mime: 'text/csv;charset=utf-8' });
    }
    if (want.includes('json')) {
      files.push({ name: base + '_questions.json', text: f.questions_json, mime: 'application/json' });
      files.push({ name: base + '_answers.json', text: f.answers_json, mime: 'application/json' });
    }
    return files;
  }

  async function exportFiles(formats, label) {
    const files = fileSet(formats || 'csv');
    if (!files.length) return [];
    const done = [];
    for (const f of files) {
      const name = downloadFile(f.name, f.text, f.mime);
      if (name) done.push(name);
      await sleep(450); // keep the browser happy with multi-file downloads
    }
    LAST_EXPORT = { at: Date.now(), count: STORE.size, names: done };
    toast((label || 'Exported') + ' ' + STORE.size + ' question(s) → ' + done.length + ' file(s)');
    renderPanel();
    return done;
  }

  /* =====================================================================
   * 9. Auto-export — fire once the captured data settles
   * =================================================================== */
  let settleTimer = null;
  let LAST_EXPORT = null;

  function identityKey() {
    return [
      META.examId || '', META.testPaperId || META.testId || '', slugify(META.testName || '')
    ].join('|');
  }

  function scheduleSettle() {
    if (!cfg.autoDownload) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(maybeAutoExport, cfg.stableMs);
  }

  function maybeAutoExport() {
    try {
      if (!cfg.autoDownload || !STORE.size) return;
      const key = identityKey();
      const done = loadJson(DONE_KEY, {}) || {};
      const prev = done[key];
      if (prev && prev.count === STORE.size) {
        log('auto-export skipped — already exported', STORE.size, 'questions for', key);
        return;
      }
      done[key] = { count: STORE.size, at: Date.now() };
      saveJson(DONE_KEY, done);
      log('auto-export', cfg.autoFormat, '—', STORE.size, 'questions');
      exportFiles(cfg.autoFormat, 'Auto-exported');
    } catch (e) {
      log('auto-export error', e);
    }
  }

  /* =====================================================================
   * 10. UI — pill, panel, toast
   * =================================================================== */
  const CSS = `
  .ntsc-ex-pill{position:fixed;right:14px;bottom:58px;z-index:2147483001;display:flex;align-items:center;gap:7px;padding:7px 12px;border-radius:999px;background:#0a7d54;color:#fff;font:600 12px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 6px 20px rgba(10,90,60,.30);cursor:pointer;user-select:none;opacity:.94;transition:transform .15s ease,opacity .15s ease}
  .ntsc-ex-pill:hover{opacity:1;transform:translateY(-1px)}
  .ntsc-ex-pill .ntsc-ex-dot{width:7px;height:7px;border-radius:50%;background:#b8ffd9;box-shadow:0 0 0 3px rgba(184,255,217,.25)}
  .ntsc-ex-pill.ntsc-ex-zero{background:#64748b}
  .ntsc-ex-pill.ntsc-ex-zero .ntsc-ex-dot{background:#cbd5e1;box-shadow:none}
  .ntsc-ex-panel{position:fixed;right:14px;bottom:104px;z-index:2147483002;width:336px;max-width:calc(100vw - 28px);background:#fff;border:1px solid #dbe4ee;border-radius:14px;box-shadow:0 18px 50px rgba(15,23,42,.28);font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;overflow:hidden}
  .ntsc-ex-panel[hidden]{display:none}
  .ntsc-ex-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 13px;background:linear-gradient(180deg,#0a7d54,#086844);color:#fff}
  .ntsc-ex-head b{font-size:13px;letter-spacing:.2px}
  .ntsc-ex-x{border:0;background:rgba(255,255,255,.18);color:#fff;width:24px;height:24px;border-radius:7px;font-size:15px;line-height:1;cursor:pointer}
  .ntsc-ex-x:hover{background:rgba(255,255,255,.3)}
  .ntsc-ex-body{padding:12px 13px 13px}
  .ntsc-ex-test{font-weight:700;font-size:13px;margin-bottom:2px;word-break:break-word}
  .ntsc-ex-sub{color:#64748b;font-size:11.5px;margin-bottom:9px;word-break:break-all}
  .ntsc-ex-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:11px}
  .ntsc-ex-chip{padding:3px 8px;border-radius:999px;font:600 11px/1.3 system-ui,sans-serif;background:#eef2f7;color:#334155}
  .ntsc-ex-chip.ok{background:#dcfce7;color:#15803d}
  .ntsc-ex-chip.bad{background:#fee2e2;color:#b91c1c}
  .ntsc-ex-chip.skip{background:#f1f5f9;color:#64748b}
  .ntsc-ex-chip.src{background:#e0f2fe;color:#0369a1}
  .ntsc-ex-grid{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-bottom:9px}
  .ntsc-ex-btn{appearance:none;border:1px solid #cbd5e1;background:#f8fafc;color:#0f172a;border-radius:9px;padding:8px 8px;font:600 11.5px/1.25 system-ui,sans-serif;cursor:pointer;text-align:center;transition:background .12s ease,border-color .12s ease}
  .ntsc-ex-btn:hover{background:#eef2ff;border-color:#a5b4fc}
  .ntsc-ex-btn.primary{grid-column:1 / -1;background:#0a7d54;border-color:#0a7d54;color:#fff}
  .ntsc-ex-btn.primary:hover{background:#086844}
  .ntsc-ex-opts{display:flex;flex-wrap:wrap;gap:10px;align-items:center;color:#475569;font-size:11.5px;padding-top:4px;border-top:1px dashed #e2e8f0}
  .ntsc-ex-opts label{display:flex;gap:5px;align-items:center;cursor:pointer}
  .ntsc-ex-opts select{font:11.5px system-ui,sans-serif;border:1px solid #cbd5e1;border-radius:7px;padding:3px 5px;background:#fff}
  .ntsc-ex-last{color:#94a3b8;font-size:10.5px;margin-top:7px}
  .ntsc-ex-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%) translateY(10px);z-index:2147483647;background:#0f172a;color:#fff;padding:10px 16px;border-radius:10px;font:600 12.5px system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 12px 30px rgba(15,23,42,.35);opacity:0;pointer-events:none;transition:opacity .2s ease,transform .2s ease;max-width:78vw;text-align:center}
  .ntsc-ex-toast.ntsc-ex-show{opacity:1;transform:translateX(-50%) translateY(0)}
  `;

  let pill = null;
  let panel = null;
  let toastEl = null;
  let toastTimer = null;

  function ensureCss() {
    if (document.getElementById('ntsc-ex-style')) return;
    const st = document.createElement('style');
    st.id = 'ntsc-ex-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function toast(msg) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'ntsc-ex-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('ntsc-ex-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('ntsc-ex-show'), 2600);
  }

  function mountUi() {
    ensureCss();
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'ntsc-ex-pill ntsc-ex-zero';
      pill.innerHTML = '<span class="ntsc-ex-dot"></span><span class="ntsc-ex-label">NTSC Export · 0</span>';
      pill.title = 'NTSC Solution Export — click for questions & answers files';
      pill.addEventListener('click', togglePanel);
      document.body.appendChild(pill);
    }
    updatePill();
  }

  function updatePill() {
    if (!pill) return;
    const n = STORE.size;
    pill.classList.toggle('ntsc-ex-zero', n === 0);
    pill.style.display = cfg.showPill ? '' : 'none';
    const label = pill.querySelector('.ntsc-ex-label');
    if (label) label.textContent = 'NTSC Export · ' + n;
    if (panel && !panel.hidden) renderPanel();
  }

  function togglePanel() {
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'ntsc-ex-panel';
      panel.hidden = true;
      document.body.appendChild(panel);
    }
    panel.hidden = !panel.hidden;
    if (!panel.hidden) renderPanel();
  }

  function renderPanel() {
    if (!panel || panel.hidden) return;
    const c = counts();
    const n = STORE.size;
    const sources = new Set(Array.from(STORE.values(), (r) => r.source));
    const srcLabel = sources.size > 1 ? 'API + DOM' : (sources.has('network') ? 'API' : (sources.has('dom') ? 'DOM' : '—'));

    const last = LAST_EXPORT
      ? 'last export ' + new Date(LAST_EXPORT.at).toLocaleTimeString() + ' · ' + LAST_EXPORT.count + ' questions'
      : 'no export yet';

    panel.innerHTML =
      '<div class="ntsc-ex-head"><b>NTSC Solution Export</b>' +
      '<button type="button" class="ntsc-ex-x" aria-label="Close">&times;</button></div>' +
      '<div class="ntsc-ex-body">' +
      '<div class="ntsc-ex-test">' + esc(META.testName || (n ? 'Captured questions' : 'Open a solution page…')) + '</div>' +
      '<div class="ntsc-ex-sub">' + esc([META.examId ? 'exam ' + META.examId : '', META.attemptDate || '', META.studentName || ''].filter(Boolean).join(' · ') || String(location.pathname || '')) + '</div>' +
      '<div class="ntsc-ex-chips">' +
      '<span class="ntsc-ex-chip">' + n + ' question' + (n === 1 ? '' : 's') + '</span>' +
      '<span class="ntsc-ex-chip ok">✓ ' + c.correct + '</span>' +
      '<span class="ntsc-ex-chip bad">✗ ' + c.incorrect + '</span>' +
      '<span class="ntsc-ex-chip skip">○ ' + (c.unattempted + c.answered + c.unknown) + '</span>' +
      '<span class="ntsc-ex-chip src">' + srcLabel + '</span>' +
      '</div>' +
      '<div class="ntsc-ex-grid">' +
      '<button type="button" class="ntsc-ex-btn" data-fmt="q-csv">⬇ Questions.csv</button>' +
      '<button type="button" class="ntsc-ex-btn" data-fmt="a-csv">⬇ Answers.csv</button>' +
      '<button type="button" class="ntsc-ex-btn" data-fmt="q-json">⬇ Questions.json</button>' +
      '<button type="button" class="ntsc-ex-btn" data-fmt="a-json">⬇ Answers.json</button>' +
      '<button type="button" class="ntsc-ex-btn primary" data-fmt="all-csv">⬇ Download all (CSV)</button>' +
      '<button type="button" class="ntsc-ex-btn primary" data-fmt="all-json">⬇ Download all (JSON)</button>' +
      '</div>' +
      '<div class="ntsc-ex-opts">' +
      '<label><input type="checkbox" data-opt="autoDownload"' + (cfg.autoDownload ? ' checked' : '') + '> auto-download</label>' +
      '<label>format <select data-opt="autoFormat">' +
      ['csv', 'json', 'both'].map((f) => '<option value="' + f + '"' + (cfg.autoFormat === f ? ' selected' : '') + '>' + f + '</option>').join('') +
      '</select></label>' +
      '<label><input type="checkbox" data-opt="domScrape"' + (cfg.domScrape ? ' checked' : '') + '> DOM scrape</label>' +
      '<label><input type="checkbox" data-opt="debug"' + (cfg.debug ? ' checked' : '') + '> debug</label>' +
      '</div>' +
      '<div class="ntsc-ex-last">' + esc(last) + ' · schema v' + SCHEMA_VERSION + '</div>' +
      '</div>';

    panel.querySelector('.ntsc-ex-x').addEventListener('click', () => { panel.hidden = true; });

    panel.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const f = btn.getAttribute('data-fmt');
        if (!STORE.size) { toast('No questions captured yet'); return; }
        if (f === 'all-csv') { exportFiles('csv'); return; }   // exportFiles updates LAST_EXPORT
        if (f === 'all-json') { exportFiles('json'); return; }
        let name = null;
        if (f === 'q-csv') name = downloadFile(baseName() + '_questions.csv', buildFiles().questions_csv, 'text/csv;charset=utf-8');
        else if (f === 'a-csv') name = downloadFile(baseName() + '_answers.csv', buildFiles().answers_csv, 'text/csv;charset=utf-8');
        else if (f === 'q-json') name = downloadFile(baseName() + '_questions.json', buildFiles().questions_json, 'application/json');
        else if (f === 'a-json') name = downloadFile(baseName() + '_answers.json', buildFiles().answers_json, 'application/json');
        LAST_EXPORT = {
          at: Date.now(), count: STORE.size,
          names: name ? [name] : []
        };
        renderPanel();
      });
    });

    panel.querySelectorAll('[data-opt]').forEach((input) => {
      const key = input.getAttribute('data-opt');
      const handler = () => {
        cfg[key] = input.type === 'checkbox' ? input.checked : input.value;
        saveCfg();
        if (key === 'showPill') updatePill();
        log('config', key, '=', cfg[key]);
      };
      input.addEventListener(input.type === 'checkbox' ? 'change' : 'change', handler);
    });
  }

  /* =====================================================================
   * 11. Menu + console hook + boot
   * =================================================================== */
  function exposeHook() {
    try {
      PAGE.__NTSC_SOLUTION_EXPORT__ = {
        version: VERSION,
        schemaVersion: SCHEMA_VERSION,
        config: cfg,
        state: () => ({
          count: STORE.size,
          meta: Object.assign({}, META),
          counts: counts(),
          questions: orderedQuestions().map((r) => Object.assign({}, r, { options: r.options.slice() }))
        }),
        buildFiles,
        downloads: () => downloads.slice(),
        ingest: (payload, url) => ingest(payload, url || 'manual-ingest', null),
        scrapeNow: () => scrapeDomSolutions(),
        reset: () => resetStore('manual'),
        exportFiles: (fmt) => exportFiles(fmt || 'csv')
      };
    } catch (e) { log('hook expose failed', e); }
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('NTSC Export: Open panel', () => {
      if (!pill) mountUi();
      if (panel && panel.hidden === false) panel.hidden = true;
      else togglePanel();
    });
    GM_registerMenuCommand('NTSC Export: Download all (CSV)', () => {
      if (!STORE.size) { toast('No questions captured yet'); return; }
      exportFiles('csv');
    });
    GM_registerMenuCommand('NTSC Export: Toggle auto-download', () => {
      cfg.autoDownload = !cfg.autoDownload;
      saveCfg();
      toast('Auto-download ' + (cfg.autoDownload ? 'ON' : 'OFF'));
      renderPanel();
    });
    GM_registerMenuCommand('NTSC Export: Toggle debug logs', () => {
      cfg.debug = !cfg.debug;
      saveCfg();
      toast('Debug ' + (cfg.debug ? 'ON' : 'OFF'));
      renderPanel();
    });
  }

  let scrapePasses = 0;
  const MAX_SCRAPE_PASSES = 240; // ~10 minutes of polling, then stop

  function startLoops() {
    // periodic DOM fallback + pill refresh
    setInterval(() => {
      try {
        if (cfg.domScrape && scrapePasses < MAX_SCRAPE_PASSES && solutionLike()) {
          scrapePasses++;
          scrapeDomSolutions();
        }
      } catch (e) { log('scrape loop error', e); }
    }, 2500);
  }

  function boot() {
    exposeHook();
    registerMenu();
    const start = () => {
      try {
        mountUi();
        startLoops();
        log('ready — schema v' + SCHEMA_VERSION);
      } catch (e) { log('boot error', e); }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  onStoreChange(() => {
    updatePill();
    scheduleSettle();
  });

  // hooks first — they must see every response from document-start
  try { installXhrHook(); } catch (e) { log('xhr hook failed', e); }
  try { installFetchHook(); } catch (e) { log('fetch hook failed', e); }

  boot();
})();
