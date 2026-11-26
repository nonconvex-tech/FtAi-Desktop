# ftai.yaml fields (full example + descriptions)

`agents/ftai.yaml` holds FtAi's UI settings for the skill. The app reads it; the model does not need it when using the skill. Other product-specific config can also live in the `agents/` folder.

## Full example

```yaml
interface:
  display_name: "Optional user-facing name"
  short_description: "Optional user-facing description"

policy:
  allow_implicit_invocation: true
```

FtAi reads only these three fields. Do not add other keys: they are ignored.

## Field descriptions and constraints

Top-level constraints:

- Quote all string values.
- Keep keys unquoted.

- `interface.display_name`: Human-facing title shown in UI skill lists and chips.
- `interface.short_description`: Human-facing short UI blurb (25–64 chars) for quick scanning.
- `policy.allow_implicit_invocation`: When false, the model does not load the skill on its own; the user can still invoke it with `/<skill-name>`. Defaults to true.
