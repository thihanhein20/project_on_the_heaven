# Encrypted app data

An app can encrypt each record on the device before saving it with [App Data](app-data.md). Heaven then stores only locked blobs and can't read them, and nor can anyone who gets into the server or its backups. To look at the data in the dashboard, you **link the browser with your phone**: the phone approves, and the browser decrypts the records in the page. Heaven never receives a key.

> [!TIP]
> Only the phone can unlock the data, for one app at a time, read-only and for a few minutes. Super admins can't skip that step either: being logged in to Heaven is never enough on its own.

## How it works

1. On the app's page in the dashboard, click **View encrypted data**. The viewer page makes a one-time key pair in the browser. The private key stays in that page's memory and can't be exported.
2. The page shows a QR code with a link code and the browser's public key, plus a six-digit **check number**.
3. In your app, choose **Link a browser** and scan the code. The app shows who is asking and the same check number. If the numbers match, approve.
4. The app encrypts its data key for that browser's public key and sends the sealed key to Heaven, which passes it to the browser. Only that browser can open it.
5. The browser opens the key, reads that app user's records through a read-only grant, and decrypts them in the page, where you can browse them or [query them](#query-the-data) like MongoDB. **Browse** groups the records by a field such as `kind` (or by collection), hides columns that are empty, and opens a record's fields when you click its row, with **Copy JSON**.

Access ends when the time the phone chose is up (15 minutes by default), after 15 minutes without activity in the page, when you click **Lock now**, close the tab or log out, or when the phone revokes it. Nothing is stored in the browser.

## Who can view

An account needs the **Apps → Unlock encrypted data** permission on the app (super admins and admins have it). Without it, the **View encrypted data** button isn't shown and the API answers `403`. The permission only lets an account **ask**: the app user's phone still decides.

Each request goes to the user whose phone approves it, and the browser sees only that user's records. A request can only be used by the browser session that made it.

## Query the data

Once the phone approves, switch the viewer from **Browse** to **Query** and type a query as you would in the MongoDB shell. Press **Run** (or Ctrl/⌘ + Enter). Queries run in the page over the records it decrypted: nothing is sent to Heaven, and the time limits above still apply.

```js
// Every collection at once, or db.<collection>.find(...) for one
find({ kind: "expense", "data.amount": { $gt: 50 } }).sort({ "data.date": -1 }).limit(20)

// Totals and averages per category
aggregate([
  { $match: { kind: "expense" } },
  { $group: { _id: "$data.category", total: { $sum: "$data.amount" }, average: { $avg: "$data.amount" }, count: { $sum: 1 } } },
  { $sort: { total: -1 } }
])

// Totals per month (UTC; add timezone: "Europe/London" to use a time zone)
aggregate([
  { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$data.date" } }, total: { $sum: "$data.amount" } } },
  { $sort: { _id: 1 } }
])
```

Each document is the record's decrypted JSON plus `_id` (the document id), `_collection` and `_updatedAt` (when Heaven last stored it). Reach nested fields with dots, like `"data.amount"`.

| | Supported |
|---|---|
| Commands | `find(filter, projection)` with `.sort()`, `.skip()`, `.limit()`, `.count()`; `findOne`, `countDocuments`, `distinct(field, filter)`, `aggregate([...])`, `show collections` |
| Filters | `$eq` `$ne` `$gt` `$gte` `$lt` `$lte` `$in` `$nin` `$exists` `$regex` (or `/text/i`) `$not` `$and` `$or` `$nor` `$size` `$all` `$elemMatch` `$type` `$expr` |
| Stages | `$match` `$group` `$sort` `$limit` `$skip` `$project` `$addFields` `$set` `$unset` `$unwind` `$count` `$sortByCount` |
| In `$group` | `$sum` `$avg` `$min` `$max` `$count` `$first` `$last` `$push` `$addToSet` |
| Expressions | Arithmetic (`$add`, `$subtract`, `$multiply`, `$divide`, `$round`...), text (`$concat`, `$toLower`, `$split`...), comparisons, `$cond`, `$ifNull`, and dates (`$year`, `$month`, `$dayOfMonth`, `$dateToString`...) |
| Values | Like the shell: unquoted field names, single or double quotes, trailing commas, `ISODate("2026-01-01")`, `new Date(...)`, `/regex/i` |

