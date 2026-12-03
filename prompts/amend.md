{{shared}}

## Your task now: fix a failing step
The executor model could not complete this step after several attempts:
```json
{{step}}
```
Last failure (verify output and/or the executor's own report):
```
{{failure}}
```
Current uncommitted changes in the working tree:
```diff
{{diff}}
```
Rewrite the step so the executor can succeed: be more explicit and give exact code in "guidance" where it went wrong. You may also fix a wrong verify command. Keep the same "id".
Reply with ONLY the revised step as JSON in a ```json block, omitting fields that would be empty.
