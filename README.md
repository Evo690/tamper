# tamper

Userscripts for the [NTSC portal — ntsc.narayanatalent.com](https://ntsc.narayanatalent.com/)
(Narayana Talent Scholarship Competition). Install with [Tampermonkey](https://www.tampermonkey.net/).

## Scripts

### `ntsc-force-result.user.js`

Unlocks the Exam Hall **Result** button when NTSC leaves it disabled, forces the
Leader Board tab on results that hide it, and blocks the full-screen home-page
pop-up. One settings screen: click the badge, press `Alt+N`, type `s.ntsc`, or
open `/#ntsc-settings`.

### `ntsc-solution-export.user.js`

Opens on a **solution / result-analysis page**, grabs every question together
with the **correct answer** and **your answer**, and exports two standardised
files ready for analysis anywhere else (Excel, Google Sheets, pandas, R, …):

| File | Contents |
|---|---|
| `ntsc_<test>_questions_<stamp>.csv` | one row per question: text, options, subject, explanation |
| `ntsc_<test>_answers_<stamp>.csv` | one row per question: correct answer, your answer, verdict, marks |

JSON variants of both files are one click away in the floating panel.

**How it captures**

1. **Network (primary)** — reads every `*result* / *question* / *solution* /
   *answer* / *analysis*` API response (`GetResultAnalysis`,
   `GetQuestionAnalysis`, …) from `document-start` and maps ~40 known field
   spellings onto one canonical record. Pages of questions merge as they
   stream in; nothing is written back to the server.
2. **DOM (filler)** — scrapes question blocks in the solution view for anything
   the network missed; DOM records merge with API records by content hash.

**Usage**

- Just open the solution page — after the data settles (~2.5 s quiet) the CSV
  files download automatically (toggle in the panel / Tampermonkey menu).
- Floating pill (bottom-right) → panel with status counts and export buttons
  (Questions/Answers × CSV/JSON, or all four at once).
- Console hook: `__NTSC_SOLUTION_EXPORT__.buildFiles()` · `.state()` ·
  `.ingest(payload)` (paste a saved API response to import it manually).

**Export schema (v1.0)** — snake_case, UTF-8 CSV **with BOM** + CRLF +
RFC-4180 quoting; JSON is self-describing (`schema`, `counts`, `fields`).
Both files join on `question_id` / `content_hash` / `seq`:

```
questions: schema_version, test_id, test_name, exam_id, exported_at, source_url,
           seq, question_id, question_no, content_hash, subject, section,
           question_type, question_text, option_1..option_N, explanation

answers:   schema_version, test_id, test_name, exam_id, exported_at, source_url,
           seq, question_id, question_no, content_hash, subject, question_type,
           correct_answer, user_answer, is_correct, status,
           marks_obtained, marks_possible, time_taken
```

`correct_answer` / `user_answer` hold the option key (`A`, `B`, …) when the
question has options, otherwise the literal answer (e.g. `42`).
`is_correct` is `1` / `0` / `""` (unknown).

The script runs happily next to `ntsc-force-result.user.js` — both hook XHR
without fighting each other.

## Tests

```bash
cd test && npm install && npm test
```

`test/run-tests.mjs` boots a mock NTSC portal (solution page + result APIs),
injects the real userscripts into jsdom at `document-start`, and asserts
capture, dedupe, DOM fallback, schema/escaping, auto-download, the capture
gate, and coexistence with `ntsc-force-result.user.js`.
