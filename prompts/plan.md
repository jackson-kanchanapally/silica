{{shared}}

## Your task now: write the plan
{{hard_note}}
If the context above is missing a file you truly need to plan correctly, you may instead reply ONCE with
```json
{ "need_files": ["path/one", "path/two"] }
```
Otherwise reply with ONLY the plan as JSON in a ```json block. Omit any field that would be empty ("", [] or {}); defaults fill them in. "difficulty" is "low" (the default, may be omitted), "medium" or "high".
```json
{
  "summary": "one or two sentences",
  "steps": [
    {
      "id": "s1",
      "title": "short title",
      "files": { "create": ["…"], "modify": ["…"], "read": ["…"] },
      "instructions": "…",
      "guidance": "…",
      "constraints": ["…"],
      "acceptance": ["…"],
      "verify": ["…"],
      "depends_on": ["…"],
      "difficulty": "medium"
    }
  ],
  "final_verify": ["full test suite / build command"],
  "risks": ["…"]
}
```
