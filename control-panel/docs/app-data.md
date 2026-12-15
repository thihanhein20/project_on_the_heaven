# App Data

App Data stores the data of iPhone apps and websites on Heaven without putting a connection string or server key in the app. Each install registers once, gets its own secret key and can only read and write its own documents.

> [!IMPORTANT]
> Never put a database connection string, a bucket key or the server key in an iOS app or a web page. Anyone can take them out of the app. App Data is the safe way for code on people's devices to store data on Heaven.

## How it works

1. **Create an app** on the dashboard's **Apps** page. Its name, for example `expenses`, is the **App ID**. Heaven gives it a private database, `app_expenses`, in [PostgreSQL or MongoDB](#postgresql-or-mongodb).
2. **Each install registers once.** On first launch your app calls `register` and gets a secret key (`hv_...`). Save it in the Keychain (iOS) or `localStorage` (websites). Nobody needs an account.
3. **The app reads and writes its documents** with the key: JSON objects in named collections, such as `expenses/2b9c...`. Every user only sees their own documents.
4. **Other devices catch up** with [changes](#sync-between-devices): everything written or deleted since the last sync.

All addresses start with the app's API URL, shown on its page in the dashboard:

```text
{{BASE_URL}}/data/v1/<app-id>
```

| Method | Path | Does |
|---|---|---|
| `POST` | `/register` | [Register an install](#register-an-install), returns its key |
| `PUT` | `/collections/<collection>/<id>` | [Create or replace a document](#save-a-document) |
| `GET` | `/collections/<collection>/<id>` | [Read a document](#read-documents) |
| `GET` | `/collections/<collection>?limit=&after=` | [List a collection](#read-documents) |
| `DELETE` | `/collections/<collection>/<id>` | [Delete a document](#delete-a-document) |
| `GET` | `/changes?since=<cursor>` | [Everything changed since a cursor](#sync-between-devices) |
| `GET` | `/me` | [Your usage and the app's limits](#usage-and-deleting-a-user) |
| `DELETE` | `/me` | [Delete this user and all their data](#usage-and-deleting-a-user) |

Every request except `register` sends the key:

```text
Authorization: Bearer hv_...
```

Responses are JSON. Errors look like `{"error": "No document with that id"}`; see [errors](#errors-and-limits).

## Register an install

```bash tab="curl"
curl -X POST "{{BASE_URL}}/data/v1/expenses/register" \
  -H "Content-Type: application/json" -d '{"label": "My iPhone"}'
```

```json
{ "userId": "5f0c6d2e-...", "secret": "hv_Q3...", "app": "expenses" }
```

`label` is optional (at most 80 characters) and only shown to you in the dashboard. Heaven keeps a hash of the secret, never the secret itself, so a lost key can't be shown again: the install registers again and starts empty.

> [!TIP]
> Save the key with iCloud Keychain sync (`kSecAttrSynchronizable`, as below). Then all of a person's devices use the same key, so they see the same data, and the key survives deleting and reinstalling the app.

## Client code

A small client that registers on first use, keeps the key and sends requests. The rest of this page uses it.

```swift tab="Swift"
import Foundation
import Security

struct HeavenError: Error { let status: Int; let message: String }

/// One per app: `let heaven = HeavenData(appURL: URL(string: "{{BASE_URL}}/data/v1/expenses")!)`
actor HeavenData {
    let appURL: URL
    private let account: String
    private var key: String?
    private var registering: Task<String, Error>?

    init(appURL: URL) {
        self.appURL = appURL
        self.account = "heaven:" + appURL.absoluteString
    }

    // The key, from memory, the Keychain, or a new registration.
    func apiKey() async throws -> String {
        if let key { return key }
        if let saved = Keychain.read(account) { key = saved; return saved }
        if let registering { return try await registering.value }
        let task = Task { () throws -> String in
            var req = URLRequest(url: appURL.appending(path: "register"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(["label": "iOS"])
            let (data, response) = try await URLSession.shared.data(for: req)
            try Self.check(response, data)
            struct Registration: Decodable { let secret: String }
            return try JSONDecoder().decode(Registration.self, from: data).secret
        }
        registering = task
        defer { registering = nil }
        let secret = try await task.value
        Keychain.save(secret, account)
        key = secret
        return secret
    }

    /// Sends a request with the key. Registers again if Heaven no longer knows the key.
    func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil) async throws -> Data {
        for attempt in 0..<2 {
            let url = appURL.appending(path: path)
            var req = URLRequest(url: query.isEmpty ? url : url.appending(queryItems: query))
            req.httpMethod = method
            req.setValue("Bearer \(try await apiKey())", forHTTPHeaderField: "Authorization")
            if let body {
                req.httpBody = body
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            let (data, response) = try await URLSession.shared.data(for: req)
            if (response as? HTTPURLResponse)?.statusCode == 401 && attempt == 0 {
                key = nil
                Keychain.delete(account) // the user was deleted in the dashboard
                continue
            }
            try Self.check(response, data)
            return data
        }
        throw HeavenError(status: 401, message: "Could not register")
    }

    static func check(_ response: URLResponse, _ data: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (200..<300).contains(status) { return }
        let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
        throw HeavenError(status: status, message: message ?? "HTTP \(status)")
    }
}

/// The key in the Keychain, synced to the person's other devices with iCloud Keychain.
enum Keychain {
    static func read(_ account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecReturnData as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func save(_ value: String, _ account: String) {
        delete(account)
        SecItemAdd([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: true,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
            kSecValueData as String: Data(value.utf8),
        ] as CFDictionary, nil)
    }

    static func delete(_ account: String) {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
        ] as CFDictionary)
    }
}
```

```js tab="JavaScript"
// Works in browsers and Node 18+. In a browser the key is kept in localStorage.
export function heavenData(appUrl) {
  const storageKey = `heaven:${appUrl}`;
  let key = globalThis.localStorage?.getItem(storageKey) ?? null;
  let registering = null;

  async function apiKey() {
    if (key) return key;
    registering ??= fetch(`${appUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Web" }),
    }).then(check).then((r) => r.secret).finally(() => { registering = null; });
    key = await registering;
    globalThis.localStorage?.setItem(storageKey, key);
    return key;
  }

  async function check(res) {
    const body = res.status === 204 ? null : await res.json();
    if (!res.ok) throw Object.assign(new Error(body?.error ?? `HTTP ${res.status}`), { status: res.status });
    return body;
  }

  async function send(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${appUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${await apiKey()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401 && attempt === 0) {
        key = null; // the user was deleted in the dashboard: register again
        globalThis.localStorage?.removeItem(storageKey);
        continue;
      }
      return check(res);
    }
  }

  return { send, apiKey };
}

const heaven = heavenData("{{BASE_URL}}/data/v1/expenses");
```

## Save a document

`PUT /collections/<collection>/<id>` creates the document or replaces it completely. The body is any JSON object.

- **Collection** names are 1 to 64 letters, digits, `_` and `-`, starting with a letter, such as `expenses`.
- **Ids** are 1 to 128 letters, digits and `_ . : -`. Make them on the device, for example a UUID, so a document can be saved offline and sent later without creating a duplicate.
- **Field names** can't start with `$` or contain `.`, and documents can be nested at most 32 levels deep.
- In a PostgreSQL app, text can't contain the character `\u0000` (`400`).

```swift tab="Swift"
struct Expense: Codable {
    var amount: Decimal
    var currency: String
    var note: String
    var spentAt: Date
}

let encoder = JSONEncoder()
encoder.dateEncodingStrategy = .iso8601

let id = UUID().uuidString
let expense = Expense(amount: 12.5, currency: "AUD", note: "Lunch", spentAt: .now)
try await heaven.send("PUT", "collections/expenses/\(id)", body: encoder.encode(expense))
```

```js tab="JavaScript"
const id = crypto.randomUUID();
await heaven.send("PUT", `/collections/expenses/${id}`, {
  amount: 12.5, currency: "AUD", note: "Lunch", spentAt: new Date().toISOString(),
});
```

```bash tab="curl"
curl -X PUT "{{BASE_URL}}/data/v1/expenses/collections/expenses/e1" \
  -H "Authorization: Bearer $HEAVEN_APP_KEY" -H "Content-Type: application/json" \
  -d '{"amount": 12.5, "currency": "AUD", "note": "Lunch"}'
```

The response is the saved document:

```json
{
  "collection": "expenses",
  "id": "e1",
  "data": { "amount": 12.5, "currency": "AUD", "note": "Lunch" },
  "deleted": false,
  "seq": 7,
  "createdAt": "2026-12-04T09:30:00.000Z",
  "updatedAt": "2026-12-04T09:30:00.000Z"
}
```

`seq` goes up by one with every save or delete by this user. [Changes](#sync-between-devices) use it.

## Read documents

`GET /collections/<collection>/<id>` returns one document, or `404` if there isn't one.

`GET /collections/<collection>` lists a collection in id order, 100 at a time (`limit` up to 500). When `next` isn't `null`, pass it as `after` for the next page:

```swift tab="Swift"
struct Document<T: Decodable>: Decodable {
    let collection: String
    let id: String
    let data: T?        // nil when deleted
    let deleted: Bool
    let seq: Int
}
struct Page<T: Decodable>: Decodable { let documents: [Document<T>]; let next: String? }

let decoder = JSONDecoder()
decoder.dateDecodingStrategy = .iso8601

var all: [Document<Expense>] = []
var after: String? = nil
repeat {
    let query = [URLQueryItem(name: "limit", value: "500")] + (after.map { [URLQueryItem(name: "after", value: $0)] } ?? [])
    let page = try decoder.decode(Page<Expense>.self, from: await heaven.send("GET", "collections/expenses", query: query))
    all += page.documents
    after = page.next
} while after != nil
```

```js tab="JavaScript"
const all = [];
let after = null;
do {
  const page = await heaven.send("GET", `/collections/expenses?limit=500${after ? `&after=${encodeURIComponent(after)}` : ""}`);
  all.push(...page.documents);
  after = page.next;
} while (after);
```

```json
{ "documents": [{ "collection": "expenses", "id": "e1", "data": { "amount": 12.5 }, "deleted": false, "seq": 7, "createdAt": "...", "updatedAt": "..." }], "next": null }
```

There are no queries or filters: an app keeps its own copy of its documents (for example in SwiftData or Core Data) and filters that. Use [changes](#sync-between-devices) to keep the copy up to date.

## Delete a document

`DELETE /collections/<collection>/<id>` returns `{"ok": true, "seq": 8}`, or `404` if the document never existed. Deleting it again is fine.

Heaven keeps a small marker of the deletion so that other devices learn about it from [changes](#sync-between-devices). The marker doesn't count towards the storage limit.

## Sync between devices

`GET /changes?since=<cursor>` returns everything this user saved or deleted after the cursor, oldest first, up to 500 at a time:

```json
{
  "changes": [
    { "collection": "expenses", "id": "e1", "data": { "amount": 14 }, "deleted": false, "seq": 9, "createdAt": "...", "updatedAt": "..." },
    { "collection": "expenses", "id": "e2", "data": null, "deleted": true, "seq": 10, "createdAt": "...", "updatedAt": "..." }
  ],
  "cursor": 10,
  "more": false
}
```

Start with `since=0`. Apply each change to the local copy (save it, or remove it when `deleted` is true), then store `cursor` and pass it next time. Ask again while `more` is true. Sync when the app opens and after it saves.

```swift tab="Swift"
struct Changes<T: Decodable>: Decodable { let changes: [Document<T>]; let cursor: Int; let more: Bool }

func pull() async throws {
    var cursor = UserDefaults.standard.integer(forKey: "heaven.cursor") // 0 the first time
    while true {
        let data = try await heaven.send("GET", "changes", query: [URLQueryItem(name: "since", value: String(cursor))])
        let page = try decoder.decode(Changes<Expense>.self, from: data)
        for change in page.changes {
            if change.deleted { localStore.remove(id: change.id) }
            else if let expense = change.data { localStore.upsert(id: change.id, expense) }
        }
        cursor = page.cursor
        UserDefaults.standard.set(cursor, forKey: "heaven.cursor") // after applying, so nothing is skipped
        if !page.more { break }
    }
}
```

```js tab="JavaScript"
async function pull(localStore) {
  let cursor = Number(localStorage.getItem("heaven.cursor") ?? 0);
  for (;;) {
    const page = await heaven.send("GET", `/changes?since=${cursor}`);
    for (const c of page.changes) c.deleted ? localStore.remove(c.id) : localStore.upsert(c.id, c.data);
    cursor = page.cursor;
    localStorage.setItem("heaven.cursor", String(cursor));
    if (!page.more) break;
  }
}
```

If an app stores several collections, `changes` includes all of them: decode `data` by `collection`. The last save wins when two devices change the same document.

## Usage and deleting a user

`GET /me` returns the user's usage and the app's limits:

```json
{
  "userId": "5f0c6d2e-...",
  "label": "My iPhone",
  "createdAt": "2026-12-01T08:00:00.000Z",
  "usage": { "bytes": 18230, "documents": 41 },
  "limits": { "maxBytes": 10485760, "maxDocBytes": 262144, "requestsPerMinute": 120 }
}
```

`DELETE /me` deletes the user, their key and every document they stored, at once and for good. Use it for a "Delete my data" button, then forget the saved key. The next request registers a new, empty user.

## Errors and limits

| Status | When | What the app should do |
|---|---|---|
| `400` | A bad collection name, id, field name or body | Fix the request; don't retry it |
| `401` | No key, or a key Heaven doesn't know (the user was deleted) | Forget the key and register again, as the client above does |
| `403` | The user is blocked, or the app doesn't accept new users | Show a message. Don't retry |
| `404` | No app with that App ID, or no document with that id | Check the App ID, or treat as missing |
| `413` | The document is too large, or the user's storage is full | Show a message: the owner can raise the limit |
| `429` | Too many requests a minute, too many registrations from one address (10 an hour), or too many wrong keys (30 in 15 minutes) | Wait for `Retry-After` seconds, then retry |
| `503` | The owner paused the app: `{"error": "This app is paused. Try again later.", "paused": true}` | Keep changes locally and try again later, for example when the app opens next |
| `5xx` | Something failed on the server | Retry with backoff, keep the change locally meanwhile |

Each app has its own limits, set on its page in the dashboard:

| Limit | Default | Highest |
|---|---|---|
| Users | 1,000 | 1,000,000 |
| Storage per user | 10 MB | 1 GB |
| Largest document | 256 KB | 1 MB |
| Requests per minute per user | 120 | 6,000 |

Store files, such as receipt photos, in [file storage](storage.md) through your own backend, and keep only their paths in documents.

## PostgreSQL or MongoDB

When you create an app, choose where its data is kept. The app's code and the API are the same for both;
only the database you browse and query on the dashboard differs.

| | PostgreSQL | MongoDB |
|---|---|---|
| Documents are | Rows of the table `documents`, the app's JSON in a `jsonb` column | Documents of the collection `documents` |
| Query them with | SQL in the **Query** tab | mongosh-style commands in the **Query** tab |
| Chosen by default | In the dashboard's **New app** dialog | By the [Management API](management-api.md) when `engine` is left out |

- You can't change an app's storage later. To move, create a new app and have the app save its data again.
- Apps made before PostgreSQL was offered keep using MongoDB, unchanged. Each app is tagged **PostgreSQL** or
  **MongoDB** on the Apps page.
- PostgreSQL keeps the JSON values, not their exact text: keys come back in its own order (shorter names first),
  which JSON doesn't care about.

## See the data

**Browse data** on the app's page opens its database in the dashboard. The **App view** lists the app's own collections, such as `expenses`, with their documents, users, fields and a preview, filtered by user if you like. Each document shows its fields as the app saved them, with `_id` (the document id) and `_owner` (the user).

The **Raw view** shows how App Data stores them: every document of every user is in one table or collection, `documents`, with the app's collection name in `collection` and the app's fields inside `data`. A second one, `sequences`, counts each user's changes for [sync](#sync-between-devices). Query them in the **Query** tab. In a PostgreSQL app:

```sql
SELECT key, data->>'note' AS note, (data->>'amount')::numeric AS amount
FROM documents
WHERE collection = 'expenses' AND NOT deleted
ORDER BY updated_at DESC
LIMIT 20;
```

In a MongoDB app:

```js
db.documents.find({ collection: "expenses", deleted: false }).limit(20)
```

Change documents through the API rather than by editing them in the database, so that sizes, usage and sync stay right.

If your app encrypts its records on the device, these views show only locked blobs. To read them, link the browser with your phone: see [Encrypted app data](encrypted-data.md).

## Pausing an app

**Pause** on an app's page stops its API without deleting anything: every request, including `register`, gets `503`
with `"paused": true` until you press **Resume**. Users keep their keys and data, so nothing has to be set up again.
Use it to stop an app for a while, for example during maintenance. Its database is paused this way, not from the
Databases page.

## Apps just for you

If only you use the app, open it once on each of your devices and then turn off **Allow new users** on the app's page. New installs then get `403` from `register`, so nobody else can use your server's storage even if they find the App ID. Your devices keep working. Turn it back on to add a device.

The app's page also lists every user with their storage and when they were last seen, so you can **Block** or **Delete** one.

## Privacy and the App Store

- The key identifies an install, not a person: Heaven stores no name, email or device id with it.
- What your app saves does leave the device. Declare those kinds of data (for example *Financial Info* for expenses) in the app's privacy details in App Store Connect, and mention your server in the privacy policy.
- Offer a way to delete the data from inside the app: a button that calls [`DELETE /me`](#usage-and-deleting-a-user).
- Web pages can call the API directly: it allows requests from any site and uses no cookies, so the key is the only thing that grants access. Anyone who has a user's key can read that user's data, so keep it on the device and never log it.
