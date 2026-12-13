# NTSC Solution Grabber — export schema

`ntsc-solution-grabber.user.js` is a Tampermonkey userscript for
**ntsc.narayanatalent.com**. When you open a *solution / answer-key / review*
page it captures two things and writes them to **standardized, versioned files**
so they can be loaded into any other analysis tool (pandas, Excel, Google
Sheets, a SQL database, R, …).

* **questions** — the question bank (what was asked).
* **answers** — your responses + the correct answers (what you did).

Both files share `questionId` and `number`, so they **join** cleanly on another
platform.

---

## What you get (per solution page)

| File | Format | Contents |
|------|--------|----------|
| `ntsc-<examId>-questions.json` | JSON | question bank (schema `ntsc.solution.questions/v1`) |
| `ntsc-<examId>-answers.json`   | JSON | per-question correct + your answer (schema `ntsc.solution.answers/v1`) |
| `ntsc-<examId>-combined.json`  | JSON | both above + summary in one artifact |
| `ntsc-<examId>-questions.csv`  | CSV  | flat question table |
| `ntsc-<examId>-answers.csv`    | CSV  | flat answer table |

The script auto-downloads the enabled files the moment the data is captured
(toggle **Auto-download** in the panel). You can also re-open the grabber
(Alt+G, click the badge, or type `g.ntsc`) and download/copy anytime, or use
**Tampermonkey menu → Download both files**.

---

## JSON schema

### `questions.json`
```json
{
  "schema": "ntsc.solution.questions/v1",
  "generatedAt": "2026-12-13T10:00:00.000Z",
  "source": {
    "site": "ntsc.narayanatalent.com",
    "url": "https://ntsc.narayanatalent.com/...",
    "examId": "12345",
    "testPaperId": "67890",
    "testName": "NTSC Merit Test 1",
    "className": "Class 10",
    "subjects": ["Physics", "Chemistry"],
    "capturedAt": "2026-12-13T10:00:00.000Z",
    "scrapedBy": "ntsc-solution-grabber@1.0.0"
  },
  "questionCount": 75,
  "questions": [
    {
      "questionId": "q-12345-1",
      "number": 1,
      "subject": "Physics",
      "topic": "Motion",
      "text": "A body moves with constant velocity. Its acceleration is…",
      "hasImage": false,
      "imageUrl": null,
      "options": [
        { "label": "A", "text": "zero", "imageUrl": null },
        { "label": "B", "text": "non-zero", "imageUrl": null },
        { "label": "C", "text": "increasing", "imageUrl": null },
        { "label": "D", "text": "decreasing", "imageUrl": null }
      ],
      "correctLabel": "A",
      "correctText": "zero",
      "marks": 4
    }
  ]
}
```

### `answers.json`
```json
{
  "schema": "ntsc.solution.answers/v1",
  "generatedAt": "2026-12-13T10:00:00.000Z",
  "source": { "...": "same source block as questions.json" },
  "summary": {
    "total": 75,
    "attempted": 70,
    "correct": 58,
    "incorrect": 12,
    "unattempted": 5,
    "score": 220,
    "maxMarks": 300,
    "percentage": 73.33,
    "rank": 12,
    "average": 65.4
  },
  "answerCount": 75,
  "answers": [
    {
      "number": 1,
      "questionId": "q-12345-1",
      "subject": "Physics",
      "userLabel": "C",
      "userText": "increasing",
      "correctLabel": "A",
      "correctText": "zero",
      "status": "incorrect",
      "isCorrect": false,
      "marksObtained": 0,
      "maxMarks": 4
    }
  ]
}
```

### Field notes
* `status` ∈ `correct | incorrect | unattempted | unknown`.
* `userLabel` is `null` (and `status` = `unattempted`) when you did not answer.
* `correctLabel` is `null` only when the capture could not determine the key.
* `marksObtained` is derived (`+marks` if correct, `0` if incorrect/unattempted,
  or taken from the API when present).
* `questionId` is the site's id when available, otherwise synthesized as
  `q-<examId>-<number>` so files stay joinable.

---

## CSV columns

**questions.csv**
`question_id, number, subject, topic, text, has_image, image_url,
option_a, option_b, option_c, option_d, option_a_image, option_b_image,
option_c_image, option_d_image, correct_label, correct_text, marks,
exam_id, test_name, source_url`

**answers.csv**
`number, question_id, subject, user_label, user_text, correct_label,
correct_text, status, is_correct, marks_obtained, max_marks`

---

## Analysing elsewhere (examples)

### Python / pandas — join + accuracy
```python
import pandas as pd

q = pd.read_json("ntsc-12345-questions.json")["questions"].pipe(pd.DataFrame)
a = pd.read_json("ntsc-12345-answers.json")["answers"].pipe(pd.DataFrame)

df = a.merge(q[["questionId", "subject", "topic", "text"]],
             on="questionId", how="left")

print("overall accuracy:", (df["isCorrect"] == True).mean())
print(df.groupby("subject")["isCorrect"].mean())   # weak subjects
print(df[df["status"] == "unattempted"]["subject"].value_counts())  # skipped topics
```

### CSV straight into pandas
```python
q = pd.read_csv("ntsc-12345-questions.csv")
a = pd.read_csv("ntsc-12345-answers.csv")
df = a.merge(q, on="question_id", how="left")
```

### Google Sheets / Excel
1. Import the `.csv` files (File → Import → Upload).
2. In the answers sheet, add a column `=IF(C2="correct",1,0)` for per-question
   correctness.
3. Use `QUERY` / Pivot Tables on `subject` to find weak areas.

### SQL
```sql
SELECT subject,
       COUNT(*)                                          AS n,
       SUM(CASE WHEN status='correct' THEN 1 ELSE 0 END) AS correct,
       SUM(CASE WHEN status='unattempted' THEN 1 ELSE 0 END) AS skipped
FROM answers
GROUP BY subject;
```
(Load both CSVs into tables; join on `question_id`.)

---

## How it captures (no endpoint hard-coded)
NTSC is a React/Redux SPA; every exam page pulls data from `/exam-service/api/...`
over axios (XHR). The grabber hooks XHR + fetch at `document-start`, and for each
JSON response runs a generic "looks like a question list?" detector that
recursively finds the largest array whose items carry a question text plus
options/answer fields, then normalizes each item into this schema. A DOM-scrape
fallback covers site refactors. Nothing is sent anywhere or written to the
server — all data stays in your browser.