- **Dates:** `ISODate(...)` also compares with times stored as numbers (seconds or milliseconds since 1970) and as ISO text, so `{ "data.date": { $gte: ISODate("2026-01-01") } }` works whichever way the app saves dates.
- **Read-only:** commands that change data, `$lookup` and JavaScript (`$where`, `$function`) aren't available.
- **Export CSV** saves the last result, all of its rows, as a file (in Browse, the records shown). That file holds the **decrypted** data, so keep it somewhere safe.

## Store records the viewer can read

Encrypt each record with AES-256-GCM and save it as a document with these fields:

| Field | Value |
|---|---|
| `v` | `1` |
| `kid` | Any short text that names the key, so the app can tell keys apart. Heaven doesn't read it |
| `enc` | Base64 of nonce (12 random bytes) ‖ ciphertext ‖ tag (16 bytes) |

- **Associated data (AAD):** a prefix your app chooses, followed by the document id, as UTF-8. For example `notes-v1:` + `5F0C8A2E-…`. A record moved to another id then fails to open.
- **Plaintext:** a JSON object. The viewer shows its fields as columns (nested objects as `parent.child`) and groups records by a repeating text field such as `kind`. Numbers in fields named like `date`, `time`, `start`, `end` or `due` that look like seconds since 1970 are shown as dates.
- **The key:** 32 random bytes made on the device. Keep it in the device's keychain and give the user a way to back it up: if it's lost, the data can't be recovered.

## Add "Link a browser" to your app

