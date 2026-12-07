# MongoDB

Connect to a Heaven MongoDB database from Node.js, Python, Go or mongosh. The connection string looks like this:

```text
mongodb://blog_user:PASSWORD@{{DB_HOST}}:{{MONGO_PORT}}/blog?authSource=blog&{{MONGO_TLS}}
```

<!-- if verified -->
The string already contains everything the driver needs: the database name, where the user is stored (`authSource`) and TLS. The server's certificate is a verified one for `{{DB_HOST}}`, which drivers check on their own. Use the string as it is.
<!-- end -->
<!-- if not verified -->
The string already contains everything the driver needs: the database name, where the user is stored (`authSource`) and TLS options for Heaven's self-signed certificate. Use it as it is.
<!-- end -->

> [!IMPORTANT]
> Heaven's MongoDB accepts TLS connections only, from the internet and from the same server. Keep `tls=true` in the string: without it the server closes the connection and the driver reports a server selection timeout or `connection closed`.

## Connect

```js tab="Node.js"
// npm install mongodb
import { MongoClient } from "mongodb";

const client = new MongoClient(process.env.MONGO_URL);
await client.connect();
const db = client.db(); // the database named in the string

await db.collection("posts").insertOne({ title: "Hello", authorId: 42, createdAt: new Date() });
const posts = await db.collection("posts").find({ authorId: 42 }).sort({ createdAt: -1 }).limit(20).toArray();
```

```js tab="Mongoose"
// npm install mongoose
import mongoose from "mongoose";

await mongoose.connect(process.env.MONGO_URL);

const Post = mongoose.model("Post", new mongoose.Schema({
  title: String,
  authorId: Number,
  coverPath: String, // a path in a Heaven bucket
}, { timestamps: true }));

await Post.create({ title: "Hello", authorId: 42 });
```

```python tab="Python"
# pip install pymongo
import os
from pymongo import MongoClient

client = MongoClient(os.environ["MONGO_URL"])
db = client.get_default_database()  # the database named in the string

db.posts.insert_one({"title": "Hello", "authorId": 42})
posts = list(db.posts.find({"authorId": 42}).limit(20))
```

```go tab="Go"
// go get go.mongodb.org/mongo-driver/v2/mongo
client, err := mongo.Connect(options.Client().ApplyURI(os.Getenv("MONGO_URL")))
if err != nil {
	log.Fatal(err)
}
defer client.Disconnect(ctx)

posts := client.Database("blog").Collection("posts")
```

```bash tab="mongosh"
mongosh "$MONGO_URL"
```

## Indexes

Create indexes from your app on startup or in a migration script. They are created once and ignored afterwards:

```js
await db.collection("posts").createIndex({ authorId: 1, createdAt: -1 });
await db.collection("users").createIndex({ email: 1 }, { unique: true });
```

## Limits

- The user has the `dbOwner` role on its own database only. It cannot see or create other databases.
- **Multi-document transactions are not available.** Heaven runs MongoDB as a single server, not a replica set. Design writes so that one document update is enough, or make them safe to repeat.
- Change streams need a replica set too, so they are not available.

## Explorer and query console

The database's page has **Collections** (fields inferred from a sample of 50 documents and a preview), **Diagram** (links guessed from names like `userId` → `users`) and **Query**. The console accepts shell-style commands such as `db.posts.find({ authorId: 42 }).limit(5)`, `insertOne`, `updateMany`, `aggregate`, `createIndex` and `show collections`. Commands are read as data, never run as JavaScript.
