# tamper

Tampermonkey userscripts for the NTSC exam site (`ntsc.narayanatalent.com`).

| Script | What it does |
| --- | --- |
| [`ntsc-force-result.user.js`](ntsc-force-result.user.js) | Force result unlock / exam-hall helpers. |
| [`ntsc-solution-exporter.user.js`](ntsc-solution-exporter.user.js) | On a solution page: captures the questions, the correct answers and your answers, and exports them as standardised JSON + CSV. |

---

## NTSC Solution Exporter

**File:** `ntsc-solution-exporter.user.js` · **Version:** 1.0.0

Open the solution / result-analysis page of an NTSC paper and the script collects
every question, its correct answer and the answer you gave, then writes them to
standardised files you can analyse anywhere (Excel, pandas, Power BI, Anki, an LMS
importer, a question bank…).

### Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) extension.
2. Create a new script, paste the contents of `ntsc-solution-exporter.user.js`, save.
   (Or drag the `.user.js` file into the browser while Tampermonkey is enabled.)
3. Open an NTSC solution page. A blue **📥 Export Q&A** pill appears bottom-right.

### Use

1. Load the paper's solution page (Result → Analysis / Solution / Review).
2. Wait until the page has rendered its questions (2–3 seconds).
3. Click the pill (or press **Alt + E**). The panel shows how many questions,
   correct answers and your answers were captured, plus a preview table.
4. Download what you need:
   - **Questions JSON / CSV**
   - **Answers JSON / CSV**
   - **Combined JSON** (questions joined with your answers)
   - **Download all** — every file in one go
   - **Raw capture** — the untouched API payloads, for debugging an unknown shape
5. The Tampermonkey menu offers the same actions, plus **Re-scan DOM** and **Clear capture**.

Files are named `ntsc-<paper-name>-<yyyymmdd-hhmm>-questions.json` etc.

### How it collects data

1. **API capture (primary).** At `document-start`, before the site's own bundle runs,
   the script wraps `XMLHttpRequest` and `fetch` and keeps the JSON of every watched
   call (`/exam-service/api/*`, result, analysis, solution, question, paper…).
   Payloads are normalised by a tolerant mapper, so many field shapes work:
   `questionText` / `question` / `stem`, `options` / `optionList` / `optionA..E`,
   `correctAnswer` / `answerKey`, `userAnswer` / `selectedOption` / `studentAnswer`,
   subject-grouped lists, numeric (`2`), letter (`B`) or full-text answers.
2. **DOM fallback.** If the API shape is unknown, or the page was already open before
   install, it scrapes the rendered question cards: question text, options, and
   correct / your answer from classes, ✓/✗ icons, colours, or the
   “Correct Answer: B” / “Your Answer: C” labels. It also picks up the subject from
   the nearest section heading and the explanation text.
3. **Merge, never clobber.** Both sources feed one store keyed by question id;
   a known answer is never overwritten by a blank one.

### File format (schema v1.0)

`questions.json`

```json
{
  "schema_version": "1.0",
  "exported_at": "2026-12-13T09:12:44.512Z",
  "source": { "site": "ntsc.narayanatalent.com", "url": "…", "exam_id": "8842", "test_name": "NEET Mock 12" },
  "total_questions": 2,
  "questions": [
    {
      "question_id": "101",
      "question_number": 1,
      "subject": "Physics",
      "topic": "",
      "question_text": "Speed of light?",
      "question_type": "mcq",
      "options": [{ "key": "A", "text": "3e6" }, { "key": "B", "text": "3e8" }],
      "correct_option_key": "B",
      "correct_option_text": "3e8",
      "marks": 4,
      "negative_marks": 1,
      "image_url": "",
      "explanation": ""
    }
  ]
}
```

`answers.json`

```json
{
  "schema_version": "1.0",
  "exported_at": "…",
  "source": { "…": "…" },
  "total_answers": 1,
  "answers": [
    {
      "question_id": "101",
      "question_number": 1,
      "subject": "Physics",
      "user_option_key": "A",
      "user_option_text": "3e6",
      "correct_option_key": "B",
      "correct_option_text": "3e8",
      "is_correct": false,
      "is_skipped": false,
      "marks_awarded": null,
      "time_taken_sec": 42
    }
  ]
}
```

- `question_id` is the join key across every file; filenames and JSON are the same data.
- CSV mirrors the JSON 1:1, options flattened to `option_a` … `option_e` and
  `option_a_text` … `option_e_text`; UTF-8 with BOM so Excel opens it cleanly.
- `is_correct` / `marks_awarded` / `time_taken_sec` are `null` when the site does not
  expose them.

In pandas:

```python
import pandas as pd
q = pd.read_csv("ntsc-neet-mock-12-20261213-0912-questions.csv")
a = pd.read_csv("ntsc-neet-mock-12-20261213-0912-answers.csv")
df = q.merge(a[["question_id", "user_option_key", "is_correct", "time_taken_sec"]], on="question_id")
print(df.groupby("subject")["is_correct"].mean())
```

### Notes

- **Read-only.** It never submits anything, never changes an answer, never talks to
  the server beyond the requests the page itself makes. It only reads what your own
  attempt already received.
- **Local only.** Capture is kept in Tampermonkey storage on your machine so a reload
  does not lose it. Cache is scoped to the page path and expires after 12 hours, so two
  different papers can never be mixed into one export.
- **Unknown markup?** Open **Raw capture** and check which field names the site uses;
  adding them to the key lists at the top of section 4 (`Q_TEXT_KEYS`, `CORRECT_KEYS`,
  `USER_KEYS`, `OPT_KEYS` …) or tweaking `QUESTION_SEL` / `OPTION_SEL` in section 5
  adapts the script.
