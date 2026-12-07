# File storage

Heaven stores files in **buckets**, like Google Drive folders with an HTTP API. Create one bucket per project, upload files from your app's server, and keep each file's path in your database.

## Buckets

| | |
|---|---|
| **Name** | 2 to 40 characters: lowercase letters, digits, `_` and `-`, starting with a letter. For example `blog-uploads` |
| **API key** | One key per bucket, starting with `hvn_`. It can list, upload, rename, delete and make temporary links, in that bucket only |
| **Private** (default) | Downloading needs the key or a temporary signed link |
| **Public** | Anyone with a file's URL can download it, which suits images on a website. Listing and uploading still need the key |

Create buckets, copy the key and switch between private and public on the **Storage** page of the dashboard. **New key** makes a new key and stops the old one at once.

## Files and paths

A file's **path** is its place in the bucket, for example `avatars/42.png`. Folders are created automatically when you upload to a path inside them.

- Paths can be up to 1,024 characters, and each folder or file name up to 255.
- `.` and `..` are not allowed as names, and neither are control characters or backslashes.
- Every file has a URL: `{{BASE_URL}}/storage/<bucket>/<path>`. Encode each part of the path for the URL (`encodeURIComponent` per folder name, or `encodeURI` on the whole path).

## The pattern for apps

1. Your app's server uploads the file with the bucket key.
2. It saves the returned `path` in a database row, such as `users.avatar_path = "avatars/42.png"`.
3. When it shows the file, it turns the path into a link:
   - **Public bucket:** `{{BASE_URL}}/storage/<bucket>/<path>`.
   - **Private bucket:** a temporary signed link from [`POST /storage/<bucket>/sign`](storage-api.md#create-a-temporary-link).

Storing the path rather than a full URL means you can switch a bucket between public and private, or change the server's address, without updating your data.

## Showing files to users

```js tab="Node.js"
const HEAVEN = process.env.HEAVEN_URL;
const BUCKET = process.env.HEAVEN_BUCKET;
const auth = { Authorization: `Bearer ${process.env.HEAVEN_KEY}` };

/** A link the browser can open. Public buckets: a plain URL. Private buckets: valid for one hour. */
async function fileLink(path, { isPublic = false } = {}) {
  if (isPublic) return `${HEAVEN}/storage/${BUCKET}/${encodeURI(path)}`;
  const res = await fetch(`${HEAVEN}/storage/${BUCKET}/sign`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ path, expiresIn: 3600 }),
  });
  if (!res.ok) throw new Error((await res.json()).error);
  return (await res.json()).url;
}
```

```python tab="Python"
import os, requests
from urllib.parse import quote

HEAVEN = os.environ["HEAVEN_URL"]
BUCKET = os.environ["HEAVEN_BUCKET"]
AUTH = {"Authorization": f"Bearer {os.environ['HEAVEN_KEY']}"}

def file_link(path: str, is_public: bool = False) -> str:
    """A link the browser can open. Public buckets: a plain URL. Private buckets: valid for one hour."""
    if is_public:
        return f"{HEAVEN}/storage/{BUCKET}/{quote(path)}"
    res = requests.post(f"{HEAVEN}/storage/{BUCKET}/sign", headers=AUTH, json={"path": path, "expiresIn": 3600})
    res.raise_for_status()
    return res.json()["url"]
```

## Uploads from browsers and phones

The bucket key must stay on your server. When users upload files, send them to your own backend first (a normal form or `fetch` upload), check who they are and what they may upload, then forward the file to Heaven with `PUT`. Your backend decides the path, for example `avatars/<user id>.png`.

## Safety

- Only images (PNG, JPEG, GIF, WebP, AVIF and similar), video, audio, fonts, PDF, plain text, CSV, Markdown and JSON open in the browser. Everything else, including HTML, SVG, every XML format (RSS, Atom...) and JavaScript, is always downloaded and can't run scripts, so an uploaded file can never act on the server's address. Images and the other types still work in `<img>`, `<video>` and links on your own sites.
- Uploads are written to a temporary file and moved into place when complete, so a failed upload never leaves half a file.
- Wrong keys are limited: after 30 failed attempts from one IP address in 15 minutes, requests from it get `429` for 15 minutes.
- The maximum file size is set by the server owner (500 MB by default).

The full list of endpoints is in the [Storage API](storage-api.md).