The app does four things, all with its own key from [register](app-data.md#register-an-install) as `Authorization: Bearer <key>`.

### 1. Scan the QR code

It holds a URI like this:

```text
heaven-link:v1?server=heaven.example.com&app=notes_app&link=K7QDM2XPA4&scope=read&key=BHx…
```

Check that `server` and `app` are yours. `key` is the browser's P-256 public key (65 bytes, uncompressed) in base64url. Without a camera, the user can type the code shown under the QR code (`K7QDM-2XPA4`, any case, dashes optional) and the app reads the key from step 2 instead. Then the check number is what protects the user, so always show it.

### 2. Show who is asking

`GET /data/v1/<app>/links/<code>`:

```json
{
  "linkId": "K7QDM2XPA4",
  "display": "K7QDM-2XPA4",
  "app": "notes_app",
  "scope": "read",
  "status": "waiting",
  "publicKey": "BHx…",
  "checkCode": "151145",
  "requestedBy": { "name": "Han", "email": "han@example.com" },
  "browser": "Mozilla/5.0 (Macintosh; …) Safari/605.1.15",
  "ip": "203.0.113.7",
  "createdAt": "2026-12-06T09:40:00.000Z",
  "expiresAt": "2026-12-06T09:42:00.000Z"
}
```

- **Refuse** if `publicKey` isn't the key from the QR code.
- **Compute the check number yourself** from the key: SHA-256 of the 65 key bytes, the first 4 bytes as a big-endian number, modulo 1,000,000, as six digits. Show it next to "Does the browser show this number?"
- **Ask for Face ID or the passcode** before approving, and say what you're granting: read-only, for how long, to whom.

### 3. Seal the key and approve

| Step | Algorithm |
|---|---|
| One-time key pair | P-256 (ECDH), new for every approval |
| Shared secret | ECDH between it and the browser's public key |
| Sealing key | HKDF-SHA256 of the shared secret, salt = the link id (`K7QDM2XPA4`), info = `heaven-link-v1`, 32 bytes |
| Sealed key | AES-256-GCM with a random 12-byte nonce, AAD = `heaven-link-v1:<link id>:<app>:<scope>` |
| What's sealed | The JSON `{"v": 1, "key": "<base64 of the 32-byte data key>", "aadPrefix": "<your AAD prefix>"}` |

Then `POST /data/v1/<app>/links/<code>/approve`:

| Field | Value |
|---|---|
| `ephemeralPublicKey` | Base64 of the one-time public key (65 bytes, uncompressed) |
| `sealedKey` | Base64 of nonce ‖ ciphertext ‖ tag |
| `scope` | `"read"`, the only scope |
| `expiresIn` | Seconds the browser may read, 60 to 3600. Default 900 (15 minutes) |

```js tab="JavaScript"
// Runs in any WebCrypto environment (browsers, Node 20+, Deno).
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const utf8 = (s) => new TextEncoder().encode(s);

async function approveLink({ heaven, app, appKey, linkId, browserPublicKey, dataKey, aadPrefix, minutes = 15 }) {
  const mine = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const theirs = await crypto.subtle.importKey("raw", fromB64(browserPublicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const sealing = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8(linkId), info: utf8("heaven-link-v1") },
    hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"],
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const payload = utf8(JSON.stringify({ v: 1, key: b64(dataKey), aadPrefix }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: utf8(`heaven-link-v1:${linkId}:${app}:read`) }, sealing, payload,
  ));
  const res = await fetch(`${heaven}/data/v1/${app}/links/${linkId}/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${appKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      ephemeralPublicKey: b64(new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey))),
      sealedKey: b64(new Uint8Array([...nonce, ...sealed])),
      scope: "read",
      expiresIn: minutes * 60,
    }),
  });
  if (!res.ok) throw new Error((await res.json()).error);
  return res.json(); // { ok: true, linkId, scope: "read", expiresAt }
}
```

To say no, `POST /data/v1/<app>/links/<code>/deny`.

### 4. List and revoke

`GET /data/v1/<app>/links` lists the browsers that can read this user's data right now:

```json
{ "links": [ { "linkId": "K7QDM2XPA4", "display": "K7QDM-2XPA4", "scope": "read", "requestedBy": { "name": "Han", "email": "han@example.com" }, "browser": "…", "ip": "203.0.113.7", "approvedAt": "2026-12-06T09:40:30.000Z", "expiresAt": "2026-12-06T09:55:30.000Z", "lastReadAt": "2026-12-06T09:41:02.000Z" } ] }
```

`DELETE /data/v1/<app>/links/<code>` ends one at once: the browser can't read any more.

## Limits

| | |
|---|---|
| A link request | Valid for 2 minutes, used once |
| Read access | 1 to 60 minutes, chosen by the phone; the page also locks after 15 minutes without activity |
| New requests | 10 per 10 minutes per browser session; a new one replaces the previous unanswered one |
| Unknown codes | 20 per 15 minutes per address, then `429` |
| A restart of Heaven | Ends every link: requests and grants are kept in memory only |

| Status | Meaning |
|---|---|
| `400` | A key or the sealed key isn't in the expected format, or `scope` or `expiresIn` is out of range |
| `404` | No request with that code for this app (or it isn't this user's, for revoking) |
| `409` | The request was already approved, declined or ended |
| `410` | The request expired: make a new one in the browser |
| `429` | Too many unknown codes or requests |

## What this protects, and what it doesn't

- **Protected:** the data on the server's disk, in database dumps and backups, and from anyone who can browse or query the database, including the dashboard's own **Browse data**. Every request, approval, revocation and expiry is in the Activity history, never with a key.
- **Not protected:** the viewer is a web page served by Heaven. If someone took over the server, they could change the page to copy the key after the next approval. The page loads nothing from other sites and pins its own script, and short approvals limit the damage, but reading the data in your own app avoids this risk entirely.
