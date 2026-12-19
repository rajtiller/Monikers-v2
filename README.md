# Monikers v2

A pass-and-play Monikers / Fishbowl party game that runs in any browser on a phone or computer. Nothing to install and no server needed.

## How it plays
1. **Setup:** name the teams (2–4), add players, and pick the settings (cards dealt, cards kept, seconds per turn, skipping on or off).
2. **Draft:** the device goes to each player in turn. Each one privately sees 10 dealt cards (by default), keeps 5, and can write their own. Every pick goes into the bowl.
3. **Rounds:** the same cards are used in all three rounds.
   - Round 1, Describe: say anything except the words on the card.
   - Round 2, One word: exactly one word per card.
   - Round 3, Charades: act it out with no words or sounds.
4. **Turns:** teams alternate, and the clue-giver rotates within each team. Tap **Got it** or **Skip** until the timer ends. On the summary screen you can un-count a card tapped by mistake. When the bowl empties, any leftover time carries into the next round.
5. **Scoring:** 1 point per card guessed in every round. The end screen shows the totals and which team got each card in each round.

Game state is saved in `localStorage`, so a refresh or a locked phone loses nothing (a running turn comes back paused).

## Run it
Open `index.html` in a browser, or serve the folder with any static host (for example `python3 -m http.server`). On a phone, use "Add to Home Screen" for a full-screen app.

Files: `index.html`, `style.css`, `app.js` (game logic), `words.js` (built-in card bank, easy to edit).

## Deploy to Netlify (when you're ready)
The site is static and `netlify.toml` is already set up (publish directory `.`, no build command). Either way takes about a minute:

- **From the Netlify dashboard:** Add new site → Import an existing project → pick this repo. Leave the build command empty and the publish directory as `.`. Every push to `main` then redeploys.
- **From your computer with the CLI:**
  ```sh
  npm install -g netlify-cli
  netlify login
  cd Monikers-v2
  netlify deploy --prod   # first run asks you to create or link a site
  ```
- **No account setup at all:** drag the project folder onto https://app.netlify.com/drop.
