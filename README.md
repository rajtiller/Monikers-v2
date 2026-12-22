# Monikers v2

A Monikers / Fishbowl party game for phones and computers. One device runs the game and gets passed to whoever is giving clues. Players can pick their cards at the same time on their own phones, or pass that one device around.

## How it plays
1. **Setup:** name the teams (2–4) and pick the settings (cards dealt, cards kept, seconds per turn, skipping on or off).
2. **Pick cards:** each player privately sees 10 dealt cards (by default), keeps 5, and can write their own. All the picks go into the bowl. There are two ways to pick:
   - **On their own phones:** tap **Open a room** on the host device. Players scan the QR code or go to the site and enter the 4-letter code. They appear on the teams as they join (tap a name to move it to another team), pick in secret, and the host starts once everyone is ready.
   - **On the host device:** add players by name and pass the device around. You can mix both, so friends without a phone pick on the host device.
3. **Rounds:** the same cards are used in all three rounds.
   - Round 1, Describe: say anything except the words on the card.
   - Round 2, One word: exactly one word per card.
   - Round 3, Charades: act it out with no words or sounds.
4. **Turns:** teams alternate, and the clue-giver rotates within each team. Tap **Got it** or **Skip** until the timer ends. On the summary screen you can un-count a card tapped by mistake. When the bowl empties, any leftover time carries into the next round.
5. **Scoring:** 1 point per card guessed in every round. The end screen shows the totals and which team got each card in each round.

Game state is saved in the browser, so a refresh or a locked phone loses nothing (a running turn comes back paused).

## Project layout
- `public/`: the site (`index.html`, `app.js`, `style.css`, `words.js` holding the card bank of about 740 cards, `vendor/qrcode.js` for QR codes)
- `netlify/functions/room.mjs`: the `/api/room` endpoint for joining from phones. Rooms are stored in Netlify Blobs, which needs no setup.
- `netlify/lib/rooms.mjs`: the room logic, shared with the local dev server
- `scripts/dev-server.mjs`: runs everything locally without Netlify

## Run locally
```sh
npm install
npm run dev        # http://localhost:8888
```
Phones on the same Wi-Fi can join at `http://<your-computer's-IP>:8888`. Rooms are kept in memory while the dev server runs. Opening `public/index.html` straight from disk works for single-device play only.

## Deploy to Netlify
`netlify.toml` publishes `public/` and builds the function from `netlify/functions`. From this folder:
```sh
npm install
netlify deploy --prod
```
The folder must be linked to the right site first (`netlify status` shows which). To redeploy on every push instead, link the repo in the Netlify dashboard (build command empty, publish directory `public`) or run `netlify init`.
