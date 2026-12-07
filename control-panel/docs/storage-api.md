# Storage API

Every endpoint for working with files in a bucket. All paths start with `{{BASE_URL}}/storage/<bucket>`.

## Authentication

Send the bucket's API key in the `Authorization` header:

```text
Authorization: Bearer hvn_...
```

| Request | Without the key |
|---|---|
| Download from a **public** bucket | Allowed |
| Download with a valid **signed link** | Allowed |
| Everything else | `401 Missing API key`, or `403 Invalid API key for this bucket` with a wrong key |

The Python examples on this page start with:

```python
import os, requests

HEAVEN = os.environ["HEAVEN_URL"]  # {{BASE_URL}}
AUTH = {"Authorization": f"Bearer {os.environ['HEAVEN_KEY']}"}
```

Responses are JSON, except downloads. Errors look like `{"error": "File not found"}`. See [Errors and limits](errors-and-limits.md).

## Endpoints

| Method | Path | Does |
|---|---|---|
| `PUT` | `/storage/<bucket>/<path>` | [Upload a file to an exact path](#upload-a-file) |
| `POST` | `/storage/<bucket>/upload` | [Upload files from a form](#upload-from-a-form) |
| `GET` | `/storage/<bucket>/<path>` | [Download a file](#download-a-file) |
| `GET` | `/storage/<bucket>?prefix=<folder>` | [List a folder](#list-a-folder) |
| `POST` | `/storage/<bucket>/sign` | [Create a temporary link](#create-a-temporary-link) |
| `POST` | `/storage/<bucket>/move` | [Rename or move](#rename-or-move) |
| `POST` | `/storage/<bucket>/folders` | [Create a folder](#create-a-folder) |
| `DELETE` | `/storage/<bucket>/<path>` | [Delete a file or folder](#delete-a-file-or-folder) |

## Upload a file

`PUT /storage/<bucket>/<path>` with the file's bytes as the body. Folders in the path are created as needed. An existing file at that path is **replaced**. Add `?overwrite=false` to get `409` instead.

```bash tab="curl"
curl -X PUT "{{BASE_URL}}/storage/blog-uploads/covers/hello-world.jpg" \
  -H "Authorization: Bearer $HEAVEN_KEY" \
  --data-binary @cover.jpg
```

```js tab="Node.js"
import { readFile } from "node:fs/promises";

const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads/${encodeURI("covers/hello-world.jpg")}`, {
  method: "PUT",
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}` },
  body: await readFile("cover.jpg"),
});
if (!res.ok) throw new Error((await res.json()).error);
const file = await res.json();
```

```python tab="Python"
import os, requests

with open("cover.jpg", "rb") as f:
    res = requests.put(
        f"{os.environ['HEAVEN_URL']}/storage/blog-uploads/covers/hello-world.jpg",
        headers={"Authorization": f"Bearer {os.environ['HEAVEN_KEY']}"},
        data=f,  # streamed, not read into memory
    )
res.raise_for_status()
file = res.json()
```

Response `201`:

```json
{
  "name": "hello-world.jpg",
  "path": "covers/hello-world.jpg",
  "size": 48213,
  "contentType": "image/jpeg",
  "modifiedAt": "2026-12-04T09:30:00.000Z",
  "bucket": "blog-uploads",
  "url": "{{BASE_URL}}/storage/blog-uploads/covers/hello-world.jpg"
}
```

The content type comes from the file extension.

## Upload from a form

`POST /storage/<bucket>/upload` with `multipart/form-data`, one or more parts named `file`. Up to 100 files per request.

| Query | Default | Meaning |
|---|---|---|
| `folder` | the bucket's root | Folder to put the files in |
| `overwrite` | `false` | With `false`, a name that's taken gets a number: `cat.png` becomes `cat (1).png`. With `true`, the old file is replaced |

```bash tab="curl"
curl -X POST "{{BASE_URL}}/storage/blog-uploads/upload?folder=photos" \
  -H "Authorization: Bearer $HEAVEN_KEY" \
  -F "file=@one.jpg" -F "file=@two.jpg"
```

```js tab="Node.js"
const form = new FormData();
form.append("file", new Blob([buffer], { type: "image/jpeg" }), "one.jpg");

const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads/upload?folder=photos`, {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}` },
  body: form,
});
const { files } = await res.json();
```

```python tab="Python"
res = requests.post(
    f"{HEAVEN}/storage/blog-uploads/upload",
    params={"folder": "photos"},
    headers=AUTH,
    files=[("file", open("one.jpg", "rb")), ("file", open("two.jpg", "rb"))],
)
files = res.json()["files"]
```

Response `201`: `{"files": [ ...one object per file, as for PUT... ]}`.

## Download a file

`GET /storage/<bucket>/<path>` returns the file. Add `?download=1` to make browsers save it instead of showing it.
Only images, video, audio, fonts, PDF, plain text, CSV, Markdown and JSON are shown in the browser; other types
(HTML, SVG, XML, JavaScript, archives...) are always saved as downloads.

```bash tab="curl"
curl -o cover.jpg "{{BASE_URL}}/storage/blog-uploads/covers/hello-world.jpg" \
  -H "Authorization: Bearer $HEAVEN_KEY"
```

```js tab="Node.js"
const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads/covers/hello-world.jpg`, {
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}` },
});
const bytes = Buffer.from(await res.arrayBuffer());
```

```python tab="Python"
res = requests.get(f"{HEAVEN}/storage/blog-uploads/covers/hello-world.jpg", headers=AUTH, stream=True)
with open("cover.jpg", "wb") as out:
    for chunk in res.iter_content(65536):
        out.write(chunk)
```

Public buckets need no key. Files in them are cached by browsers for 5 minutes. Downloads allow any origin (`Access-Control-Allow-Origin: *`), so web pages can load them directly.

## List a folder

`GET /storage/<bucket>?prefix=<folder>` lists one folder. Leave out `prefix` for the bucket's root.

```bash tab="curl"
curl "{{BASE_URL}}/storage/blog-uploads?prefix=covers" -H "Authorization: Bearer $HEAVEN_KEY"
```

```js tab="Node.js"
const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads?prefix=covers`, {
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}` },
});
const { folders, files } = await res.json();
```

```python tab="Python"
listing = requests.get(f"{HEAVEN}/storage/blog-uploads", params={"prefix": "covers"}, headers=AUTH).json()
```

Response `200`:

```json
{
  "bucket": "blog-uploads",
  "prefix": "covers",
  "folders": [{ "name": "2026", "path": "covers/2026" }],
  "files": [
    {
      "name": "hello-world.jpg",
      "path": "covers/hello-world.jpg",
      "size": 48213,
      "contentType": "image/jpeg",
      "modifiedAt": "2026-12-04T09:30:00.000Z",
      "url": "{{BASE_URL}}/storage/blog-uploads/covers/hello-world.jpg"
    }
  ]
}
```

## Create a temporary link

`POST /storage/<bucket>/sign` makes a link to a file in a private bucket that works without the key until it expires.

| Field | Default | Meaning |
|---|---|---|
| `path` | required | The file's path |
| `expiresIn` | `3600` | Seconds the link works, from 10 to 604800 (7 days) |

```bash tab="curl"
curl -X POST "{{BASE_URL}}/storage/blog-uploads/sign" \
  -H "Authorization: Bearer $HEAVEN_KEY" -H "Content-Type: application/json" \
  -d '{"path": "covers/hello-world.jpg", "expiresIn": 3600}'
```

```js tab="Node.js"
const res = await fetch(`${process.env.HEAVEN_URL}/storage/blog-uploads/sign`, {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.HEAVEN_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ path: "covers/hello-world.jpg", expiresIn: 3600 }),
});
const { url, expiresAt } = await res.json();
```

```python tab="Python"
link = requests.post(f"{HEAVEN}/storage/blog-uploads/sign", headers=AUTH,
                     json={"path": "covers/hello-world.jpg", "expiresIn": 3600}).json()["url"]
```

Response `200`:

```json
{
  "url": "{{BASE_URL}}/storage/blog-uploads/covers/hello-world.jpg?expires=1764844200&signature=...",
  "expiresAt": "2026-12-04T10:30:00.000Z"
}
```

An expired or edited link answers `403`. **New key** on the bucket makes every earlier link stop working.

## Rename or move

`POST /storage/<bucket>/move` with `{"from": "<path>", "to": "<path>"}`. Works for files and folders. Fails with `409` if `to` already exists.

```bash
curl -X POST "{{BASE_URL}}/storage/blog-uploads/move" \
  -H "Authorization: Bearer $HEAVEN_KEY" -H "Content-Type: application/json" \
  -d '{"from": "covers/hello-world.jpg", "to": "covers/2026/hello-world.jpg"}'
```

Response `200`: `{"from": "covers/hello-world.jpg", "to": "covers/2026/hello-world.jpg"}`.

## Create a folder

`POST /storage/<bucket>/folders` with `{"path": "<folder>"}`. Only needed for empty folders, since uploads create folders automatically.

```bash
curl -X POST "{{BASE_URL}}/storage/blog-uploads/folders" \
  -H "Authorization: Bearer $HEAVEN_KEY" -H "Content-Type: application/json" \
  -d '{"path": "covers/2027"}'
```

Response `201`: `{"name": "2027", "path": "covers/2027"}`.

## Delete a file or folder

`DELETE /storage/<bucket>/<path>`. A folder must be empty unless you add `?recursive=true`, which deletes everything in it.

```bash
curl -X DELETE "{{BASE_URL}}/storage/blog-uploads/covers/2026/hello-world.jpg" \
  -H "Authorization: Bearer $HEAVEN_KEY"
```

Response `200`: `{"ok": true}`.
