# Water vs. Virus — game server with online Versus

This server hosts the whole game at its web address. Single-player works there too, and **Versus** (online 1v1) works only there.

## What's in the folder
- `server.js`: the web server. It serves the game, handles accounts, room codes and ratings, and relays matches.
- `db.js`: the database connection (uses `pg`; has a built-in fallback).
- `public/index.html`: the game itself. To update the game later, replace this file.
- `package.json`, `render.yaml`: settings Render uses.

## 1. Make the database (Neon)
1. Go to neon.tech and click **New Project**. Name it something like `wvv-versus`.
2. On the project dashboard, click **Connect**.
3. Copy the connection string. It starts with `postgresql://` and ends with `?sslmode=require`.
4. Keep it private. It goes only into Render's settings, never into GitHub.

The server creates its own tables (`vs_users`, `vs_sessions`, `vs_matches`) the first time it starts.

## 2. Put the folder on GitHub
Create a new empty repository on GitHub, then run this in CMD inside this folder:

```
git init
git add .
git commit -m "Water vs Virus server with Versus"
git branch -M main
git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
git push -u origin main
```

## 3. Make the web service (Render)
1. On Render, choose **New → Web Service** and pick the repository.
2. Use these settings:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `node server.js`
3. Under **Environment**, add a variable:
   - `DATABASE_URL` = your Neon connection string from step 1
4. Click **Deploy**. When it says "Live", open the `https://….onrender.com` link. That link is the game.

On Render's free plan the server goes to sleep after about 15 minutes with no visitors. The first visit after that takes 30–60 seconds to load.

## How Versus plays
- Both players open the Render link, then go to **VERSUS** and make an account.
- One player creates a room and shares the 4-letter code. The other joins with it.
- The host picks the map and can swap sides. Each player picks up to 15 characters. In Versus every defender and every virus is unlocked.
- **Viruses** earn goo over time, plus 30% of a defender's cost whenever they destroy one. Tap a virus, then tap a lane to send it.
  - Bosses (Croakus, Blobfather) unlock at 2:00, and only one can be out at a time.
- **Defenders** play normally: collect drops, place defenders, use the shovel. Defenders are all level 1 for fairness, and Power Pearls are off.
- **Who wins:** viruses win if one reaches the house. Defenders win if they hold for 6:00.
- **Ratings:** each account has separate Defender and Virus ratings (Elo, starting at 1000). They are shown on the leaderboard.
- The defender's browser runs the battle and streams it to the virus player.
  - If the defender closes the tab, or it stops running for 30 seconds, the defender loses.
  - If either player disconnects, they have 20 seconds to come back. Reloading the page rejoins the match.
- Versus never changes anyone's saved single-player game.

## Tuning
- Balance numbers are at the top of the `versus.js` section in `public/index.html`, in the `VS` object: `START_GOO`, `GOO_BASE`, `GOO_GROW`, `KILL_REFUND`, and the `vPrice` and `vCd` functions.
- Match length can be changed with the environment variable `MATCH_SECONDS` (default `360`).
