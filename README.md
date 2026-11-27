# Artify Server (Express + MongoDB)

API for the Artify art-sharing site. The React client lives in `Client/artify-project`.

## Setup
1. Copy `.env.example` to `.env` and set `MONGO_URI` (MongoDB Atlas connection string).
2. `npm install`
3. `node seed.js` loads the demo gallery (from `Client/artify-project/src/data/artworks.json`).
4. `npm start` runs on `http://localhost:3000`.

`GET /health` reports whether the database is reachable.

## Showcase mode
If the database is unreachable, every route answers `503 { offline: true }` quickly and the
client switches to its built-in demo gallery, so the site never shows up empty.

## Deploy (Vercel)
Set `MONGO_URI` (and optionally `DB_NAME`) in the Vercel project's Environment Variables, then redeploy.
