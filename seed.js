// seed.js -> resets the "artworks" collection to the demo gallery.
// Usage:  node seed.js            (reads MONGO_URI from .env)
// The same data file powers the website's offline demo mode, so IDs and
// links stay identical whether the site is running on MongoDB or not.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const artworks = require('./Client/artify-project/src/data/artworks.json');

const uri = process.env.MONGO_URI;
if (!uri) {
  console.error('MONGO_URI is missing. Add it to .env first (see .env.example).');
  process.exit(1);
}

const client = new MongoClient(uri, {
  serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
});

// Non-destructive: artworks added by real users are kept.
//  1. upserts the demo artworks (fixed IDs)
//  2. removes older copies of the demo gallery (seeded with @artify.com emails)
//  3. re-points favorites from those old copies to the new ones, drops
//     favorites whose artwork no longer exists, and removes duplicates
// Pass --dry-run to only print what would change.
const DRY = process.argv.includes('--dry-run');

// identifies an image regardless of size params (medium id or picsum id)
const imageKey = (url = '') => {
  const picsum = url.match(/picsum\.photos\/id\/(\d+)/);
  if (picsum) return `picsum:${picsum[1]}`;
  return url.split('/').pop();
};

async function run() {
  try {
    await client.connect();
    const db = client.db(process.env.DB_NAME || 'smart_db');
    const artworksCol = db.collection('artworks');
    const favoritesCol = db.collection('favorites');

    const docs = artworks.map((art) => ({
      ...art,
      _id: new ObjectId(art._id),
      createdAt: new Date(art.createdAt),
    }));
    const demoIds = new Set(docs.map((d) => String(d._id)));
    const byImage = new Map(docs.map((d) => [imageKey(d.imageURL), d]));

    // old demo copies -> new demo doc
    const oldDemo = await artworksCol
      .find({ userEmail: /@artify\.com$/, _id: { $nin: docs.map((d) => d._id) } })
      .toArray();
    const remap = new Map();
    oldDemo.forEach((o) => {
      const match = byImage.get(imageKey(o.imageURL));
      if (match) remap.set(String(o._id), match);
    });

    const kept = await artworksCol
      .find({ _id: { $nin: [...docs.map((d) => d._id), ...oldDemo.map((o) => o._id)] } })
      .project({ title: 1, userEmail: 1 })
      .toArray();

    console.log(`Demo artworks to upsert: ${docs.length}`);
    console.log(`Old demo copies to replace: ${oldDemo.length} (${remap.size} matched to a new version)`);
    console.log(`User artworks kept: ${kept.length}${kept.length ? ' -> ' + kept.map((k) => k.title).join(', ') : ''}`);

    // plan favorite changes
    const validIds = new Set([...demoIds, ...kept.map((k) => String(k._id))]);
    const favorites = await favoritesCol.find({}).toArray();
    const seen = new Set();
    const favUpdates = [];
    const favDeletes = [];
    for (const fav of favorites) {
      const target = remap.get(fav.artworkId);
      const artworkId = target ? String(target._id) : fav.artworkId;
      const key = `${fav.userEmail}|${artworkId}`;
      if (!validIds.has(artworkId) || seen.has(key)) {
        favDeletes.push(fav._id);
        continue;
      }
      seen.add(key);
      if (target) favUpdates.push({ _id: fav._id, artworkId, snapshot: target });
    }
    console.log(
      `Favorites: ${favorites.length} total, ${favUpdates.length} re-pointed, ${favDeletes.length} removed (orphaned or duplicate)`
    );

    if (DRY) {
      console.log('Dry run: nothing changed.');
      return;
    }

    for (const doc of docs) {
      await artworksCol.replaceOne({ _id: doc._id }, doc, { upsert: true });
    }
    if (oldDemo.length) await artworksCol.deleteMany({ _id: { $in: oldDemo.map((o) => o._id) } });
    for (const u of favUpdates) {
      await favoritesCol.updateOne(
        { _id: u._id },
        { $set: { artworkId: u.artworkId, artworkSnapshot: u.snapshot } }
      );
    }
    if (favDeletes.length) await favoritesCol.deleteMany({ _id: { $in: favDeletes } });
    await favoritesCol.createIndex({ userEmail: 1, artworkId: 1 }, { unique: true });

    console.log(`Done. ${db.databaseName}.artworks now has ${await artworksCol.countDocuments()} artworks.`);
  } finally {
    await client.close();
  }
}

run().catch((err) => {
  console.error('Seeding failed:', err.message);
  process.exit(1);
});
