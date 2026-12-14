# Templates API

```http
GET    /v1/templates                  # list templates
POST   /v1/templates                  # create a template
GET    /v1/templates/{template_id}    # get a template and its fields
PATCH  /v1/templates/{template_id}    # update a template
DELETE /v1/templates/{template_id}    # delete a template
GET    /v1/template-tags              # list shared tags (including unused ones)
PATCH  /v1/template-tags/{tag_id}      # rename a shared tag
DELETE /v1/template-tags/{tag_id}      # delete a shared tag and all associations
POST   /v1/templates/generate         # generate an unsaved draft from a sample file
```

Create requests take JSON with `name`, `fields`, and optional `description` and `tags`. Updates accept only the properties you want to change. Each field requires `name`, `description`, and `data_type`.

`tags` is an array of tag names like `["invoice", "finance"]`. Saving creates any unknown tags in the Workspace and replaces the template's tag list. Omit `tags` on `PATCH` to leave associations untouched, or pass `[]` to clear them. Tag-only edits don't bump the template's field version. See [tag normalization and limits](overview.md#template-request-schema) and [shared tag management](overview.md#manage-template-tags).

`POST /v1/templates/generate` takes a multipart `document` and optional `instructions` (requires a configured Workspace model) and returns an **unsaved** draft `{name, description, fields}`. Review it, then save with `POST /v1/templates`.

Full schemas, limits, and error codes: [Templates](overview.md#templates).
