const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');

const app = express();
const port = process.env.PORT || 3000;
const DB_NAME = process.env.DB_NAME || 'smart_db';

app.use(cors());
app.use(express.json());

/* ------------------------------------------------------------------
   MongoDB connection
   - Connects lazily and reuses the client (works on Vercel serverless).
   - If the DB is missing/unreachable, routes answer 503 quickly so the
     frontend can switch to its built-in demo gallery instead of hanging.
------------------------------------------------------------------- */
let dbPromise = null;
let lastFailure = 0;
const RETRY_AFTER_MS = 30_000;

function getDb() {
  if (!process.env.MONGO_URI) {
    return Promise.reject(new Error('MONGO_URI is not set'));
  }
  if (dbPromise) return dbPromise;
  if (Date.now() - lastFailure < RETRY_AFTER_MS) {
    return Promise.reject(new Error('Database recently unreachable'));
  }

  const client = new MongoClient(process.env.MONGO_URI, {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
    serverSelectionTimeoutMS: 8000,
  });

  dbPromise = client
    .connect()
    .then(() => {
      console.log('Connected to MongoDB');
      return client.db(DB_NAME);
    })
    .catch((err) => {
      console.error('MongoDB connection failed:', err.message);
      dbPromise = null;
      lastFailure = Date.now();
      err.dbOffline = true;
      throw err;
    });

  return dbPromise;
}

async function collection(name) {
  try {
    return (await getDb()).collection(name);
  } catch (err) {
    err.dbOffline = true;
    throw err;
  }
}

const isValidId = (id) => /^[a-f0-9]{24}$/i.test(String(id));

// Wraps a route: DB problems -> 503 { offline: true }, other errors -> 500.
const route = (label, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    const offline = err.dbOffline || err.name === 'MongoServerSelectionError';
    console.error(`${label}:`, err.message);
    if (offline) {
      return res.status(503).send({ offline: true, message: 'Database unavailable' });
    }
    res.status(500).send({ message: `Failed to ${label}` });
  }
};

/* ------------------------------------------------------------------ */

app.get('/', (req, res) => {
  res.send('Artify server is running');
});

app.get(
  '/health',
  route('check health', async (req, res) => {
    const db = await getDb().catch((err) => {
      err.dbOffline = true;
      throw err;
    });
    await db.command({ ping: 1 });
    res.send({ ok: true, db: DB_NAME });
  })
);

/* ---------------------------- Artworks ---------------------------- */

app.get(
  '/artworks',
  route('get artworks', async (req, res) => {
    const { visibility, email, search, category } = req.query;
    const query = {};

    if (visibility) query.visibility = visibility;
    if (email) query.userEmail = email;
    if (category && category !== 'All') query.category = category;
    if (search) {
      const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { title: { $regex: safe, $options: 'i' } },
        { artistName: { $regex: safe, $options: 'i' } },
      ];
    }

    const artworks = await (await collection('artworks'))
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();
    res.send(artworks);
  })
);

app.get(
  '/featured-artworks',
  route('get featured artworks', async (req, res) => {
    const featured = await (await collection('artworks'))
      .find({ visibility: 'Public' })
      .sort({ createdAt: -1 })
      .limit(6)
      .toArray();
    res.send(featured);
  })
);

app.get(
  '/artworks/:id',
  route('get artwork', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).send({ message: 'Artwork not found' });

    const artwork = await (await collection('artworks')).findOne({ _id: new ObjectId(id) });
    if (!artwork) return res.status(404).send({ message: 'Artwork not found' });
    res.send(artwork);
  })
);

app.post(
  '/artworks',
  route('add artwork', async (req, res) => {
    const { _id, ...artwork } = req.body || {};
    if (!artwork.title || !artwork.imageURL) {
      return res.status(400).send({ message: 'Title and image URL are required' });
    }
    artwork.price = artwork.price === '' || artwork.price == null ? null : Number(artwork.price);
    artwork.likes = Number(artwork.likes) || 0;
    artwork.createdAt = new Date();

    const result = await (await collection('artworks')).insertOne(artwork);
    res.send(result);
  })
);

app.put(
  '/artworks/:id',
  route('update artwork', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).send({ message: 'Artwork not found' });

    // never let a client overwrite identity / counters
    const { _id, likes, createdAt, userEmail, ...fields } = req.body || {};
    if ('price' in fields) {
      fields.price = fields.price === '' || fields.price == null ? null : Number(fields.price);
    }

    const result = await (await collection('artworks')).updateOne(
      { _id: new ObjectId(id) },
      { $set: fields }
    );
    if (result.matchedCount === 0) return res.status(404).send({ message: 'Artwork not found' });
    res.send(result);
  })
);

app.delete(
  '/artworks/:id',
  route('delete artwork', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).send({ message: 'Artwork not found' });

    const result = await (await collection('artworks')).deleteOne({ _id: new ObjectId(id) });
    if (result.deletedCount === 0) return res.status(404).send({ message: 'Artwork not found' });

    // clean up favorites that pointed at it
    await (await collection('favorites')).deleteMany({ artworkId: id });
    res.send(result);
  })
);

app.patch(
  '/artworks/:id/like',
  route('like artwork', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).send({ message: 'Artwork not found' });

    const value = req.query.action === 'dec' ? -1 : 1;
    const artworks = await collection('artworks');
    const filter = { _id: new ObjectId(id), ...(value < 0 ? { likes: { $gt: 0 } } : {}) };

    await artworks.updateOne(filter, { $inc: { likes: value } });
    const updated = await artworks.findOne({ _id: new ObjectId(id) });
    if (!updated) return res.status(404).send({ message: 'Artwork not found' });
    res.send({ likes: updated.likes || 0 });
  })
);

/* ---------------------------- Favorites --------------------------- */

app.get(
  '/favorites',
  route('get favorites', async (req, res) => {
    const { email } = req.query;
    if (!email) return res.send([]);
    const favorites = await (await collection('favorites'))
      .find({ userEmail: email })
      .sort({ addedAt: -1 })
      .toArray();
    res.send(favorites);
  })
);

app.post(
  '/favorites',
  route('add favorite', async (req, res) => {
    const { artworkId, userEmail, artworkSnapshot } = req.body || {};
    if (!artworkId || !userEmail) {
      return res.status(400).send({ message: 'artworkId and userEmail are required' });
    }

    const favorites = await collection('favorites');
    const existing = await favorites.findOne({ artworkId: String(artworkId), userEmail });
    if (existing) return res.send({ alreadyExists: true, insertedId: existing._id });

    const result = await favorites.insertOne({
      artworkId: String(artworkId),
      userEmail,
      artworkSnapshot: artworkSnapshot || null,
      addedAt: new Date(),
    });
    res.send(result);
  })
);

app.delete(
  '/favorites/:id',
  route('delete favorite', async (req, res) => {
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).send({ message: 'Favorite not found' });

    const result = await (await collection('favorites')).deleteOne({ _id: new ObjectId(id) });
    if (result.deletedCount === 0) return res.status(404).send({ message: 'Favorite not found' });
    res.send(result);
  })
);

/* ------------------------------------------------------------------ */

// Vercel imports the app; locally we listen.
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Artify server is running on port:${port}`);
  });
}

module.exports = app;
