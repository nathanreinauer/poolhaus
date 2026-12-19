const Engine = Matter.Engine,
  Bodies = Matter.Bodies,
  Composite = Matter.Composite,
  Events = Matter.Events,
  Body = Matter.Body;

// Dev/testing shortcuts: long-press Take or Stash opens the card picker,
// long-press the new card slot forces a win, and the R/W/L keys.
// Off by default: holding the new card slot for a second (easy to do by accident while reading a card) wins the
// table. Set to true while testing, and back to false before anyone else plays.
const DEV_HOOKS_ENABLED = false;

// The player's settings (see SETTINGS): their own entry, which neither a new run nor a save-version change clears
const SETTINGS_KEY = "billiards_settings";
// Saved-game version. Whenever the way the game saves its data changes in a way old saves can't handle (renamed
// saved settings, new required fields...), bump this number. The next time the game loads it throws away the old
// saved run and starts a fresh one, instead of loading data it no longer understands. Lifetime stats are kept, and so
// are the player's settings.
const SAVE_VERSION = 3;
(function enforceSaveVersion() {
  try {
    if (localStorage.getItem("billiards_save_version") === String(SAVE_VERSION)) return;
    const oldKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        key.startsWith("billiards_") &&
        key !== "billiards_global_stats" &&
        key !== "billiards_playlog" &&
        key !== SETTINGS_KEY
      )
        oldKeys.push(key);
    }
    oldKeys.forEach((key) => localStorage.removeItem(key));
    localStorage.setItem("billiards_save_version", String(SAVE_VERSION));
  } catch (err) {}
})();

// ---- THE SAVED RUN IS ONE ENTRY ("billiards_save")
// Everything saveProgress saves about the current run is kept in a single JSON entry and written in one step, so a
// save happens completely or not at all: a browser failing part-way (storage full, tab killed) can't leave a run
// that's half old and half new. Inside it, values keep their old names ("billiards_stage"...) and are strings, just
// as they were when each had its own entry. Kept as separate entries on purpose: the won-table record, the shot in
// progress, a table's trivia question, lifetime stats, the play log and the save version.
// Saves from before this (one entry per value) are read as they are, and the next save turns them into the single
// entry, so nothing is lost and no save-version bump is needed.
const SAVE_KEY = "billiards_save";
// Saved values the game no longer uses (removed features), tidied away from older saves on load
// ("billiards_wrong_trivia": struck-through wrong trivia answers, never filled in, since any pot ends the table)
const RETIRED_SAVE_KEYS = ["billiards_carried_filter", "billiards_last_save_time", "billiards_end_time", "billiards_wrong_trivia"];
const SaveStore = {
  data: null,
  load() {
    try {
      this.data = JSON.parse(localStorage.getItem(SAVE_KEY) || "null");
    } catch (err) {
      this.data = null;
    }
    try {
      RETIRED_SAVE_KEYS.forEach((key) => {
        localStorage.removeItem(key);
        if (this.data) delete this.data[key]; // (and from the single entry, at its next write)
      });
    } catch (err) {}
  },
  // A saved value (a string, or null), from the single entry, or from its own entry in an older save
  get(key) {
    if (this.data && Object.prototype.hasOwnProperty.call(this.data, key)) return this.data[key];
    return localStorage.getItem(key);
  },
  // Writes values ({ "billiards_stage": "3", ... }) in one step, on top of everything already saved
  writeAll(values) {
    let merged = Object.assign({}, this.data || {}, values);
    localStorage.setItem(SAVE_KEY, JSON.stringify(merged)); // (if this fails, the old save is left as it was)
    this.data = merged;
    Object.keys(values).forEach((key) => localStorage.removeItem(key)); // (an older save's separate copies)
  },
  set(key, value) {
    this.writeAll({ [key]: String(value) });
  },
  clear() {
    this.data = null;
  }
};
SaveStore.load();

// ---- SETTINGS: the player's choices that outlast any run, kept in their own entry (SETTINGS_KEY), which a new run
// (clearRunState) and a save-version change both leave alone.
// - handMinimized: the hand folded down to a strip of icons, so the table can fill the screen's width (see THE
//   MINIMIZED HAND)
const Settings = (() => {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {};
  } catch (err) {}
  return { handMinimized: saved.handMinimized === true };
})();
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(Settings));
  } catch (err) {}
}

// ================= Play log =================
// A quiet, compact record of every run: what was offered, what you did, and what happened. It stays on this device
// (nothing is ever sent anywhere) until you copy or download it to paste to Claude for analysis.
// - Physical events (bounces, collisions, bullets) are only ever COUNTED, so a chaotic shot is still one short line.
// - When gameplay changes, bump GAME_VERSION and add a line to GAME_CHANGELOG, so runs from before and after the change
//   can be told apart. When the log's own format changes, bump PLAYLOG_FORMAT and add a legend for the new format.
// - Logging can never break the game: every entry point is wrapped, and it switches itself off if storage fails.
const GAME_VERSION = 53;
const GAME_CHANGELOG = [
  "v1: First version with the play log (everything up to November 2026).",
  "v2: Multi-Ball trick shots also count target balls that roll in during the post-win playout. Earthquake: each ball can set it off once per shot (bullets together count as one), instead of once per shot in total. Impact Brake flashes when it engages; Alt Win shows how many blue balls are left. Saves: a table won just before closing the game, winning table 50, and losing the run to a penalty are now saved.",
  "v3: In the final tier the hazard preview card shows the next table's hazard (and that table uses it). Scorch marks are table state: card changes no longer erase them (bans, resets and new tables still do), so leftover fire from Fire lasts between tables stays put, and it moves to the same relative spot when the table size changes.",
  "v4: Locked pockets: once unlocked they stay unlocked through card changes, except a ban, which locks them again with their blockers back (a ball in the way is pushed clear).",
  "v5: Banning a card on a table still in play puts the table back to its starting point (re-dealt with the cards still held, with the leftover fire it started with), after an 'Are you sure?' once you've taken a shot. Banning after a table is won doesn't reset it. Play log: reset(ban).",
  "v6: The final tier deals TWO of the run's hazards on every table (a banned hazard leaves an empty slot). Hazard shuffler: each hazard separately ignored or shuffled. Hazard ban card: bans both. Hazard preview: shows both. Fixes: bad pockets / prize pocket / Trivia answers no longer move when cards change mid-table; a blue added by 'Every miss adds a blue' never lands on a ball's starting spot. Play log: hz= joins two hazards with +.",
  "v7: New shop. Under the exit, four rows of two pockets against the side walls: Recharge ($10) | Sell (+$10); +1 spare shot ($50, new) | +1 ban slot ($50, new); then one card for sale in each color but white, $20 each (was two cards of any color): Red/Meta | Blue/Destructive; Yellow/Utility | Green/Money. Half Off halves all of them. The cue ball waits in the middle of the shop. Closed pockets now have visible barriers instead of an X: a straight line across the pocket's mouth, from jaw to jaw, that balls bounce off like a cushion (on the cushion line at a side pocket; straight across the corner at a corner pocket, which now plays like a cut corner). It used to be an invisible wall, slightly proud of the cushion and running past both jaws, which were drawn filled in. Red = closed to every ball (Pockets are locked, Call your shots, Monty Hall's closed pockets; the line fades when the pocket opens); white = closed to the white ball, blue = to blue balls, renamed 'White ball can't be pocketed' and 'Blue balls can't be pocketed' (were '... ignore(s) pockets'; their walls used to run the whole length of every rail, slightly proud of the cushions and bouncier). Several barriers on one pocket stack side by side. Holes get rings in the same looks. Play log: shop=spare / shop=ban, and pick=shop:<card> for a card bought.",
  "v8: A bounce off a closed pocket's barrier counts as a bank shot, like any cushion (wall hits near a pocket were ignored as jaw rattles even when the pocket was closed). Under 'Walls are on fire', blue walls are burning walls: they no longer burn up (they used to burn away right after the table's first shot, paying cash). Monty Hall's 'Try one more time' and 'Ban this to replace your hand' give back exactly the spare shots lost on that table (they used to reset spares to the count when the table was dealt, before the tier pick, and gave nothing back after a reload). 'The new card is ignored' is retired for now.",
  "v9: New bonus slot ability, Pawn shop: the card in it does nothing, and is sold when its table ends for $1 per duration left ('Selling a card pays double' and the income multiplier apply, and 'Sell this to...' cards trigger). The Tier 3 pick now offers 2 of 6 abilities. Play log: pawn_shop=<card>@$<price>.",
  "v10: Tier rewards (Tiers 1, 2, 4 and 5) don't repeat until every kind has been offered: each tier's two offers come out of a bag holding each kind of reward once, refilled when it can't fill a pair. No weights: every offer left in the bag is equally likely. A reward missed at one tier is more likely at the next, and +1 hand slot is offered by Tier 4 at the latest (it used to be possible to never see it).",
  "v11: Five new bonus slot abilities (the Tier 3 pick now offers 2 of 11): The Shredder (its card is destroyed as the table ends), The Magnet (every new card is its card's color; 'The next card will be a new color' wins when they clash), The Sponge (switches off the table's hazards, its card losing 1 duration a table; one card per tier), The Hourglass (its card loses 1 duration a table; when it runs out, pick 1 of 2 prizes: +1 spare, +$10, choose the next card, or recharge all your cards) and The Leaky Faucet (each table, its card gives 1 duration to a random card in your hand). The 'Skipped cards will not show up again' hazard is now 'Skipped cards are destroyed', and destroyed cards rip in half on screen. Play log: shredder=<card>, sponge=<card>, hourglass=<prize>.",
  "v12: Destroyed cards no longer trigger removal effects (a destroyed Investment doesn't pay). The Sponge: once the card that soaked up a table leaves the slot (it runs out, is taken out or is sold), the slot locks until the next tier. The Leaky Faucet is renamed The Watering Can.",
  "v13: Ball-on-ball hits follow the true line between the two balls' centers, as the aim lines predict (the physics engine's many-sided balls, and hits noticed only once the balls overlapped, bent them by up to ~7 degrees). The tier pick's spare shots reward is +1 (was +5). Wall bullets fire away from the wall (they could start inside it and fly off the table). The rail diamonds are gone.",
  "v14: Tier 3 has two picks: a bonus slot ability, and a reward drawn like any other tier's (so +1 hand slot is offered by Tier 3 at the latest). Spare shots: 12 to start (was 9), then +2 at the start of each later tier (was +6, +3, +2, +1). The bonus slot's label always says BONUS; its ability's name is on the slot's sleeve, which explains the ability when tapped.",
  "v15: The tier reward bag holds 7 rewards: 2 hand slots, 2 duration cap raises, and 1 each of spare shots, a card and cash. Each pick's two offers come out of it (never two of the same), both leave it taken or not, and it's refilled when it can't fill a pair. Passing on one hand slot no longer all but rules out reaching 5 slots.",
  "v16: Tier 1 can offer spare shots too: every tier's reward pick draws from the same five rewards.",
  "v17: The Breaker: its card counts down 1 a table like a hand card (trick shots don't add to it) and leaves safely when it runs out; covering a lost spare shot destroys it (gone from the run). The sticky cue ball never sticks to a mine or anything fixed in place (touching a mine made the cue ball vanish), and every explosion knocks loose what's stuck in its blast. A blue ball resurrected as the cue ball carries on the shot, so a target knocked in by what the shot still sets moving (the destroyed blue's bullets) can be a trick shot. Choose where the cue ball starts: one of the 3 spots is always where it would have started (the centre under 'White ball starts in the center'). Blue balls invisible in the dark: the dark is fully dark. Bullets out of bounces stop at the cushion (they flew through it and off the table). New shop layout: the cards for sale lie on the table, each with its pocket at its corner.",
  "v18: The Cupboard is now The Extra Seat: its card works, counts down and leaves when it runs out, exactly like a hand card, except that trick shots don't add to it (it used to hold its card idle, not counting down). The Watering Can gives every card in your hand +1 each table (it gave 1 to a random one), its card still losing 1. The Boiler charges its card 3 a table (it was 1). Hand cards can be tapped to read in the shop.",
  "v19: 'Cue ball is sticky', 'Walls are sticky', 'Balls are larger' and 'Balls are smaller' are retired for now.",
  "v20: The Boiler charges its card 2 a table (it was 3). Earthquake walls shake once per shot, on the cue ball's first bounce (it was every bounce). Pockets that attract balls no longer pull a ball into a pocket closed to it (a blue ball held against a blue barrier shook there for ever), and a ball shaking in place in a pocket's pull for a second is let go until the next shot, so the table can come to rest.",
  "v21: A shot aims where you were aiming 80 ms before your finger lifted, not where it lifted (lifting nudges the aim); its strength still comes from where it lifted. This was in the game before and had been lost.",
  "v22: The marked blue ball (A marked blue ball pays $5) pays its bonus when it's sunk as a target ball too, with 'Blue balls also act as target balls' (only destroying it paid before).",
  "v23: Four new Destructive cards for bullets and fire: 'Cue ball fires 3 bullets in the opposite direction every shot', 'Bullets leave fire trails', 'Destroyed blues leave a large fiery ground zone' and 'Red ball fires a bullet at the nearest blue every time it hits a wall'.",
  "v24: 'Red ball fires a bullet at the nearest blue every time it hits a wall' is removed (new in v23). New Destructive card: 'For every ban used, 1 bullet spawns when the table starts' (on its first shot, at random open spots; they're not part of the shot, so they can't make trick shots). Fire trails and fire zones now burn until the table ends (they faded). Bullets never affect the white ball: they pass straight through it, whatever its role.",
  "v25: Fire always burns to the end of the table: no patch of fire on the felt burns down any more (scorch marks faded after about 30 seconds of play), and a burning ball's babies keep burning when it splits. Only the No more fire hazard puts fire out; the table holds up to 500 patches.",
  "v26: Fire carries over by default: each patch of fire born on a table has a 50% chance of burning again in the same place on the next table, and a carried patch never carries again (no patch lasts more than two tables). 'Fire lasts between tables' is retired. A table that resets keeps the fire it started with (fire lit since is lost). 'X bullet(s) spawn randomly at table start' (renamed from v24's ban card) sets its bullets loose again after a reset. The shop: no lists on the table (the hazards so far and banned cards are buttons in the rails), and the shop's pockets and cards are spread over the whole table.",
  "v27: 'Destroy half the blue balls at the start' is now 'Remove half the blue balls at the start': the blues it takes off aren't destroyed, so they no longer pay $1 each or count as blues destroyed.",
  "v28: Fire carries over less: each patch has a 25% chance of burning again on the next table (was 50%). Bullets that pass over fire on the table catch fire and leave a trail of fire, like balls do. The Sponge soaks up one hazard at a time: in the final tier, one of the table's two, picked at random each table. Fixed: on a won table, if anything moved while the New Card's choice was up, Take and Ban stayed disabled once it was at rest again.",
  "v29: Game modes and a main menu. The game opens on a menu table when no run is in progress (first launch, after a run ends or is reset); a run in progress always reopens straight into play. Shoot the cue ball into a mode's pocket: Classic (the game as before), Vault Mode, or Endless (coming soon). Vault Mode: pick one card (any but the Ban Me cards, Replace, Hazard preview, Crystal, Investment and Scrap for shots); the run starts with the bonus slot unlocked as The Vault holding it, and Tier 3 has only its reward pick (no ability pick). A won Vault Mode run keeps its score as that card's best. In every mode, The Vault keeps its card for the rest of the run: no more Add to hand, and it can't be sold or recharged (putting a card in asks for a Confirm). The tutorial on tables 1 to 5 moved to the menu's How to play: those tables show tips like the rest. A Vault or Extra Seat card now counts for the hazard shuffle card when a table's card-shuffle hazard is set up. Play log: mode= in each run's header.",
  "v30: Vault Mode is shorter: 3 tiers (30 tables) instead of 5. Its tiers climb by themselves instead of tier picks: hand slots 3, 4, 5; duration cap 5, 6, 7; blue balls up to 2, 4, 8; spare shots as before (12, +2 a tier). Every tier starts with a free card, 1 of 3. Hazards: none in Tier 1, one in Tier 2, then two NEW hazards together on every table of Tier 3; the hazard preview card in Tier 2 (or the shop before Tier 3) shows both. Its last tier uses the final tier's table color and music. Vault Mode best scores from the 50-table version were cleared. Classic is unchanged. Fixed: two long hazard names in 'Next hazards' wrap instead of running off the table.",
  "v31: Vault Mode's tier screens: the player picks the tier's hazards, all new ones: 1 of 2 in Tier 2, 2 of 3 in Tier 3 (both on every table of it). Each tier's first New Card is the player's pick, 1 of 3 (Take or Ban it as usual), instead of a free card into the hand. The hazard preview card shows the next tier's offers. In the shop between tiers, the hand slots and duration cap stay the finished tier's until the next tier starts.",
  "v32: Vault Mode's tier screens only pick hazards: a tier's first New Card is a normal random one again (no 1 of 3).",
  "v33: Bullets destroy blue walls ('Blue balls become walls') like any blue ball, and fly on through, instead of bouncing off them (logged as hitting a blue ball, never as a bank: trick-shot rules unchanged). Tier screens (abilities, rewards, Vault Mode's hazards): tapping an offer only selects it; Go confirms once every pick is made. Fire carries over with no limit: every patch has a 25% chance of burning again on the next table, every table (a carried patch used to never carry again). In the dark, the white ball and the red ball are always lit, whichever is the cue. The crystal is drawn with its own lines only (no outline added), in ink or white to suit the felt, and its value in the same color. Monty Hall with 'Pockets are locked': 'Try one more time' locks the pockets again (they stayed open), and Monty's ?/check marks show on pockets that are locked for now. Vault Mode starts with 8 spare shots (was 12; still +2 at the start of Tiers 2 and 3). Classic still starts with 12.",
  "v34: End screens: two buttons, Retry (Play again after a win: a new run of the same mode, and in Vault Mode the same card) and Main menu, instead of tap anywhere. Tier screens: a hazard drawn at random (Classic's tier hazard, Vault Mode's hazard offers) shuffles through other hazards' names before it lands; Vault offers can be picked once they've landed. Vault Mode's music: Tier 1 plays from Classic's Tier 1 and 2 songs, Tier 2 from Classic's Tier 3 and 4 songs, the last tier as Classic's last. Main menu: Lifetime stats button on the right rail. 'Fined $X for N empty slots' (was 'Taxed'). Vault Mode shops: Hazards so far also lists the next tier's previewed hazard offers. Choose where the cue ball starts: each spot's tap zone is about twice as wide, and the nearest spot wins.",
  "v35: Fixed Take and Ban staying disabled after a scratch or penalty reset (until a tap happened to redraw them): the reset table redraws its buttons and starts with nothing left 'moving' from the old one, and a check twice a second redraws Take and Ban if they ever fall out of step. Slow balls: a ball crawling below the at-rest speed that would still roll into a pocket counts as moving, so the shot waits for it to drop in instead of charging a spare first; any other crawling ball stops dead once the shot is judged. Blue walls burn up under 'Walls are on fire' (once a shot is taken on the table), paying like any blue ball. End screen buttons show at once, faded, and can be tapped after 1s (was: hidden for 2.5s). The drawing and physics loops carry on after an error in a frame (logged in the play log) instead of stopping. New Card slam: no click; three quieter echo thumps after the thud.",
  "v36: No gameplay change; groundwork for an Endless mode. Tier math (10 tables a tier) is in one place (TABLES_PER_TIER, getTierOf, getTableInTier, isTierStart, isTierEnd). Each mode's numbers (final table, starting shots, hand size, duration cap and its tier pick, tier spare reward, blue cap, looks, songs, cash cap, excluded cards, spare/ban/keep prices) are read from its sheet in RUN_RULES; a mode without a last table is allowed (no 'of N', no 'Tier 5' text, no tiers-left count). The table's hazards are a list (RuleState.tableHazards, saved as billiards_table_hazards; older saves' two hazard keys still load). The $99 cash cap is BaseConfig.CASH_CAP, which also caps 'Ban this to gain $X' doubling.",
  "v37: Fixes. Reopening the game after leaving the shop (on the tier screen or the table setup box) leaves the shop again instead of going back into it: it used to put you back in the shop with the next tier's hazard already seen, and logged the visit twice. Reopening during a won table's playout keeps its fire carry-over (it was lost), and which patches carry over is a stable roll (reloading can't change it). Play log: a table's first line is written once it's dealt (the first table of every tier logged blues=0 new=-, and Vault Mode's hz=-), and its t then counts from the deal; a reset line's $ no longer includes cash banked during the penalty's pause and lost with the table (it could show more than $99).",
  "v38: Endless mode (the main menu's Endless pocket is open). No last table: laps of 50 tables, Classic's run being the first lap, then the tiers start over (the blue cap, table colors and music, the hazard schedule: Tier 1 none, Tiers 2-4 a new one each, Tier 5 two of the lap's three per table). At each new lap the hand, the New Card and the bonus slot are emptied; everything else is kept. After lap 1: no tier picks, no tier spare shots ('Ban this to gain spare shots' counts the tiers left in its lap). No shop after a lap's last table: the lap screen instead, with a perk (1 of 2: +1/6th hand slot, a new bonus slot ability, +$99, resurrect 2 banned/destroyed cards, +4 ban slots, cash cap +$50) and a drawback (1 of 2: shop prices double up to the cash cap, an extra random hazard every table, blue cap +4 a tier instead of +2, lose half your spare shots, duration cap halved, lose a hand slot, bonus slot disabled) at the ends of laps 1-3; from the end of lap 4 on, +$50 and a drawback at random. Up to 6 hand slots (rows of 3 and 3). The Endless best (furthest table) is saved as each table is dealt; the left rail shows Lap, and Best / Your best / New best; the end screen shows the table and lap, the best, and what cost the last spare shot. Endless runs are counted on their own in Lifetime stats, not in runs/wins/losses. No change to Classic or Vault Mode.",
  "v39: Endless reworked. No spare shots at all after Lap 1: the shop's +1 spare shot is out of stock, the 8 ball and The Hourglass don't offer one, and 'Ban this to gain spare shots' and 'Gain X spare shot(s) if this is sold' still come up but pay nothing (struck through). Endless from the menu starts at Lap 2 (Table 51) with 11 spare shots, $80, 5 hand slots and a duration cap of 9 (the play log's typical Classic win), and its first screen picks a bonus slot ability paired with a perk (1 of 2) and a drawback (1 of 2). A won Classic run can Keep going (in place of Play again) into Lap 2 with everything it has, through the lap screen. The 'extra hazard' drawback is now 'An extra hazard each tier': the player picks it (1 of 3) at each tier's start and it's on every table of that tier. The Endless end screen's graph has a point per tier, thinned out to 7 points, named by table. Pockets are locked is now 'Pockets are locked for the first shot' (they open once it's over, or when a red touches a white); a locked-to-every-ball gate is drawn red, white and blue; the red's pocket lines show locked pockets. Fixes: banning 'Call your shots' while its prompt was up left the prompt; the prompt now keeps clear of the balls; the cue ball's start spots show on the dark table; the table setup list scrolls in a fixed height instead of squeezing its rows. The shop has a Destroyed cards button. Play log: mode=classic>endless, KEEP GOING, start_offers, extra_offers; Endless runs can log about 3x more.",
  "v40: Every mode starts with 12 spare shots: Vault Mode (was 8) and Endless from the menu (was 11) now match Classic. Vault Mode still gets +2 at the start of Tiers 2 and 3, as Classic does at each tier. Music: a new run starts its own song as it begins, over its first screens; the main menu's song used to play on into Table 1 and switch partway through it. The play log's cfg now records STARTING_SHOTS (in place of VAULT_STARTING_SHOTS).",
  "v41: Endless's spare shot cards that pay nothing after Lap 1 are struck through in the shop too, with the same note, and the note ('No spares after Lap 1') is lighter (weight 500, was 900) everywhere. The 'An extra hazard each tier' drawback offers 1 of 2 hazards (was 1 of 3; 2 of 3 when taken twice).",
  "v42: The hand can be minimized: a Hide button in the bottom right corner (Show, in the same spot, brings it back; tapping the strip does too). With the hand minimized, the rails' numbers move to a bar across the top, the hazards go on one line under it (each an equal share, cut short with \"...\", tappable to read; the shop's and the main menu's list buttons go there too), the table's frame touches both edges of the screen (42% wider on a 400px phone), the New Card, action buttons and bonus slot shrink to one short row, and the hand becomes a strip of icons: each card's category color and shape with its duration in the corner (red on its last table). It's a setting, kept between runs and visits (billiards_settings). No change to the game itself.",
  "v43: On iPhones the game is laid out between the screen's safe areas (the strip under the status bar and the home indicator's at the bottom), so nothing sits under the clock, and with the hand minimized nothing sits in the rounded bottom corners (the full hand still runs off the bottom of the screen, as before; the Hide / Show button is lifted clear of the corners either way); the table is a little smaller to make room. In a home screen web app the status bar is solid paper instead of a blur of the table (iOS 26 blurs it unless something fixed to the top of the page gives it a color). No change to the game itself.",
  "v44: The table is drawn sharp at any size: its canvas has as many pixels as the screen shows it with (up to 2.5 per table unit; on a 3x phone 2.25 with the hand minimized, 1.5 beside the rails), where it used to have one per unit, stretched. Checked again whenever the table changes size on screen. No change to the game itself (the physics and taps use the table's own units, as before).",
  "v45: Text written over the table moves clear of every ball (blues and mines too): \"Tap a spot to place the cue ball\" (which avoided only the spots and the target ball), \"Tap a pocket to call your shot\" (not the mines), and the trivia question's box (which never moved; it moves only while the balls are still). The prompts try more heights. With the hand minimized, a trick shot shows in a banner over the top of the table instead of taking the hazards' line, which pushed the table down. The iPhone home screen app's status bar: the paper strip behind it now takes taps, as Safari needs to use its color instead of a blur. Hidden: hold the Endless best at the main menu for 1.5 seconds to reset it.",
  "v46: Endless: every new lap (Lap 2 on) starts the emptied hand with a card, 1 of 5 at random (no Ban Me cards), at full duration, after the lap screen and its extra hazard pick. The lap screen's perk and drawback are one pick, 1 of 2 options, each a perk with a drawback (was a perk 1 of 2 and a drawback 1 of 2), and Endless from the menu's start screen is 1 of 2 options, each a bonus slot ability, a perk and a drawback. The 'A new bonus slot ability' perk is gone: the ability is only picked once (Classic's Tier 3, or the start screen). Endless from the menu starts with 3 spare shots (was 12); Keep going still keeps the Classic run's. Play log: lap_offers=lap:<perk>+<drawback>, start_offers=start:<ability>+<perk>+<drawback>, lap_cards, pick=lap_card:<card>.",
  "v47: Keep going's Lap 2 options look like Endless's start screen from the menu: an ability, a perk and a drawback each, the ability being the one the Classic run already has, the same in both (and, as on the start screen, never 'Bonus slot disabled'). Play log: that lap's lap_offers are start:<its ability>+<perk>+<drawback>.",
  "v48: Endless from the menu starts with $25 (was $80). The 'Resurrect 2 cards' perk is only offered when there are at least 2 banned or destroyed cards to bring back and room in the hand for both (it needed just 1 card), and never with 'Lose a hand slot' when that would leave too little room.",
  "v49: The exploding cue ball ('Cue ball explodes on impact') follows the aim lines: the ball it hits is pushed along the line the aim line shows (it was pushed along the line between the two balls once they'd overlapped, up to ~20 degrees off on a hard cut), and the cue ball glances off along the enhanced aim line's path (it mostly rolled straight on). The hit ball's push is as strong as before. Choosing a card is always three cards to a row: Endless's 5 are a row of 3 and a row of 2 (some phones showed 4 and 1).",
  "v50: Endless's drawbacks are gone. Instead each lap after the first is harder: every tier gets one more hazard than the lap before (Lap 2's tiers have 1, 2, 2, 2 and 2 + 1 at a time; Lap 3's 2, 3, 3, 3 and 2 + 2), drawn at random at the tier's start and on every table of it (they don't shuffle with the final tier's assorted pair), one more blue ball in every tier's cap, and shop prices up by half the normal price (x1.5, x2, x2.5...). The lap screen's options are a perk with Tier 1's hazards (plus the ability on Endless's first screen and Keep going's Lap 2); from Lap 5 on, +$50 and Tier 1's hazards drawn at random. Endless from the menu starts with 5 spare shots (was 3).",
  "v51: How to play has a tab for each mode, in the main menu's colors and shapes: Vault Mode, Classic (where it opens) and Endless. The long Endless tip is gone from the tables: its rules are in the Endless tab.",
  "v52: How to play's Vault and Endless tabs rewritten as how each differs from Classic, every number read from the game's values (so it follows any change). Endless's +1 blue ball and +1 hazard per lap are now values of their own (LAP_BLUE_CAP_STEP, LAP_HAZARD_STEP).",
  "v53: Resurrect's pick shows its cards' text with the values filled in (it showed '$ban_val'), and the cards it brings back go back into the pool of available cards instead of into the hand (it no longer needs room in the hand). The Sponge's card is used up when its tier ends, so a new one can go in next tier (a long one soaked on into the next tier). The Ban button's price, and the Take button's under 'The Take button costs cash', go up with Endless's laps like the shop's (x1.5 on Lap 2, x2 on Lap 3...). Halving an odd amount rounds in the player's favor: half off rounds the price down ($75 is $37, was $38, Endless's lap prices included), 'cash is halved' takes the smaller half, and 'Half the pockets are bad' makes an odd count's extra pocket a safe one."
];
// Notes printed near the top of every export, for whoever (or whatever AI) reads the log. Edit them freely.
const PLAYLOG_NOTES = [
  "This game is in active development, and these logs are recorded while it changes. GAME_VERSION and the CHANGELOG only cover the bigger gameplay changes: smaller fixes, tuning, new or reworked cards and bug fixes can land between runs (even in the middle of a run) without a new version. So a pattern that shifts between runs, or something odd in older runs, may simply be the game changing: check with the developer before calling it a balance problem or a bug.",
  "The log itself has been fixed along the way too (see each LEGEND). In log format 1: times (t, po) used the wall clock, so they include time away from the game; an attempt still open when the game closed was lost (its entry is missing, and the next one starts at .a2); 8-ball playouts include the time spent choosing the reward; tr marked every trick shot, rewarded or not.",
  "So far every run was played by the developer, who knows the game's strategies and tricks: expect much stronger, faster runs than a new player's."
];
const PLAYLOG_FORMAT = 2;
const PLAYLOG_KEY = "billiards_playlog";
const PLAYLOG_LEGENDS = {
  1: [
    "R = a run: id, game version (v), log format (f), start date/time, DEV if the developer menu was used, from=T# if logging started mid-run, cfg = tunable settings in effect.",
    "T<table>[.a<attempt>] = one attempt at a table (an attempt ends with a win, a reset after a penalty/scratch, or the end of the run). tier, hz = hazard(s) in effect (- for none; in the final tier two are joined by +), blues = blue balls at the start, 8ball = an 8-ball table, new = this table's New Card id:duration, h = the cards in hand when it changed since the last table (omitted = unchanged).",
    "  s<n> = one shot. Result: keep (the shot kept its spare shot), lost (cost a spare shot), win (won the table), pen (sank a penalty ball: table resets), scr (scratched the cue ball). d=<total>(<cause>:<n>,...) = blue balls destroyed by cause (bullet, missile, explosion, fire, absorb, line = clothesline/tether, pocket = hungry pocket, other). $ = change in cash (including cash banked during the shot). bul = bullets fired, wh = cue-ball wall hits, awh = wall hits by other balls through the ANY ball card. Flags: mv = re-shot while moving, hs = used hold-to-stop, tr = trick shot rewarded, free = the free shot was used. t = seconds.",
    "  +<n> more shots = shots beyond the per-table limit, folded into one line (with their blue kills).",
    "  e = events at that table: ban=<card>@$<cost>, pick=<menu>:<card> (a card chosen from a menu; menus: choose_next_mod, shop, eight_ball_reward, dev...), 8ball=<reward chosen>, trivia=ok/no, monty=ok/no, shop=<pocket>@$<cash before>, hzban=<hazard> (a hazard banned).",
    "  = <result> = how the attempt ended: win / win(alt) (destroyed all blues) / reset(pen) / reset(scr) / reset(ban) (a ban put the table back to its start) / lost / abandoned. shots, spares = spare shots left, $ = cash at the end, t = seconds, new>take/skip/ban/full = what happened to the New Card (full = the hand had no room), ff = fast-forward used, po=<s> = seconds of physics after the win (! = hit the time cap).",
    "S<table> = a shop visit: cash in -> cash out, seconds, and its events.",
    "END = how the run ended: won, lost@T<table>, or abandoned@T<table> (the run was reset), final cash, run time in minutes. ERR = game errors seen during the run (first line only, xN = times).",
    "(capped) after a run means it hit the size limit and later tables were logged as end lines only; '(N more table(s) not logged)' means even those stopped."
  ],
  // Format 2: times are active play time; an attempt open when the game closes carries on after the reload (in format
  // 1 it was lost, and the next attempt number started); Monty Hall says whether the player switched.
  2: [
    "R = a run: id, game version (v), log format (f; f1>2 = a run that was being logged when format 2 arrived, see '(log format 2 from here)'), start date/time, DEV if the developer menu was used, from=T# if logging started mid-run, mode = the game mode (v29+: classic, or vault:<card> for a Vault Mode run, that card in The Vault all run, 30 tables from v30; endless from v38, see L below, which from v39 starts at T51 (Lap 2) with set spares (v46-v49: 3, v50+: 5), cash (v48+: $25), 5 hand slots and duration cap 9; classic>endless (v39+) = a won Classic run that kept going into Endless, see KEEP GOING; runs without one are Classic), cfg = tunable settings in effect.",
    "T<table>[.a<attempt>] = one attempt at a table (an attempt ends with a win, a reset after a penalty/scratch, or the end of the run). An attempt still going when the game closes carries on after the reload, in the same entry. L<n> (Endless, v38+) = the lap (50 tables each; tier counts within the lap). tier, hz = hazard(s) in effect (- for none; in the final tier two are joined by +), blues = blue balls at the start, 8ball = an 8-ball table, new = this table's New Card id:duration, h = the cards in hand when it changed since the last table (omitted = unchanged).",
    "  s<n> = one shot. Result: keep (the shot kept its spare shot), lost (cost a spare shot), win (won the table), pen (sank a penalty ball: table resets), scr (scratched the cue ball). d=<total>(<cause>:<n>,...) = blue balls destroyed by cause (bullet, missile, explosion, fire, absorb, line = clothesline/tether, pocket = hungry pocket, other). $ = change in cash (including cash banked during the shot). bul = bullets fired, wh = cue-ball wall hits, awh = wall hits by other balls through the ANY ball card. Flags: mv = re-shot while moving, hs = used hold-to-stop, tr = trick shot rewarded, tr- = a trick shot with no reward because of the 'Trick shots don't give rewards' hazard (in format 1, tr marked every trick shot, rewarded or not), free = the free shot was used, interrupted = the game closed during the shot (charged as a miss on reload). t = seconds of active play (all times in the log stop while the game is hidden or closed and while it sits idle; time choosing the 8 ball's reward isn't counted in a shot or a playout).",
    "  +<n> more shots = shots beyond the per-table limit, folded into one line (with their blue kills).",
    "  e = events at that table: ban=<card>@$<cost>, pick=<menu>:<card> (a card chosen from a menu; menus: choose_next_mod, shop, eight_ball_reward, dev...), 8ball=<reward chosen>, trivia=ok/no, monty=ok/no (+ '(switched)' when the player tried the other pocket), shop=<pocket>@$<cash before>, hzban=<hazard> (a hazard banned), pawn_shop=<card>@$<price> (a card the bonus slot sold as the table ended, with the ability players see as The Scale; v9+), shredder=<card> (destroyed by The Shredder as the table ended, v11+), sponge=<card> (that table's hazards were soaked up by The Sponge, v11+), hourglass=<prize> (The Hourglass's prize, picked as this table started, v11+). Endless (v38+), at a lap's first table: lap=<n> (a new lap: the hand and bonus slot emptied), lap_offers=lap:<perk>+<hazard>&<hazard>...+lap:<perk>+<hazard>&... (v50+: the lap screen's 2 options, each a perk with Tier 1's hazards, one per lap after the first; tier_pick= the one picked; a Keep going run's Lap 2: start:<its ability>+<perk>+<hazard>, the same ability in both. v46-v49: lap:<perk>+<drawback>, v47-v49's Keep going Lap 2 start:<its ability>+<perk>+<drawback>; v38-v45: perk:<id>+perk:<id>+drawback:<id>+drawback:<id>, 1 of each picked), lap_late=<hazard>+... (v50+, from lap 5 on: Tier 1's hazards drawn at random, with +$50; v38-v49: the drawback drawn at random), lap_resurrect_offers (the Resurrect perk's own pick: revive:<card>; v38-v45 also lap_ability_offers, ability:<id>, for a perk that's gone), lap_cards=<card>+... (v46+: the 5 cards offered for the emptied hand, after the lap screen) and pick=lap_card:<card>. Endless from the menu (v39+), at T51: start_offers=start:<ability>+<perk>+<hazard>+start:<ability>+<perk>+<hazard> (v50+: the start screen's 2 options, each a bonus slot ability, a perk and Tier 1's hazard; v46-v49: start:<ability>+<perk>+<drawback>; v39-v45: start:<ability>+<perk>+start:<ability>+<perk>+drawback:<id>+drawback:<id>, an ability with a perk, and a drawback). v50+: every tier of a lap after the first has one extra hazard per lap after the first (drawn at random at the tier's start; Tier 1's from the lap screen), on every table of the tier after its own, all in hz=; each tier's blue cap is one higher per lap after the first; shop prices are x(1 + 0.5 per lap after the first). The extra_hazard drawback (v39-v49: 'An extra hazard each tier', picked by the player; v38's drew one at random every table): extra_offers=extra:<hazard>+... (1 of 2, or 2 of 3 with the drawback taken twice; v39-v40: one more offer) (picked right after the lap screen), or extra:<hazard> offers in tier_offers (a tier's start), and tier_pick=extra:<hazard>; the hazards picked are on every table of that tier, in hz=.",
    "  = <result> = how the attempt ended: win / win(alt) (destroyed all blues) / reset(pen) / reset(scr) / reset(ban) (a ban put the table back to its start) / lost / abandoned / closed (left open, and the game had moved on by the next load). shots, spares = spare shots left, $ = cash at the end, t = seconds, new>take/skip/ban/full = what happened to the New Card (full = the hand had no room), ff = fast-forward used, po=<s> = seconds of physics after the win (! = hit the time cap).",
    "S<table> = a shop visit: cash in -> cash out, seconds, and its events. shop=<pocket> = a pocket used: top_up (recharge a card), scrap (sell a card), mod_1..mod_4 (the cards for sale, one per color: Meta, Utility, Money, Destructive; from game v7, before that mod_1/mod_2 were two cards of any color), spare (+1 spare shot, v7+), ban (+1 ban slot, v7+). pick=shop:<card> = the card bought (v7+).",
    "END = how the run ended: won, lost@T<table>, or abandoned@T<table> (the run was reset), final cash, run time in minutes. ERR = game errors seen during the run (first line only, xN = times).",
    "KEEP GOING (v39+) = a won Classic run carried on into Endless from its end screen: the same entry goes on (mode=classic>endless), its END line comes at the Endless run's real end; the tables after it are Lap 2 on, with everything the Classic run had.",
    "(capped) after a run means it hit the size limit and later tables were logged as end lines only; '(N more table(s) not logged)' means even those stopped. (v39+: an Endless run's limit is about three times Classic's.)",
    "No spare shots after Lap 1 (Endless, v39+): the shop's spare pocket is out of stock, the 8 ball and The Hourglass offer none, and ban_for_shots / scrap_for_shots pay nothing; a table put back to its start still refunds the spares lost on it."
  ]
};
// ---- DORMANT CODE (an index): the retired cards below are out of the game (never offered, and tidyLoadedCards takes
// them out of old saves), but most kept their supporting code on purpose, so a card can come back by uncommenting its
// definition in CardLibrary (each is there, marked "RETIRED for now"). Until then that code never runs: its checks are
// always false and its branches never taken. Where each one's code is, by name (line numbers move):
// - pause_mod: isEffectivelyPaused (checked wherever a card's effect is counted), tickActiveCards (recharging and
//   un-pausing), renderActionList (the setup screen's Recharge / Resume button), the RECHARGING banner in createCardDOM
//   and renderBonusSlot (.banner-recharging in style.css), RuleState.pauseUsedThisStage.
// - nullifier: DerivedState.isNullifierActive and the checks that read it (checkCardActive, applyCardEffects,
//   getIncomeMultiplier, isMaxNewModsActive, applyTrickShotRewards, advanceStageCards, isNewColorFilterOn,
//   filterCardsByCategory, setupStagePhase1 / 2, renderNewCardAndButtons' greying, openActionMenu / openSetupScreen).
// - freeze_mods: DerivedState.isFreezeActive, tickActiveCards (nothing expires), renderHandRows (the locked look),
//   setupStagePhase1 (no card shuffle while frozen).
// - category_filter: filterCardsByCategory, CardState.lingeringCategoryFilter, a card's targetCategory (openCardMenu,
//   addPendingCardsToHand, spinSlotMachine, the setup screen's CHANGE button in renderActionList), and the card text's
//   {FILTER_TARGET} (fillCardTextPlaceholders).
// - show_info: RuleState.isShowInfoActive (drawGameStats, drawTip, drawOverlayText).
// - off_tier_music: AudioSys.playProceduralStageMusic (isOffTierActive).
// - sticky_cue: PhysicsState.isSticky; processStickyCollision, updateStickyBalls, unstickBall, releaseStuckBall; the
//   stuckTo checks in collectPocketingEvents, willRollIntoPocket, correctBallHits and the trick-shot scan; the carried
//   weight in a shot (handlePointerEnd).
// - sticky_walls: PhysicsState.isStickyWalls (the end of the main collisionStart handler).
// - chunky_up / chunky_down: RuleState.globalSizeClassOffset (ball size classes in instantiateTable, splitting and
//   absorbing), syncBallSizesToCards and separateOverlappingBalls (resizing balls already on the table),
//   PhysicsState.tableSizeOffset.
// - fire_carries_over: no code of its own. Fire carries over by default now (captureCarriedFire); the card would need
//   that to check for it again.
// - red_wall_bullets: removed outright (v24): no code and no commented definition.
// Cards that were removed from the game (still named in old logs)
const RETIRED_CARDS = {
  off_tier_music: ["Play music from a different tier", "meta"],
  show_info: ["Show stats", "meta"],
  freeze_mods: ["Other cards can't expire or be shuffled", "meta"],
  pause_mod: ["Recharge 1 card per table", "meta"],
  category_filter: ["The next table's card will be a chosen color", "meta"],
  nullifier: ["The new card is ignored", "meta"],
  sticky_cue: ["Cue ball is sticky", "utility"],
  sticky_walls: ["Walls are sticky", "utility"],
  chunky_up: ["Balls are larger", "utility"],
  chunky_down: ["Balls are smaller", "utility"],
  red_wall_bullets: ["Red ball fires a bullet at the nearest blue every time it hits a wall", "anti_blue"], // (v23 only)
  fire_carries_over: ["Fire lasts between tables", "anti_blue"]
};
const PLAYLOG_TUNABLES = [
  "BULLET_BONUS_BOUNCES", "MAX_SPLIT_BULLETS", "WALL_BULLET_COUNT", "POCKET_SPRAY_BULLETS", "POCKET_LIGHTNING_RADIUS",
  "CHAIN_LIGHTNING_RANGE", "WALL_HIT_CASH", "INTEREST_PERCENT", "CONSOLATION_PRIZE",
  "BLUE_BOUNTY_REWARD", "EXTRA_BAN_SLOTS", "START_DURATION_CAP", "DURATION_CAP_PICK", "WIN_SETTLE_MAX_MS",
  "POST_WIN_FAST_FORWARD", "SHOTGUN_BULLETS", "SHOTGUN_SPREAD_DEGREES", "BULLET_TRAIL_SPACING", "BULLET_TRAIL_MAX",
  "FIRE_ZONE_SIZE", "FIRE_CARRY_CHANCE", "STARTING_SHOTS"
];

const PlayLog = {
  data: null,
  run: null,
  table: null,
  shop: null,
  shot: null,
  disabled: false,
  lastStage: null,
  lastAttempt: 0,

  guard(fn) {
    if (this.disabled) return undefined;
    try {
      return fn();
    } catch (err) {
      return undefined;
    }
  },
  now() {
    return Date.now();
  },
  // Durations (shot t, table t, shop t, po) are measured on the run's active play time (see RUN TIME), not the
  // wall clock: it stops while the game is hidden or closed and while it sits idle, so time away from the game
  // never shows up in them. It's saved with the run, so an attempt picked up after a reload keeps counting from where
  // it was.
  clock() {
    return getRunPlayMs();
  },
  since(t0) {
    return Math.max(0, this.clock() - (t0 || 0));
  },
  stamp() {
    let d = new Date();
    let pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  },
  cash() {
    return (RuleState.blueCurrency || 0) + (RuleState.bankedCurrency || 0);
  },
  handIds() {
    return CardState.activeCards.filter((m) => !m.queuedForRemoval).map((m) => m.id);
  },

  load() {
    this.guard(() => {
      let raw = localStorage.getItem(PLAYLOG_KEY);
      this.data = raw ? JSON.parse(raw) : null;
      if (!this.data || !Array.isArray(this.data.runs)) this.data = { runs: [] };
      // pick up the run that was being logged before the page was closed
      let open = this.data.runs.filter((r) => r.open);
      this.run = open.length ? open[open.length - 1] : null;
      if (this.run) {
        this.lastStage = this.run.lastStage || null;
        this.lastAttempt = this.run.lastAttempt || 0;
        // The attempt, shot and shop visit that were still open when the game closed (see save) carry on. If the
        // game has moved on from that table by the time it's next used, it's closed then (see ensureTable).
        let t = this.run.openTable;
        if (t) this.table = Object.assign({}, t, { flags: new Set(t.flags || []) });
        let s = this.run.openShot;
        if (s && this.table) this.shot = Object.assign({}, s, { flags: new Set(s.flags || []) });
        if (this.run.openShop) this.shop = this.run.openShop;
        // A run that was being logged in an older format carries on in this one, marked where the change happened
        if (this.run.f !== PLAYLOG_FORMAT) {
          this.run.formats = [...(this.run.formats || [this.run.f]), PLAYLOG_FORMAT];
          this.run.f = PLAYLOG_FORMAT;
          this.run.lines.push(`(log format ${PLAYLOG_FORMAT} from here)`);
        }
      }
    });
    if (!this.data) this.data = { runs: [] };
  },
  save() {
    this.guard(() => {
      if (!this.data) return;
      if (this.run) {
        this.run.lastStage = this.lastStage;
        this.run.lastAttempt = this.lastAttempt;
        // (the attempt, shot and shop visit still open: their lines are only written when they end, so without these
        // closing the game mid-table lost them, and the reload started the next attempt number)
        this.run.openTable = this.table ? Object.assign({}, this.table, { flags: [...this.table.flags] }) : null;
        this.run.openShot = this.shot && this.table ? Object.assign({}, this.shot, { flags: [...this.shot.flags] }) : null;
        this.run.openShop = this.shop || null;
      }
      this.trim();
      for (let tries = 0; tries < 4; tries++) {
        try {
          localStorage.setItem(PLAYLOG_KEY, JSON.stringify(this.data));
          return;
        } catch (err) {
          // storage full: drop the oldest finished runs and try again
          let finished = this.data.runs.filter((r) => !r.open);
          if (finished.length === 0) break;
          let drop = Math.max(1, Math.ceil(finished.length / 4));
          this.data.runs = this.data.runs.filter((r) => r.open || !finished.slice(0, drop).includes(r));
        }
      }
      this.disabled = true; // still can't save: stop logging for this session rather than risk anything
    });
  },
  trim() {
    let runs = this.data.runs;
    while (runs.length > BaseConfig.LOG_MAX_RUNS) {
      let idx = runs.findIndex((r) => !r.open);
      if (idx < 0) break;
      runs.splice(idx, 1);
    }
    let total = JSON.stringify(this.data).length;
    while (total > BaseConfig.LOG_MAX_TOTAL_KB * 1024 && runs.length > 1) {
      let idx = runs.findIndex((r) => !r.open);
      if (idx < 0) break;
      total -= JSON.stringify(runs[idx]).length;
      runs.splice(idx, 1);
    }
  },

  ensureRun() {
    if (this.run) return this.run;
    let cfg = PLAYLOG_TUNABLES.filter((k) => BaseConfig[k] !== undefined)
      .map((k) => `${k}=${BaseConfig[k]}`)
      .join(",");
    this.run = {
      id: this.now().toString(36),
      v: GAME_VERSION,
      f: PLAYLOG_FORMAT,
      start: this.stamp(),
      // (a run's first table is 1, or 51 for Endless from the menu: see ENDLESS_START)
      from: RuleState.currentStage > getRunFirstTable() ? "T" + RuleState.currentStage : "",
      mode: getRunModeLogName(), // (see GAME MODES)
      cfg: cfg,
      dev: [],
      errors: {},
      lines: [],
      bytes: 0,
      capped: false,
      open: true,
      lastHand: null
    };
    this.lastStage = null;
    this.lastAttempt = 0;
    this.data.runs.push(this.run);
    return this.run;
  },
  appendLines(lines, endLineOnly) {
    let run = this.ensureRun();
    let add = run.capped && endLineOnly ? [endLineOnly] : lines;
    let size = add.reduce((n, l) => n + l.length + 1, 0);
    // (an Endless run gets more room: its runs go on far past Classic's 50 tables, see LOG_MAX_ENDLESS_RUN_KB)
    let maxKB = isEndlessRun() ? BaseConfig.LOG_MAX_ENDLESS_RUN_KB : BaseConfig.LOG_MAX_RUN_KB;
    if (!run.capped && run.bytes + size > maxKB * 1024) {
      run.capped = true;
      add = endLineOnly ? [endLineOnly] : [];
      size = add.reduce((n, l) => n + l.length + 1, 0);
    }
    // hard ceiling: even end lines stop at 1.5x the limit (the run notes how many tables were left out)
    if (run.capped && run.bytes + size > maxKB * 1024 * 1.5) {
      run.dropped = (run.dropped || 0) + 1;
      return;
    }
    run.lines.push(...add);
    run.bytes += size;
  },

  ensureTable() {
    if (RuleState.isShopActive) return this.ensureShop();
    if (this.table && this.table.stage === RuleState.currentStage) return this.table;
    // (an attempt left open at another table, e.g. one picked up after a reload that the game has since moved past)
    if (this.table) {
      this.endShot();
      this.closeTable(this.table.result || "closed", null);
    }
    this.ensureRun();
    let stage = RuleState.currentStage;
    let attempt = this.lastStage === stage ? this.lastAttempt + 1 : 1;
    this.lastStage = stage;
    this.lastAttempt = attempt;
    this.table = {
      stage: stage,
      attempt: attempt,
      prevHand: this.run.lastHand, // (the hand logged before this attempt: h= is only written when it has changed)
      header: "",
      shots: [],
      extra: { n: 0, kills: 0 },
      events: [],
      flags: new Set(),
      t0: this.clock(),
      pausedMs: 0, // (time with the table frozen for a menu during the playout, see notePause)
      bannedHazards0: RuleState.bannedHazards.length,
      result: null,
      winTime: null,
      playout: null
    };
    this.writeHeader(this.table);
    return this.table;
  },
  // An attempt's first line ("T12 tier2 hz=... blues=... new=... h=..."), from the table as it is now. Written as the
  // attempt's entry starts, and again once its table has been dealt (see noteDeal): an entry can start before the deal
  // (the tier screen's offers and pick, a card chosen for the New Card slot, the slot machine...), when the table's
  // blue balls and New Card aren't there yet (it used to log "blues=0 new=-" for the first table of every tier).
  writeHeader(t) {
    let handKey = this.handIds().join(",");
    let prop = CardState.proposedCard;
    let hazard = getActiveHazards().join("+") || null;
    let blues = PhysicsState.balls.filter((b) => b.label === "blue").length;
    let isEight = getTableInTier(t.stage) === RuleState.eightBallTableForTier;
    t.header =
      `T${t.stage}${t.attempt > 1 ? ".a" + t.attempt : ""}${isEndlessRun() ? " L" + (getLapOf(t.stage) + 1) : ""}` +
      ` tier${getTierOf(t.stage) + 1} hz=${hazard || "-"} blues=${blues}` +
      `${isEight ? " 8ball" : ""} new=${prop ? prop.id + ":" + prop.ttl : "-"}` +
      `${handKey !== t.prevHand ? " h=" + (handKey || "-") : ""}`;
    this.run.lastHand = handKey;
  },
  // The table has just been dealt (see setupStagePhase2): an entry already started for it gets its first line again,
  // now that the deal is on the table, and its time counts from here, as a table's does from its first shot
  noteDeal() {
    this.guard(() => {
      let t = this.table;
      if (RuleState.isShopActive || !t || t.stage !== RuleState.currentStage || t.dealt) return;
      if (t.attempt === undefined || t.shots.length || t.extra.n || this.shot) return; // (already in play)
      this.writeHeader(t);
      t.dealt = true;
      t.t0 = this.clock();
    });
  },
  ensureShop() {
    if (this.shop && this.shop.stage === RuleState.currentStage) return this.shop;
    if (this.shop) this.closeShop(); // (a shop visit left open, see ensureTable)
    this.ensureRun();
    this.shop = { stage: RuleState.currentStage, cash0: this.cash(), t0: this.clock(), events: [] };
    return this.shop;
  },

  startShot(wasInFlight) {
    this.guard(() => {
      if (RuleState.isShopActive) return;
      let table = this.ensureTable();
      if (wasInFlight && this.shot) {
        this.shot.flags.add("mv");
        return;
      }
      if (this.shot) this.endShot();
      this.shot = { n: table.shots.length + table.extra.n + 1, cash0: this.cash(), t0: this.clock(), pausedMs: 0, kills: {}, counts: {}, flags: new Set(), res: null };
    });
  },
  noteKill(body) {
    this.guard(() => {
      if (!this.shot) return;
      let cause =
        (body && body.killCause) ||
        (body && body.destroyByFire && "fire") ||
        (body && body.destroyByAbsorb && "absorb") ||
        (body && body.destroyByClothesline && "line") ||
        (body && body.destroyByMissile && "bullet") ||
        "other";
      this.shot.kills[cause] = (this.shot.kills[cause] || 0) + 1;
    });
  },
  count(name) {
    this.guard(() => {
      if (this.shot) this.shot.counts[name] = (this.shot.counts[name] || 0) + 1;
    });
  },
  flag(name) {
    this.guard(() => {
      if (this.shot) this.shot.flags.add(name);
    });
  },
  tableFlag(name) {
    this.guard(() => {
      if (this.table && !RuleState.isShopActive) this.table.flags.add(name);
    });
  },
  noteSpareLost(isPenalty) {
    this.guard(() => {
      if (this.shot && !isPenalty) this.shot.res = this.shot.res || "lost";
    });
  },
  noteBanReset() {
    this.guard(() => {
      if (this.table) this.table.result = "reset(ban)";
    });
  },
  notePenalty(penaltySunk, playerSunk) {
    this.guard(() => {
      if (!this.shot) return;
      this.shot.res = playerSunk ? "scr" : "pen";
      if (this.table) this.table.result = playerSunk ? "reset(scr)" : "reset(pen)";
    });
  },
  noteWin(winType) {
    this.guard(() => {
      let table = this.ensureTable();
      if (this.shot) this.shot.res = "win";
      table.result = winType === "blue" ? "win(alt)" : "win";
      table.winTime = this.clock();
      table.pausedMs = 0; // (only pauses after the win count against the playout)
    });
  },
  notePlayout(capped) {
    this.guard(() => {
      if (this.table && this.table.winTime) {
        let ms = Math.max(0, this.since(this.table.winTime) - (this.table.pausedMs || 0));
        this.table.playout = (ms / 1000).toFixed(1) + (capped ? "!" : "");
      }
    });
  },
  // Time with the table frozen for a menu during the playout (the 8 ball's reward) isn't playout or shot time
  // (see advanceWhenTableSettles)
  notePause(ms) {
    this.guard(() => {
      if (this.table) this.table.pausedMs = (this.table.pausedMs || 0) + ms;
      if (this.shot) this.shot.pausedMs = (this.shot.pausedMs || 0) + ms;
    });
  },
  event(type, value) {
    this.guard(() => {
      let rec = this.ensureTable();
      let entry = `${type}=${value}`;
      // (the tier screen shows its offers again after a reload: they're the same offers, so log them once)
      if (type === "tier_offers" && rec.events.includes(entry)) return;
      if (rec.events.length < 30) rec.events.push(entry);
    });
  },
  markDev(what) {
    this.guard(() => {
      let run = this.ensureRun();
      if (!run.dev.includes(what)) run.dev.push(what);
    });
  },
  noteError(msg) {
    this.guard(() => {
      if (!this.data) return;
      let run = this.ensureRun();
      let key = String(msg || "error").split("\n")[0].slice(0, 100);
      if (run.errors[key] || Object.keys(run.errors).length < 10) run.errors[key] = (run.errors[key] || 0) + 1;
    });
  },

  endShot() {
    this.guard(() => {
      let s = this.shot;
      if (!s || !this.table) {
        this.shot = null;
        return;
      }
      this.shot = null;
      let totalKills = Object.values(s.kills).reduce((a, b) => a + b, 0);
      if (this.table.shots.length >= BaseConfig.LOG_MAX_SHOTS_PER_TABLE) {
        this.table.extra.n++;
        this.table.extra.kills += totalKills;
        return;
      }
      let parts = [` s${s.n} ${s.res || "keep"}`];
      if (totalKills) parts.push(`d=${totalKills}(${Object.entries(s.kills).map(([k, v]) => k + ":" + v).join(",")})`);
      let dc = this.cash() - s.cash0;
      if (dc) parts.push(`$${dc > 0 ? "+" : ""}${dc}`);
      ["bul", "wh", "awh"].forEach((k) => {
        if (s.counts[k]) parts.push(`${k}=${s.counts[k]}`);
      });
      s.flags.forEach((f) => parts.push(f));
      parts.push(`t=${Math.round(Math.max(0, this.since(s.t0) - (s.pausedMs || 0)) / 1000)}`);
      this.table.shots.push(parts.join(" "));
    });
  },
  closeTable(result, newDecision) {
    let t = this.table;
    if (!t) return;
    this.table = null;
    let lines = [t.header, ...t.shots];
    if (t.extra.n) lines.push(` +${t.extra.n} more shots d=${t.extra.kills}`);
    let newHazardBans = RuleState.bannedHazards.slice(t.bannedHazards0);
    newHazardBans.forEach((h) => t.events.push(`hzban=${h}`));
    if (t.events.length) lines.push(" e " + t.events.join(" "));
    let end =
      ` = ${result} shots=${t.shots.length + t.extra.n} spares=${RuleState.shotsRemaining} $${this.cash()} t=${Math.round(this.since(t.t0) / 1000)}` +
      `${newDecision ? " new>" + newDecision : ""}${t.flags.has("ff") ? " ff" : ""}${t.playout ? " po=" + t.playout : ""}`;
    lines.push(end);
    this.appendLines(lines, t.header.split(" ")[0] + end);
  },
  closeShop() {
    let s = this.shop;
    if (!s) return;
    this.shop = null;
    let line = `S${s.stage} $${s.cash0}->$${this.cash()} t=${Math.round(this.since(s.t0) / 1000)}${s.events.length ? " e " + s.events.join(" ") : ""}`;
    this.appendLines([line], line);
  },
  newCardDecision() {
    let prop = CardState.proposedCard;
    if (!prop) return null;
    if (prop.isBanned || RuleState.bannedCards.includes(prop.id)) return "ban";
    if (prop.isKept) return "take";
    let used = CardState.activeCards.filter((m) => !m.queuedForRemoval).length + CardState.pendingCards.length;
    return used >= getHandSize() ? "full" : "skip";
  },
  endTable(isDevWin) {
    this.guard(() => {
      if (isDevWin) this.markDev("force win");
      if (RuleState.isShopActive) {
        this.closeShop();
      } else {
        this.endShot();
        if (!this.table) this.ensureTable();
        this.closeTable(this.table.result || "win", this.newCardDecision());
      }
      this.save();
    });
  },
  onReset() {
    this.guard(() => {
      if (RuleState.isShopActive) return;
      this.endShot();
      if (this.table) this.closeTable(this.table.result || "reset", null);
      this.save();
    });
  },
  finishRun(endLine) {
    this.endShot();
    if (this.table) this.closeTable(endLine.startsWith("END won") ? "win" : endLine.startsWith("END abandoned") ? "abandoned" : "lost", null);
    if (this.shop) this.closeShop();
    let run = this.run;
    if (!run) return;
    let errs = Object.entries(run.errors || {}).map(([m, n]) => `ERR x${n} ${m}`);
    if (run.dropped) run.lines.push(`(${run.dropped} more table(s) not logged: size limit)`);
    run.lines.push(endLine, ...errs);
    run.open = false;
    this.run = null;
    this.table = null;
    this.shop = null;
  },
  endRun(isWin) {
    this.guard(() => {
      this.ensureRun();
      let mins = Math.max(0, Math.round(getRunPlayMs() / 60000));
      this.finishRun(`END ${isWin ? "won" : "lost@T" + RuleState.currentStage} $${RuleState.blueCurrency} time=${mins}m`);
      this.save();
    });
  },
  closeOpenRun(reason) {
    this.guard(() => {
      if (!this.run) return;
      this.finishRun(`END abandoned@T${this.lastStage || RuleState.currentStage} (${reason})`);
      this.save();
    });
  },
  // A won Classic run kept going into Endless (see KEEP GOING): its entry, already ended with "END won", is reopened
  // and goes on (its END line, and the ERR lines after it, come off; the run's real end writes them again), its mode
  // becomes "classic>endless", and a KEEP GOING line marks where the Endless part starts.
  keepGoing() {
    this.guard(() => {
      let run = this.run;
      if (!run) {
        let last = this.data.runs[this.data.runs.length - 1];
        let endAt = last ? last.lines.map((l) => l.startsWith("END won")).lastIndexOf(true) : -1;
        if (last && !last.open && endAt >= 0) {
          last.lines.splice(endAt);
          last.open = true;
          this.run = run = last;
          this.lastStage = RuleState.currentStage;
          this.lastAttempt = 1;
        } else {
          run = this.ensureRun();
        }
      }
      run.mode = "classic>endless";
      // (once: reopening the game before Table 51 is dealt goes back to the win, and its Keep going comes here again)
      let line = `KEEP GOING won T${RuleState.currentStage}, now Endless: Lap 2 from T${RuleState.currentStage + 1}`;
      if (run.lines[run.lines.length - 1] !== line) run.lines.push(line);
      this.save();
    });
  },

  // ---- export
  dictionaryFor(runs) {
    let known = {};
    CardLibrary.forEach((m) => (known[m.id] = `"${m.title}" (${CategoryConfig[m.category] ? CategoryConfig[m.category].name || m.category : m.category})`));
    Object.entries(RETIRED_CARDS).forEach(([id, [title, cat]]) => (known[id] = known[id] || `"${title}" (${cat}, retired)`));
    HazardLibrary.forEach((h) => (known[h.id] = known[h.id] || `"${h.title}" (hazard)`));
    let used = new Set();
    runs.forEach((r) => r.lines.forEach((l) => l.split(/[\s=,:()@>]+/).forEach((tok) => { if (known[tok]) used.add(tok); })));
    return [...used].sort().map((id) => [id, known[id]]);
  },
  runBlock(r, idx) {
    let head = `R${idx} id=${r.id} v${r.v} f${(r.formats || [r.f]).join(">")} ${r.start}${r.dev && r.dev.length ? " DEV(" + r.dev.join(",") + ")" : ""}${r.from ? " from=" + r.from : ""}${r.mode ? " mode=" + r.mode : ""}${r.capped ? " (capped)" : ""} cfg:${r.cfg}`;
    return [head, ...r.lines, ...(r.open ? ["(run still in progress)"] : [])].join("\n");
  },
  selectRuns(maxBytes) {
    let picked = [];
    let size = 0;
    for (let i = this.data.runs.length - 1; i >= 0; i--) {
      let r = this.data.runs[i];
      let s = r.lines.reduce((n, l) => n + l.length + 1, 200);
      if (picked.length && size + s > maxBytes) break;
      picked.unshift(r);
      size += s;
    }
    return picked;
  },
  exportText(maxBytes) {
    return this.guard(() => {
      let runs = this.selectRuns(maxBytes || BaseConfig.LOG_COPY_MAX_KB * 1024);
      let formats = [...new Set(runs.flatMap((r) => r.formats || [r.f]))].sort();
      let versions = [...new Set(runs.map((r) => r.v))].sort((a, b) => a - b);
      let out = [
        `BILLIARDS ROGUELIKE: PLAY LOG EXPORT (exported ${this.stamp()}, ${runs.length} run${runs.length === 1 ? "" : "s"}${runs.length < this.data.runs.length ? ", newest " + runs.length + " of " + this.data.runs.length : ""})`,
        `Log formats: ${formats.join(", ") || "-"} | Game versions: ${versions.join(", ") || "-"} (current v${GAME_VERSION})`,
        "NOTES (read first)",
        ...PLAYLOG_NOTES.map((l) => " " + l),
        "CHANGELOG",
        ...GAME_CHANGELOG.map((l) => " " + l),
        ...formats.flatMap((f) => [`LEGEND (format ${f})`, ...(PLAYLOG_LEGENDS[f] || ["(no legend)"]).map((l) => " " + l)]),
        "DICTIONARY",
        ...this.dictionaryFor(runs).map(([id, d]) => ` ${id} = ${d}`),
        "RUNS",
        ...runs.map((r, i) => this.runBlock(r, i + 1))
      ];
      return out.join("\n");
    });
  },
  exportJSON() {
    return this.guard(() =>
      JSON.stringify({
        title: "Billiards roguelike play log",
        exported: this.stamp(),
        currentGameVersion: GAME_VERSION,
        notes: PLAYLOG_NOTES,
        changelog: GAME_CHANGELOG,
        legends: PLAYLOG_LEGENDS,
        dictionary: Object.fromEntries(this.dictionaryFor(this.data.runs)),
        runs: this.data.runs.map((r, i) => ({ run: i + 1, id: r.id, gameVersion: r.v, logFormat: r.f, start: r.start, dev: r.dev, from: r.from, mode: r.mode, capped: r.capped, config: r.cfg, inProgress: !!r.open, lines: r.lines }))
      })
    );
  },
  copyToClipboard() {
    this.guard(() => {
      this.save();
      let text = this.exportText();
      let done = () => addNotification(`Copied ${this.selectRuns(BaseConfig.LOG_COPY_MAX_KB * 1024).length} run(s) of play log (${Math.round(text.length / 1024)} KB)`);
      let fallback = () => {
        let ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
        } catch (err) {}
        document.body.removeChild(ta);
        done();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
    });
  },
  download() {
    this.guard(() => {
      this.save();
      let blob = new Blob([this.exportJSON()], { type: "application/json" });
      let a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      let d = new Date();
      a.download = `billiards-playlog-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}.json`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 1000);
      addNotification(`Downloaded play log (${this.data.runs.length} run(s))`);
    });
  }
};
PlayLog.load();
window.addEventListener("error", (e) => PlayLog.noteError(e && e.message));

// Balls are physics bodies slightly larger than their drawn radius
// (customRadius + this padding). Any math that rewinds a collision has to
// use the same size as the body, or the bounce direction comes out wrong.
const BALL_BORDER_PADDING = 1.5;

// Matter has no true circles, only polygons. Its built-in circle is capped at
// 25 sides (18 at our ball size), and the flat facets visibly deflect shots.
const BALL_POLYGON_SIDES = 64;

const canvas = document.getElementById("billiards");
let ctx = canvas.getContext("2d"); // (let: the dark table briefly points it at an offscreen layer: see captureLitScene)

const modalOverlay = document.createElement("div");
modalOverlay.id = "modal-overlay";
modalOverlay.style.display = "none";
modalOverlay.style.position = "fixed";
modalOverlay.style.top = "0";
modalOverlay.style.left = "0";
modalOverlay.style.width = "100vw";
modalOverlay.style.height = "100dvh";
modalOverlay.style.background = "rgba(var(--ink-rgb), 0.55)"; // (THEME's ink, see applyThemeToPage)
modalOverlay.style.zIndex = "9998";
document.body.appendChild(modalOverlay);

let WIDTH = 400;
let HEIGHT = 664;

// ---- SHARP DRAWING: the table is drawn in its own units (WIDTH x HEIGHT: 520 x 863), but its canvas has as many pixels
// as the screen shows it with, RENDER_SCALE of them per unit, so it stays sharp at any size. (Until v44 it had one per
// unit, stretched to fit: soft on a phone's sharp screen, more so with the hand minimized. On a 3x iPhone that's now
// 2.25 a unit with the hand minimized, about 1.5 beside the rails.) Every frame starts by scaling the drawing to it (see
// drawFrame), so no drawing code needs to know; the layers the dark table draws on take the canvas's size and scale
// (see captureLitScene, drawLightsOut), and anything that sets its own transform sets the base one, RENDER_SCALE.
// - The scale follows the table's size on screen and the screen's pixel density, in quarters (so a tiny size change
//   doesn't redo it), from 1 to RENDER_SCALE_MAX (more pixels to fill every frame: this keeps it quick). It's checked
//   when the table changes size (hiding the hand, turning the phone, zooming a desktop browser) and at every new table.
// - Taps and everything placed over the table read its size on screen, never the canvas's pixels (see getCanvasPos,
//   tableToPage), so nothing else changes.
const RENDER_SCALE_MAX = 2.5;
let RENDER_SCALE = 1;
let renderScaleStale = true; // (the table may have changed size on screen: check the scale at the next frame)
function getWantedRenderScale() {
  const shownW = canvas.clientWidth; // (the drawing's width on screen, inside the frame)
  if (!shownW || !WIDTH) return 1;
  const s = Math.ceil(((shownW * (window.devicePixelRatio || 1)) / WIDTH) * 4) / 4;
  return Math.max(1, Math.min(RENDER_SCALE_MAX, s));
}
// Gives the canvas its pixels for the table's size (clearing it, as a new table always has), drawn to RENDER_SCALE
function sizeCanvas() {
  RENDER_SCALE = getWantedRenderScale();
  renderScaleStale = false;
  canvas.width = Math.round(WIDTH * RENDER_SCALE);
  canvas.height = Math.round(HEIGHT * RENDER_SCALE);
  ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
}
sizeCanvas();
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => (renderScaleStale = true)).observe(canvas);
}
window.addEventListener("resize", () => (renderScaleStale = true)); // (the pixel density too, as a browser zooms)

const engine = Engine.create();
// ---- Game time: gameplay timers (fire ignition and its grace period, lightning and wall cooldowns, missile trigger
// delays, the explosive cue's re-arm time) use the physics engine's clock instead of the real clock, so they keep pace
// with the balls: they pause while the table is frozen (a menu is open) and run faster during fast-forward, the same
// on fast and slow devices. The real clock (performance.now) is only for animations and real waiting. The offset keeps
// game time from ever being 0, since some checks treat a 0 timestamp as "never".
const GAME_TIME_OFFSET_MS = 10000000;
function simNow() {
  return engine.timing.timestamp + GAME_TIME_OFFSET_MS;
}
engine.gravity.y = 0;
engine.positionIterations = 15;
engine.velocityIterations = 15;

// (The flat style draws fire, burnt marks and balls as simple shapes: no shadow or glow images are needed. The crystal
// image is loaded with its drawing: see THE CRYSTAL. FIRE_SIZE is the base size of a flame, see drawFire.)
const FIRE_SIZE = 32;

function createTableSnapshot(ballsArray) {
  return ballsArray.map((b) => ({
    x: b.position.x,
    y: b.position.y,
    vx: b.velocity.x,
    vy: b.velocity.y,
    label: b.label,
    color: b.color,
    sizeClass: b.sizeClass,
    isSquare: b.isSquare,
    isMega: b.isMega,
    customRadius: b.customRadius,
    configId: b.configId,
    isOnFire: b.isOnFire,
    angle: b.angle,
    compositionCount: b.compositionCount,
    splitSizeOffset: b.splitSizeOffset,
    isBountyMarked: b.isBountyMarked
  }));
}

// ---- THEME (Bauhaus): the one small palette and the one font everything is drawn with, on the canvas and the page.
// This is the only place colors are defined: the page gets them as CSS variables (see applyThemeToPage), and canvas
// drawing uses THEME directly (withAlpha for a see-through one). Tier tables use light
// colors only, so the black outlines on balls and the black text read on every one of them.
const THEME = {
  font: "'Archivo', sans-serif",
  ink: "#111111", // outlines, pockets, text
  paper: "#f7f3ea", // the page and panels
  white: "#ffffff", // cards, the cue ball, bullets
  red: "#d7392b", // the red ball, Meta cards, danger
  blue: "#1f4fbf", // blue balls, Destructive cards
  yellow: "#f2c12e", // Utility cards, highlights, fire's core
  green: "#2e9e5b", // Money cards
  grey: "#6b665e", // small text
  stone: "#d9d2c3", // disabled things
  redDark: "#b52e22", // a pressed red button
  blueDark: "#183f99", // a pressed blue button
  inkSoft: "#333333", // a pressed black button
  tierFelts: ["#f2c12e", "#d9d2c3", "#b5d3ae", "#b3cdea", "#cfc2e6"], // one table color per tier
  shopFelt: "#1f4fbf", // (the shop's table: blue, unlike any tier's, with white labels and yellow prices)
  storm: "#8a8680" // (the storm clouds around the table while pocket lightning is in play, see drawStormClouds)
};
// (white text on the dark colors, ink text on the light ones)
// The lock icon (locked hand and bonus slots, a Vault card's duration corner), in any color
// The small icon at the start of a hazard's strip in the rails (see updateHudRails), saying what's become of it, in
// place of a word: shuffled (swapped in by the hazard shuffle: two crossing arrows), ignored (its slot left empty by
// the shuffle: a circle struck through), banned (an X), soaked (switched off by The Sponge: a drop). Plain strokes
// and shapes, in the strip's text color (currentColor).
const HAZARD_STATE_ICONS = {
  shuffled: {
    label: "Shuffled in",
    svg:
      '<path d="M0.5 3H2.6L7.2 9H8.6M0.5 9H2.6L7.2 3H8.6" stroke-width="1.5" stroke-linecap="butt"></path>' +
      '<path d="M8.4 0.9 11.8 3 8.4 5.1ZM8.4 6.9 11.8 9 8.4 11.1Z" fill="currentColor" stroke="none"></path>'
  },
  ignored: { label: "Ignored", svg: '<circle cx="6" cy="6" r="4.4"></circle><path d="M2.9 9.1 9.1 2.9"></path>' },
  banned: { label: "Banned", svg: '<path d="M2 2 10 10M10 2 2 10"></path>' },
  soaked: { label: "Soaked up", svg: '<path d="M6 1 9.2 6.2A3.6 3.6 0 1 1 2.8 6.2Z" fill="currentColor" stroke="none"></path>' }
};
function hazardStateIcon(state) {
  const icon = HAZARD_STATE_ICONS[state];
  if (!icon) return "";
  return (
    `<svg class="hud-hazard-icon" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" ` +
    `stroke-linecap="square" role="img" aria-label="${icon.label}"><title>${icon.label}</title>${icon.svg}</svg>`
  );
}

function lockIcon(color, attrs = "") {
  return (
    `<svg viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.4" ${attrs}>` +
    '<rect x="5" y="11" width="14" height="10"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>'
  );
}
const LOCK_ICON_HTML = lockIcon(THEME.ink, 'class="hand-slot-lock" aria-hidden="true"');
// A palette color at some transparency: withAlpha(THEME.ink, 0.5) is "rgba(17, 17, 17, 0.5)"
function rgbOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  return `${n >> 16}, ${(n >> 8) & 255}, ${n & 255}`;
}
// A color between two palette colors, t from 0 to 1
function mixColors(from, to, t) {
  const a = rgbOf(from).split(", ").map(Number);
  const c = rgbOf(to).split(", ").map(Number);
  return `rgb(${a.map((v, k) => Math.floor(v + (c[k] - v) * t)).join(", ")})`;
}
function withAlpha(hex, a) {
  return `rgba(${rgbOf(hex)}, ${a})`;
}
// The page uses THEME too: style.css has no colors of its own, only these variables (--ink, --red-dark, --ink-rgb...)
(function applyThemeToPage() {
  const root = document.documentElement.style;
  ["ink", "paper", "white", "red", "blue", "yellow", "green", "grey", "stone", "redDark", "blueDark", "inkSoft"].forEach(
    (key) => root.setProperty("--" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), THEME[key])
  );
  root.setProperty("--ink-rgb", rgbOf(THEME.ink));
})();
function themeTextOn(color) {
  return [THEME.ink, THEME.red, THEME.blue].includes(color) ? THEME.white : THEME.ink;
}
// The color for lines and text drawn straight onto a felt of any color ("#rrggbb" or "rgb(r, g, b)"): ink or white,
// whichever stands out more against it (by contrast ratio), so ink on the light tier felts and white on the shop's blue
function inkOnFelt(color) {
  let rgb = null;
  if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) rgb = rgbOf(color).split(", ").map(Number);
  else if (typeof color === "string") {
    const m = color.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (m) rgb = [m[1], m[2], m[3]].map(Number);
  }
  if (!rgb) return THEME.ink;
  const lum = (c) => {
    const v = c.map((x) => {
      x /= 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  };
  const felt = lum(rgb);
  const onInk = (felt + 0.05) / (lum(rgbOf(THEME.ink).split(", ").map(Number)) + 0.05);
  const onWhite = (1.05) / (felt + 0.05);
  return onInk >= onWhite ? THEME.ink : THEME.white;
}

// ("Scrap" was renamed "Sell" for players, since a hazard really does destroy cards; the code, ids and saved keys
// still say scrap: shop_scrap, getScrapReward, scrap outcomes...)
const BaseConfig = {
  BASE_WIDTH: 520,
  BASE_HEIGHT: 863.2,
  BASE_ZOOM: 1.3,
  CHUNK_SCALE: 1.25,
  BALL_RADIUS: 12,
  POCKET_RADIUS: 36.5,
  SIDE_POCKET_RATIO: 0.78,
  WALL_GAP: 22,
  WALL_THICKNESS: 75,
  POWER_MULTIPLIER: 0.00036,
  MAX_DRAG_DISTANCE: 275,
  DRAG_DEADZONE: 40,
  TABLE_COLOR: THEME.yellow, // (the table before the first deal; each tier has its own color, see THEME.tierFelts)
  MAX_MOD_DURATION: 9, // (only for runs from before tier picks, whose duration cap still rises by itself up to this)
  COMBO_BONUS: 1,
  // Trick shots: a target ball pocketed farther than this share of the base table's height from where the cue ball was
  // shot counts as a long-distance trick shot (Rule 1, see isLongDistanceShot)
  LONG_SHOT_DISTANCE: 0.66,
  // The Hourglass's cash prize (see STASH ABILITIES). Kept modest: a short card can run out quickly, and often.
  HOURGLASS_PRIZE_CASH: 10,
  POP_INTERVAL: 250,
  AIM_SMOOTHING: 0.13,
  // The shot's direction is the aim from this long before the finger lifts, not the lift itself, which nudges it (see
  // RELEASE AIM)
  RELEASE_AIM_LOOKBACK_MS: 80,
  // Spare shots: STARTING_SHOTS at the start of a run, then TIER_SPARE_REWARDS[tier] more at the start of each tier.
  // Every mode starts with the same number: Classic, Vault Mode, and Endless from the menu (see ENDLESS_START).
  STARTING_SHOTS: 12,
  TIER_SPARE_REWARDS: [0, 2, 2, 2, 2],
  FINAL_STAGE: 50,
  STARTING_CURRENCY: 15,
  CASH_CAP: 99, // the most cash the bank holds (see addCash and getCashCap)
  BAN_COST: 6,
  EVENT_PRIZE: 5,
  FIRE_GRACE_PERIOD_MAX: 1500,
  LIGHTNING_FORK_DISTANCE: 36,
  MIN_BLUE_BALLS: 1,
  BASE_BLUE_CAP: 2,
  BLUE_CAP_TIER_INCREMENT: 2,
  MAX_BANS: 4,
  RED_MISSILE_AGGRO_MULT: 9,
  POCKET_MISSILE_ZONE_DIST: 125,
  POCKET_MISSILE_ZONE_RADIUS: 70,
  HAND_SIZE: 5, // the most hand slots there can be (a run starts with START_HAND_SIZE and unlocks more at tier picks)
  // ---- Tier picks: at the start of every tier the player picks 1 of 2 offers (see TIER PICKS)
  START_HAND_SIZE: 3,
  START_DURATION_CAP: 5,
  DURATION_CAP_PICK: 2, // how much "Raise the duration cap" adds (there's no upper limit)
  TIER_PICK_SPARES: 1,
  TIER_PICK_CASH: 25, // the cash offer, the same at every tier
  SHOP_TOP_UP_COST: 10,
  SHOP_RANDOM_MOD_COST: 20, // (each of the shop's cards)
  SHOP_SPARE_COST: 50, // (a spare shot: kept expensive, so even a full $99 buys one, two by selling cards)
  SHOP_BAN_SLOT_COST: 50, // (one more ban slot; using it still costs a ban as usual)
  SCRAP_REWARD_BASE: 2,
  SCRAP_REWARD_SHOP: 10,
  COMBO_MOD_CHOICES: 2,
  CRYSTAL_MIN_SIZE: 16,
  CRYSTAL_MAX_SIZE: 99,
  CRYSTAL_SIZE_INCREMENT: 2,
  CRYSTAL_VALUE_INCREMENT: 2,
  INVESTMENT_BASE_VALUE: 1,
  BAN_FOR_MONEY_BASE_VALUE: 15,
  EXPLOSION_DESTROY_RADIUS_MULT: 12,
  EXPLOSION_PUSH_RADIUS_MULT: 14,
  EARTHQUAKE_PULL_PIXELS: 100,
  EFFICIENCY_BONUS_BASE: 150,
  BLUE_DEATH_BULLET_COUNT: 2,

  // Ball in hand card: how many spots the cue ball can be moved to
  BALL_IN_HAND_SPOTS: 3,
  // Chain lightning card: max distance (table px, center to center) a bolt can jump
  CHAIN_LIGHTNING_RANGE: 150,
  // Chain lightning card: physics frames between each jump of the chain
  CHAIN_LIGHTNING_DELAY_FRAMES: 8,
  // Bullet bounce card: bounces added on top of the normal 1
  BULLET_BONUS_BOUNCES: 10,
  // "Walls split balls into babies": a bullet bouncing off a wall splits in two, unless this many bullets (or more)
  // are already on the table (see splitBulletOffWall)
  MAX_SPLIT_BULLETS: 40,
  // ...and when such a bullet comes back to a spot it bounced off recently (e.g. straight back and forth across the
  // table), its new direction is turned by a random 50-100% of this many degrees, so it covers more of the table
  BULLET_LOOP_NUDGE_DEGREES: 8,
  // Wall bullets card: bullets fired each time the cue ball hits a wall
  WALL_BULLET_COUNT: 2,
  // Shotgun card: bullets fired out of the back of the cue ball each shot, fanned over this many degrees in all (a
  // tight blast: see fireShotgunBlast)
  SHOTGUN_BULLETS: 3,
  SHOTGUN_SPREAD_DEGREES: 12,
  // Fire trails card: a bullet leaves a small patch of fire every BULLET_TRAIL_SPACING units it flies, burning until the
  // table ends (at most BULLET_TRAIL_MAX trail patches at once: see leaveBulletFireTrails)
  BULLET_TRAIL_SPACING: 30,
  BULLET_TRAIL_MAX: 300,
  // Fire zones card: a destroyed blue ball leaves fire this many times its own size, burning until the table ends
  FIRE_ZONE_SIZE: 3,
  // The chance each patch of fire born on a table has of burning again on the next table (see FIRE CARRIES OVER)
  FIRE_CARRY_CHANCE: 0.25,
  // Interest card: percent of your money paid at the end of each table
  INTEREST_PERCENT: 5,
  // Pocket jaws (see CUSHIONS AND POCKET JAWS): the angle between a jaw and the rail, in degrees, and how much of it
  // shows (0 to 1)
  CUSHION_DEPTH: 12, // (how far the cushions reach into the table, before CHUNK_SCALE; balls are kept clear of it)
  JAW_ANGLE_CORNER: 45,
  JAW_ANGLE_SIDE: 45,
  JAW_NOSE_CORNER: 0.8,
  JAW_NOSE_SIDE: 0.8,
  RAINBOW_DOUBLE_COLORS: 3, // ("Dbl income with 3+ card colors in your hand": different colors needed for x2...
  RAINBOW_TRIPLE_COLORS: 5, // ...and for x3)
  MOVING_RESHOTS: 2, // "Cue ball can be shot again while moving": extra shots allowed before the table stops
  BLUE_HOLE_SIZE: 1.3, // "Blue balls become holes": a hole's size compared to the blue ball it came from
  // Consolation prize card: money paid when you lose a spare shot
  CONSOLATION_PRIZE: 3,
  // Wall cash card: cash earned each time the cue ball (or any ball, with the ANY ball card) hits a wall
  WALL_HIT_CASH: 1,
  // Pocket spray card: bullets sprayed out of the pocket when a target ball is pocketed
  POCKET_SPRAY_BULLETS: 3,
  // Wall pocket lightning card: how far from each pocket's centre the lightning reaches, and the shortest time
  // between two zaps in milliseconds (0 = every wall hit zaps)
  POCKET_LIGHTNING_RADIUS: 150,
  // After a table is won, the physics play out before the next table loads; this is the longest it will wait
  // (in milliseconds) for everything to settle
  WIN_SETTLE_MAX_MS: 10000,
  // Holding a finger on the table during that playout speeds the physics up by this much
  POST_WIN_FAST_FORWARD: 5,
  // Play log (see PlayLog): how much is kept on this device, and how much "Copy logs" grabs
  LOG_MAX_RUNS: 200,
  LOG_MAX_TOTAL_KB: 1500,
  LOG_MAX_RUN_KB: 25,
  // (an Endless run's: v38's first long run hit the 25KB limit at Table 115 of 151, and the rest was end lines only)
  LOG_MAX_ENDLESS_RUN_KB: 80,
  LOG_MAX_SHOTS_PER_TABLE: 30,
  LOG_COPY_MAX_KB: 150,
  // Marked blue ball card: bonus for destroying the marked blue
  BLUE_BOUNTY_REWARD: 5,
  // Extra ban slots card: ban slots added when it's banned
  EXTRA_BAN_SLOTS: 2,
  // "Blue balls are invisible in the dark" hazard: radius of the light around the cue and red balls
  LIGHTS_OUT_RADIUS: 110,
  LIGHTS_OUT_FIRE_RADIUS: 70, // light around a burning ball (blue balls invisible in the dark hazard)
  LIGHTS_OUT_LIGHTNING_RADIUS: 60, // light along a lightning bolt while it's visible
  // How see-through fire is drawn (1 = fully solid): flames, and the burnt marks fire leaves on the table. Lower it
  // to see the balls under heavy fire better.
  FIRE_OPACITY: 1.0, // (the flat fire is solid; lower it to make fire see-through)
  SCORCH_OPACITY: 0.7,
  // Enhanced aim line: max length of the cue-ball-after-impact hint
  AIM_CUE_PATH_LENGTH: 70
};

// ---- TIERS: a run is tiers of TABLES_PER_TIER tables (tables 1-10 are the first tier, tier 0, 11-20 the next...), and
// the shop comes after each tier's last table. These are the only places that know that.
const TABLES_PER_TIER = 10;
// The tier (counted from 0) that a table is in. (Table 0, which only the main menu has, is tier -1; code that must
// never see that asks for the tier of Math.max(1, table), as it always has.) In Endless it counts within the table's
// lap: table 51 is Tier 1 again (see ENDLESS LAPS).
function getTierOf(stage) {
  const tier = Math.floor((stage - 1) / TABLES_PER_TIER);
  return tier > 0 && isEndlessRun() ? tier % TIERS_PER_LAP : tier;
}
// ---- ENDLESS LAPS: an Endless run is laps of TIERS_PER_LAP tiers (50 tables): Classic's tier schedule, over and over.
// Because a table's tier counts within its lap (getTierOf), everything a tier sets repeats each lap: the blue ball cap,
// the table color and music, the "pay to take" price, the hazard schedule, the 8-ball table's chance, the shops. What
// changes from lap to lap is in ENDLESS (the lap screen's perks, and ENDLESS'S CLIMB). getLapOf counts laps from 0.
const TIERS_PER_LAP = 5;
const TABLES_PER_LAP = TIERS_PER_LAP * TABLES_PER_TIER;
// (the lap, counted from 1, of a table number in an Endless run whatever the run is now: for lifetime stats)
function getLapOfTable(stage) {
  return Math.floor((Math.max(1, stage) - 1) / TABLES_PER_LAP) + 1;
}
function getLapOf(stage) {
  return isEndlessRun() ? Math.floor((Math.max(1, stage) - 1) / TABLES_PER_LAP) : 0;
}
// The first table of a lap after the first (the lap screen comes before it) and a lap's last table (no shop after it)
function isLapStart(stage) {
  return isEndlessRun() && stage > TABLES_PER_LAP && stage % TABLES_PER_LAP === 1;
}
function isLapEnd(stage) {
  return isEndlessRun() && stage > 0 && stage % TABLES_PER_LAP === 0;
}
// ---- NO MORE SPARE SHOTS: in Endless, once Lap 1 is over, nothing gives spare shots any more. The spares a run has
// are all it gets. Every way of gaining one asks this first: the shop's "+1 spare shot" pocket is out of stock, the
// 8 ball and The Hourglass don't offer one, a tier start adds none (RUN RULES), and the cards that pay in spare shots
// (SPARE_SHOT_CARDS) still come up, and can still be taken, sold, banned or shredded, but pay nothing: their text is
// struck through (see deadCardTextHtml). A table put back to its start still gives back the spares lost on it
// (refundSparesLostThisTable): that's undoing a table, not a new spare.
const SPARE_SHOT_CARDS = ["ban_for_shots", "scrap_for_shots"];
function areSparesClosed() {
  return isEndlessRun() && getLapOf(Math.max(1, RuleState.currentStage)) > 0;
}
// (a spare shot card that pays nothing now)
function isDeadSpareCard(id) {
  return SPARE_SHOT_CARDS.includes(id) && areSparesClosed();
}
// Endless's numbers (see ENDLESS):
// - LAP_CHOICE_LAPS: how many lap screens offer a choice (1 of 2 options, each a perk with Tier 1's hazards): the ends of
//   laps 1-3 (tables 50, 100, 150). From the end of lap 4 on, each lap screen gives LAP_LATE_CASH, and Tier 1's hazards
//   are drawn at random.
// - Each lap after the first is harder (see ENDLESS'S CLIMB): every tier gets LAP_HAZARD_STEP more hazards and
//   LAP_BLUE_CAP_STEP more blue balls (one each) than the lap before, and the shop's prices go up LAP_SHOP_PRICE_STEP of
//   the normal price (+50%) each lap.
// - LAP_CARD_CHOICES: every lap after the first starts with a card for the empty hand, 1 of this many (see
//   openLapCardPick)
// - ENDLESS_MAX_HAND_SLOTS: the most hand slots (Classic's 5, and a 6th from a lap perk: the hand's rows hold 3 and 3)
// - LAP_CASH, LAP_CASH_CAP_RAISE, LAP_BAN_SLOTS, LAP_RESURRECT_COUNT: the perks' amounts
// - ENDLESS_START: Endless picked from the main menu starts at Lap 2 (table 51), with a typical Classic win's hand: the
//   play log's Classic wins (v16-v38) ended Table 50 with all 5 hand slots and a duration cap of about 9. Its spare
//   shots and cash are far less than a win's (11 spares and $89 were the medians): just ENDLESS_START_SPARES (v50: 5;
//   v46-v49: 3, was 12) and $25 (v48; was $80). Its first screen picks 1 of 2 options, each a bonus slot ability, a perk
//   and Tier 1's hazard (see openEndlessStartScreen). A Classic run won and carried on with
//   "Keep going" starts Lap 2 with whatever it had instead, its spare shots too (see keepGoingIntoEndless).
const LAP_CHOICE_LAPS = 3;
const LAP_LATE_CASH = 50;
const LAP_CARD_CHOICES = 5;
const LAP_SHOP_PRICE_STEP = 0.5;
const LAP_BLUE_CAP_STEP = 1;
const LAP_HAZARD_STEP = 1;
const ENDLESS_START_SPARES = 5;
const ENDLESS_START = {
  table: TABLES_PER_LAP + 1,
  get spares() {
    return ENDLESS_START_SPARES;
  },
  cash: 25,
  handSlots: 5,
  durationCap: 9
};
// (the perks the start screen's options can have: nothing to resurrect yet. +$99 was left out when the run started with
// $80, as it would mostly have hit the cash cap.)
const ENDLESS_START_PERKS = ["hand_slot", "cash_cap", "ban_slots"];
const ENDLESS_MAX_HAND_SLOTS = 6;
const LAP_CASH = 99;
const LAP_CASH_CAP_RAISE = 50;
const LAP_BAN_SLOTS = 4;
const LAP_RESURRECT_COUNT = 2;
// Which table of its tier a table is, from 1 to TABLES_PER_TIER
function getTableInTier(stage) {
  return ((stage - 1) % TABLES_PER_TIER) + 1;
}
// A tier's first table (its tier screen comes before it)
function isTierStart(stage) {
  return stage % TABLES_PER_TIER === 1;
}
// A tier's last table (the shop comes after it)
function isTierEnd(stage) {
  return stage % TABLES_PER_TIER === 0;
}
// How many hazard slots a table has (see THE TABLE'S HAZARDS)
const TABLE_HAZARD_SLOTS = 2;


// ---- VAULT MODE'S TIERS: a Vault Mode run is 3 tiers (30 tables), not 5, with a fixed climb instead of the tier
// picks. Each value is per tier (Tier 1, 2, 3); the rest of BaseConfig is the same as Classic's.
// - handSlots, durationCaps: the hand slots and the duration cap, set by the tier (no picks; see getHandSize and
//   getCurrentMaxTtl). The short caps make cards turn over quickly, so a run sees plenty of them.
// - blueCaps: the most blue balls a table can have (each table rolls 1 to this). It doubles for the last tier.
// - look: which of Classic's tiers each one borrows its table color from: the last tier gets Classic's final tier's,
//   so it looks like a finale.
// - songs: which of Classic's tiers' music pools each one plays from (see TIER SONG POOLS): Tier 1 has Classic's Tiers
//   1 and 2 between them, Tier 2 Classic's Tiers 3 and 4, and the last tier Classic's last, so every song is heard.
// - hazardOffers, hazardPicks: the tier's hazards are the player's pick, on the tier screen, out of new ones (never
//   one the run has had): none in Tier 1, 1 of 2 in Tier 2, 2 of 3 in Tier 3 (both on every table of it). See
//   getVaultHazardOffers.
// Spare shots: 12 to start, as in Classic (STARTING_SHOTS), then +2 at each tier start as in Classic
// (TIER_SPARE_REWARDS). In the shop between two tiers,
// the hand slots and duration cap are still the tier just finished's: the next tier's start when it does. See GAME
// MODES.
// ---- TIER SONG POOLS: each of Classic's tiers' songs (AudioSys.playlist ids). Each half of a tier (tables 1-5, 6-10)
// plays one song from its tier's pool, in an order shuffled by the run's seed. Vault Mode's three tiers play from
// Classic's pools combined (VAULT_MODE_TIERS.songs).
const TIER_SONG_POOLS = [["TC", "LL", "FS"], ["A", "WD", "SB"], ["SAB", "SJ"], ["LE", "PS"], ["HH"]];
function getTierSongPool(tier) {
  return getRunRules().songPool(tier);
}
// Which of this run's tiers a song belongs to (for "Playing music from Tier N"), or null
function getSongTierName(id) {
  const tiers = getRunRules().songTierCount();
  for (let t = 0; t < tiers; t++) if (getTierSongPool(t).includes(id)) return `Tier ${t + 1}`;
  return null;
}

// The spare shots a run starts with (the same in every mode: STARTING_SHOTS. mode: the run's, or a saved run's at load)
function getStartingShots(mode = RuleState.runMode) {
  return getRunRules(mode).startingShots();
}
const VAULT_MODE_TIERS = {
  handSlots: [3, 4, 5],
  durationCaps: [5, 6, 7],
  blueCaps: [2, 4, 8],
  look: [0, 2, 4],
  songs: [[0, 1], [2, 3], [4]],
  hazardOffers: [0, 2, 3],
  hazardPicks: [0, 1, 2]
};
const VAULT_MODE_FINAL_STAGE = VAULT_MODE_TIERS.handSlots.length * TABLES_PER_TIER;

// ---- RUN RULES: the numbers a game mode sets for its run, one sheet per mode, read through getRunRules (and the
// getters below, which the rest of the game uses). Every value is read when it's asked for (BaseConfig's tunables can
// change), and each one is exactly what that mode has always used. What a mode DOES differently (Vault Mode's hazard
// picks, its card, its end screen) is still checked with isVaultModeRun() where it happens. Endless gets a sheet here.
// - finalStage: the run's last table (an endless run: Infinity; see hasFinalStage)
// - startingShots: spare shots at the start
// - startingHandSize, startingDurationCap: set by startRun when given. Classic and Vault Mode give none: their runs
//   start from clearRunState's START_HAND_SIZE and START_DURATION_CAP, as they always have
// - handSize, durationCap: right now (Classic's come from the tier picks; Vault Mode's from the tier)
// - durationCapPick: what the "Duration cap +N" tier pick adds
// - tierSpareReward: spare shots added as a tier starts (after its shop)
// - blueCap: the most blue balls a table of a tier can have (each table rolls 1 to this)
// - look: which of Classic's tiers a tier takes its table color from
// - songTierCount, songPool: the run's tiers' music pools (see TIER SONG POOLS)
// - tiersLeft: tiers still to come, counting the current one (the spare shots card pays one per tier)
// - cashCap: the most cash the bank can hold (see addCash)
// - excludedCards: cards this mode leaves out of the run altogether (never offered: see isCardInRun)
// - shopSparePrice, banCost: their full prices (half price with the half-off card: see DerivedState)
// - keepCost: the "pay to take a new card" hazard's price in a tier (counted from 1)
const RUN_RULES = {
  classic: {
    finalStage: () => BaseConfig.FINAL_STAGE,
    startingShots: () => BaseConfig.STARTING_SHOTS,
    startingHandSize: null,
    startingDurationCap: null,
    handSize: () => Math.min(BaseConfig.HAND_SIZE, RuleState.handSize || BaseConfig.HAND_SIZE),
    durationCap: () =>
      RuleState.progression === "legacy"
        ? Math.min(BaseConfig.MAX_MOD_DURATION, 5 + getTierOf(Math.max(1, RuleState.currentStage)))
        : RuleState.durationCap || BaseConfig.START_DURATION_CAP,
    durationCapPick: () => BaseConfig.DURATION_CAP_PICK,
    tierSpareReward: (tier) => BaseConfig.TIER_SPARE_REWARDS[tier] || 0,
    blueCap: (tier) => BaseConfig.BASE_BLUE_CAP + tier * BaseConfig.BLUE_CAP_TIER_INCREMENT,
    look: (tier) => tier,
    songTierCount: () => TIER_SONG_POOLS.length,
    songPool: (tier) => TIER_SONG_POOLS[Math.min(tier, TIER_SONG_POOLS.length - 1)],
    tiersLeft: (currentTier) => getRunTierCount() - currentTier,
    cashCap: () => BaseConfig.CASH_CAP,
    excludedCards: () => [],
    shopSparePrice: () => BaseConfig.SHOP_SPARE_COST,
    banCost: () => BaseConfig.BAN_COST,
    keepCost: (tierNumber) => tierNumber
  },
  vault: {
    finalStage: () => VAULT_MODE_FINAL_STAGE,
    startingShots: () => BaseConfig.STARTING_SHOTS, // (the same as Classic's)
    startingHandSize: null,
    startingDurationCap: null,
    handSize: () => vaultTierValue(VAULT_MODE_TIERS.handSlots, getVaultSetTier()),
    durationCap: () => vaultTierValue(VAULT_MODE_TIERS.durationCaps, getVaultSetTier()),
    durationCapPick: () => BaseConfig.DURATION_CAP_PICK, // (Vault Mode has no tier picks: never offered)
    tierSpareReward: (tier) => BaseConfig.TIER_SPARE_REWARDS[tier] || 0, // (the same as Classic's)
    blueCap: (tier) => vaultTierValue(VAULT_MODE_TIERS.blueCaps, tier),
    look: (tier) => vaultTierValue(VAULT_MODE_TIERS.look, tier),
    songTierCount: () => VAULT_MODE_TIERS.songs.length,
    songPool: (tier) => vaultTierValue(VAULT_MODE_TIERS.songs, tier).flatMap((t) => TIER_SONG_POOLS[t]),
    tiersLeft: (currentTier) => getRunTierCount() - currentTier,
    cashCap: () => BaseConfig.CASH_CAP,
    excludedCards: () => [],
    shopSparePrice: () => BaseConfig.SHOP_SPARE_COST,
    banCost: () => BaseConfig.BAN_COST,
    keepCost: (tierNumber) => tierNumber
  },
  // Endless (see ENDLESS): from the menu it starts at Lap 2 (ENDLESS_START); a won Classic run can also carry on into it
  // ("Keep going"), its run being Lap 1. Its tiers count within the lap (getTierOf), so the blue cap and the rest start
  // over each lap. After Lap 1: no spare shots at all (NO MORE SPARE SHOTS) and no tier picks (getTierOffers). Up to 6
  // hand slots (the 6th is a lap perk), the lap perks raise the cash cap, and each lap adds a blue ball to every tier's
  // cap (ENDLESS'S CLIMB).
  endless: {
    finalStage: () => Infinity,
    startingShots: () => ENDLESS_START.spares, // (from the menu: see ENDLESS_START. "Keep going" keeps the Classic run's)
    startingHandSize: () => ENDLESS_START.handSlots,
    startingDurationCap: () => ENDLESS_START.durationCap,
    handSize: () => Math.min(ENDLESS_MAX_HAND_SLOTS, RuleState.handSize || BaseConfig.HAND_SIZE),
    durationCap: () => RuleState.durationCap || BaseConfig.START_DURATION_CAP,
    durationCapPick: () => BaseConfig.DURATION_CAP_PICK,
    tierSpareReward: (tier) => (getLapOf(RuleState.currentStage) === 0 ? BaseConfig.TIER_SPARE_REWARDS[tier] || 0 : 0),
    // (each lap after the first, every tier's cap is LAP_BLUE_CAP_STEP higher than the lap before's: see ENDLESS'S
    // CLIMB)
    blueCap: (tier) =>
      BaseConfig.BASE_BLUE_CAP +
      tier * BaseConfig.BLUE_CAP_TIER_INCREMENT +
      getLapOf(RuleState.currentStage) * LAP_BLUE_CAP_STEP,
    look: (tier) => tier,
    songTierCount: () => TIER_SONG_POOLS.length,
    songPool: (tier) => TIER_SONG_POOLS[Math.min(tier, TIER_SONG_POOLS.length - 1)],
    tiersLeft: (currentTier) => TIERS_PER_LAP - currentTier, // (this lap's; the spare shot cards pay nothing after Lap 1)
    cashCap: () => BaseConfig.CASH_CAP + LAP_CASH_CAP_RAISE * countLapPerks("cash_cap"),
    excludedCards: () => [],
    shopSparePrice: () => BaseConfig.SHOP_SPARE_COST,
    banCost: () => BaseConfig.BAN_COST,
    keepCost: (tierNumber) => tierNumber
  }
};
// The rules of a mode: the run's, or (at load) a saved run's. Any mode but "vault" or "endless" plays by Classic's
// (runs from before game modes have none saved), as isVaultModeRun has always decided.
function getRunRules(mode = RuleState.runMode) {
  if (mode === "vault") return RUN_RULES.vault;
  return mode === "endless" ? RUN_RULES.endless : RUN_RULES.classic;
}
// Whether this run has a last table (an endless one wouldn't)
function hasFinalStage() {
  return Number.isFinite(getFinalStage());
}
function getTierSpareReward(tier) {
  return getRunRules().tierSpareReward(tier);
}
function getDurationCapPick() {
  return getRunRules().durationCapPick();
}
function getTiersLeft(currentTier) {
  return getRunRules().tiersLeft(currentTier);
}
function getCashCap() {
  return getRunRules().cashCap();
}

// ---- CARD CATEGORIES: each one's color, name and shape (shown on the card's band, the setup screen's chips and the
// shop's cards). This is the only place they're defined: the page's .cat-* rules are generated from it (see
// applyCategoryStyles) and the shop's cards on the canvas read it (see SHOP CARDS).
const CategoryConfig = {
  meta: { color: THEME.red, class: "cat-meta", name: "Meta", shape: "square" },
  utility: { color: THEME.yellow, class: "cat-utility", name: "Utility", shape: "triangle" },
  money: { color: THEME.green, class: "cat-money", name: "Money", shape: "circle" },
  anti_blue: { color: THEME.blue, class: "cat-anti_blue", name: "Destructive", shape: "diamond" },
  ban_me: { color: THEME.white, class: "cat-ban_me", name: "Ban Me", shape: "cross" }
};
// ---- THE SHOP's layout (the "dealt cards" design): the exit at the top, with its label beside it; then the four
// services in two rows, their pockets facing each other across the table against the side walls, each label beside
// its pocket towards the middle (name, small note, price on a yellow tag); then the cue ball's spot; then the four
// cards for sale, two rows of two, lying on the felt slightly tilted like dealt cards (see SHOP CARDS), each with its
// pocket over its outer bottom corner and its price tag on its inner bottom corner. The whole table is theirs, spread
// from top to bottom: the hazards so far and the banned cards aren't listed on the table but behind two buttons in
// the rails beside it (see updateHudRails and showRunList).
//   Exit
//   Recharge                  Sell
//   +1 spare shot             +1 ban slot
//              (cue ball)
//   Red card (Meta)           Blue card (Destructive)
//   Yellow card (Utility)     Green card (Money)
// The shop sells one card of each color but white (Ban Me cards are never sold): CardState.shopMods holds them in
// SHOP_CARD_CATEGORIES order, card pocket shop_mod_1 is the first of them, and so on (see setUpShop).
// Every position is in the shop table's units at its usual size (520 x 863.2, BaseConfig.BASE_WIDTH x BASE_HEIGHT),
// and scaled with the table (see shopUnit). The labels and tags are sized to these spacings: a service's label is at
// most 3 lines and stays on its own side of the middle, and every card's whole title fits on its card at
// SHOP_CARD_TITLE_PX.
const SHOP_CARD_CATEGORIES = Object.keys(CategoryConfig).filter((c) => c !== "ban_me");
const shopCardPocketType = (category) => "shop_mod_" + (SHOP_CARD_CATEGORIES.indexOf(category) + 1);
const SHOP_LAYOUT = {
  exit: { x: 260, y: 78 },
  // (pockets on the left wall have their label to their right, and those on the right wall to their left; each
  // price tag is tilted a little, a different way each, like stickers)
  services: [
    { type: "shop_top_up", x: 62, y: 178, tagTilt: -3 },
    { type: "shop_scrap", x: 458, y: 178, tagTilt: 2.5 },
    { type: "shop_spare", x: 62, y: 280, tagTilt: 2 },
    { type: "shop_ban", x: 458, y: 280, tagTilt: -3.5 }
  ],
  cue: { x: 260, y: 340 }, // (in the gap between the two top cards' tops, clear of every label)
  // each card's centre and tilt (degrees, clockwise), its pocket, and its price tag's centre and tilt
  cards: [
    { category: "meta", x: 160, y: 470, tilt: -4, pocket: { x: 96, y: 535 }, tag: { x: 218, y: 556, tilt: -8 } },
    { category: "anti_blue", x: 360, y: 470, tilt: 3, pocket: { x: 424, y: 535 }, tag: { x: 302, y: 556, tilt: 6 } },
    { category: "utility", x: 160, y: 712, tilt: 2.5, pocket: { x: 96, y: 777 }, tag: { x: 218, y: 798, tilt: -6 } },
    { category: "money", x: 360, y: 712, tilt: -3.5, pocket: { x: 424, y: 777 }, tag: { x: 302, y: 798, tilt: 7 } }
  ],
  cardScale: 140 / 115 // (a card on the table is 140 units wide: see SHOP CARDS)
};
// A distance in the shop's layout units, on the table as it is now (it's larger with "The table is larger")
function shopUnit(v) {
  return (v * WIDTH) / BaseConfig.BASE_WIDTH;
}
// (each shape as a CSS clip-path, for the page)
const CATEGORY_SHAPE_CLIPS = {
  square: "inset(0)",
  triangle: "polygon(50% 0, 100% 100%, 0 100%)",
  circle: "circle(50%)",
  diamond: "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)",
  cross: "polygon(20% 0, 50% 30%, 80% 0, 100% 20%, 70% 50%, 100% 80%, 80% 100%, 50% 70%, 20% 100%, 0 80%, 30% 50%, 0 20%)"
};
(function applyCategoryStyles() {
  const style = document.createElement("style");
  style.textContent = Object.values(CategoryConfig)
    .map(
      (c) =>
        `.${c.class} { --mod-theme: ${c.color}; --badge-text: ${themeTextOn(c.color)}; ` +
        `--shape: ${CATEGORY_SHAPE_CLIPS[c.shape]}; }`
    )
    .join("\n");
  document.head.appendChild(style);
})();


const GameTips = [
  "There are four different ball sizes in the game.",
  "A white dot inside a ball means it's a TARGET ball.",
  'A white "X" inside a ball means it\'s a PENALTY ball.',
  "A small ring inside a ball means it's the CUE ball, the one you shoot.",
  "Balls come in four types: White (cue ball), Red (target ball), Blue (penalty ball), and Black (8 ball).",
  "The 8 Ball is magic. There's a 50% chance it will appear in each tier, and winning a table by pocketing it gives a reward.",
  "There are many synergies between cards to discover.",
  "To win, you must beat Table 50.",
  "If you run out of spare shots, it is Game Over.",
  "Trick Shots add +1 to the duration of each card in your hand, and +$1 to your cash.",
  "Cards come in five types: Utility (Yellow), Destructive (Blue), Meta (Red), Money (Green), and Ban Me (White).",
  "Meta (red) cards mostly affect other cards.",
  "Utility (yellow) cards help you make shots and survive.",
  "Destructive (blue) cards help destroy penalty balls to clear the table and earn cash.",
  "Money (green) cards generate cash.",
  "Ban Me (white) cards are made to be banned and give powerful one-time rewards.",
  "Some cards give rewards based on the number of bans you have used, so don't be shy about banning a card.",
  "Cards only show their title. Tap any card to read what it does; the table setup screen also spells out the new card.",
  "The first tier has no hazard. In the final tier, every table has two of your previous hazards at once.",
  "A shop appears at the end of each of the first four tiers.",
  "Every shot must either pocket a target ball or destroy a blue ball. If not, it will consume a spare shot.",
  "A combo is a type of Trick Shot where the target ball hits multiple balls on the way to a pocket.",
  "A bank shot is a type of Trick Shot where the cue ball or target ball hits a wall on the way to a pocket.",
  "Shooting a combo or a bank shot results in a Trick Shot. Other Trick Shots include pocketing without touching the cue ball & pocketing multiple balls at once.",
  "A tier is just 10 tables in a row. Each tier adds more blue balls, a few extra spare shots, and a hazard.",
  "At the start of every tier you pick one of two rewards: an extra hand slot, a higher duration cap, spare shots, cash, or a card. At Tier 3 you also pick the bonus slot's ability.",
  "Tier rewards come out of a bag: {TIER_BAG}. Each tier offers two (never two the same), both leave the bag whether you take them or not, and it's refilled when it runs out.",
  "The bonus slot next to the action buttons is locked until Tier 3. Then you choose its ability, which decides what it does with the card you keep in it.",
  "Cards only move in and out of your bonus slot on the table setup screen.",
  "A card that goes into The Vault never counts down, and never comes out: it's yours, for better or worse, for the rest of the run.",
  "Vault Mode lets you play a whole run with one card locked in The Vault. Your best score with each card is shown in its list.",
  "There are many ways to make cash in the game, including: destroying blue balls, winning prizes, investing, and more.",
  "There are four ways to sell a card: in the shop, with the selling card, with the 8 ball, or on The Scale.",
  "There are {MOD_COUNT} unique cards in the game ({META_COUNT} Meta, {UTILITY_COUNT} Utility, {MONEY_COUNT} Money, {ANTI_BLUE_COUNT} Destructive, {WHITE_COUNT} Ban Me), and {HAZARD_COUNT} hazards.",
  "Your final score is calculated by multiplying your remaining spare shots by 10 and the number of unique cards you've taken by 5, dividing a 150 efficiency bonus by your average shot ratio, and then adding your leftover cash.",
  "Diversity is important! Your final score will be lower if you try to keep the same few cards the whole time.",
  "A pocket with a red line across it is closed to every ball; a white or blue line keeps out only balls of that color. Balls bounce off these lines like a cushion.",
  "Bullets share some properties with cue & white balls, including the ability to trigger explosions and unlock pockets."
];

// (Vault Mode leaves out the tips with these in them, which describe Classic's 5 tiers and their picks, and adds its
// own: see drawTip)
const CLASSIC_ONLY_TIP_WORDS = ["Tier 3", "Table 50", "final tier", "first four tiers", "Tier rewards", "Each tier adds"];
const VAULT_MODE_TIPS = [
  "A Vault Mode run is 3 tiers. You pick its hazards: none in the first tier, 1 of 2 in the second, then 2 of 3 in the last, both at once.",
  "In Vault Mode there are no tier rewards to pick: hand slots, the duration cap and blue balls go up by themselves.",
  `To win in Vault Mode, beat Table ${VAULT_MODE_FINAL_STAGE}.`,
  "A shop appears at the end of each of Vault Mode's first two tiers."
];

function getBasePockets() {
  return [
    { x: 0, y: 0, type: "corner" },
    { x: WIDTH, y: 0, type: "corner" },
    { x: 0, y: HEIGHT / 2, type: "side" },
    { x: WIDTH, y: HEIGHT / 2, type: "side" },
    { x: 0, y: HEIGHT, type: "corner" },
    { x: WIDTH, y: HEIGHT, type: "corner" }
  ];
}

const AudioSys = {
  ctx: new (window.AudioContext || window.webkitAudioContext)(),
  lastLoseTime: 0,
  lastThumpTime: 0,
  lastPlayed: {},

  currentTrack: null,
  nextTrack: null,
  fadeInterval: null,
  musicMuted: false,
  lastComputedNormalTrack: null,
  isFadingOut: false,

  playlist: [
    {
      id: "PS",
      url: "https://files.catbox.moe/d3o0ws.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "TC",
      url: "https://files.catbox.moe/gfnq6u.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "FS",
      url: "https://files.catbox.moe/6qyklj.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "SB",
      url: "https://files.catbox.moe/3iw7t2.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "SJ",
      url: "https://files.catbox.moe/wp4vty.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "A",
      url: "https://files.catbox.moe/jli6p1.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "HH",
      url: "https://files.catbox.moe/cd3nfz.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "LE",
      url: "https://files.catbox.moe/j9gp5l.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "LL",
      url: "https://files.catbox.moe/54bn97.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "SAB",
      url: "https://files.catbox.moe/ivdrpn.wav",
      buffer: null,
      gainNode: null,
      source: null
    },
    {
      id: "WD",
      url: "https://files.catbox.moe/3r4hs8.wav",
      buffer: null,
      gainNode: null,
      source: null
    }
  ],

  shopTrack: {
    url: "https://assets.codepen.io/861689/cozy-pocket-HT.wav",
    buffer: null,
    gainNode: null,
    source: null
  },

  montyTrack: {
    url: "https://files.catbox.moe/x0v8ry.wav",
    buffer: null,
    gainNode: null,
    source: null
  },

  sfxUrls: {
    penalty: "sounds/penalty.wav",
    win: "sounds/win.wav",
    trick_shot: "sounds/trick_shot.wav",
    wall_bump: "sounds/wall_bump.wav",
    shoot: "sounds/shoot.wav",
    missile: "sounds/missile.wav",
    explosion: "sounds/explosion.wav",
    drag: "sounds/drag.wav",
    popup: "sounds/popup.wav",
    pop: "sounds/clean-pop.wav",
    quack: "sounds/quack.wav"
  },
  sfxBuffers: {},
  dragSource: null,
  dragGain: null,

  initMusic: async function () {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      // Every track gets its gain node up front (cheap). The music itself is
      // fetched and decoded on demand by loadTrack(), so the whole playlist
      // never sits decoded in memory at once.
      const allTracks = [...this.playlist, this.shopTrack, this.montyTrack];
      allTracks.forEach((track) => {
        track.gainNode = this.ctx.createGain();
        track.gainNode.gain.value = 0;
        track.gainNode.connect(this.ctx.destination);
      });

      const sfxPromises = Object.entries(this.sfxUrls).map(
        async ([key, url]) => {
          try {
            const response = await fetch(url);
            const arrayBuffer = await response.arrayBuffer();
            this.sfxBuffers[key] = await this.ctx.decodeAudioData(arrayBuffer);
          } catch (e) {
            console.error("Failed to load SFX:", url, e);
          }
        }
      );

      await Promise.all(sfxPromises);
    })();
    return this.initPromise;
  },

  loadTrack: function (track) {
    if (!track) return Promise.resolve(null);
    if (track.buffer) return Promise.resolve(track);
    if (track.loadPromise) return track.loadPromise;

    const loading = (async () => {
      try {
        const response = await fetch(track.url);
        const arrayBuffer = await response.arrayBuffer();
        track.buffer = await this.ctx.decodeAudioData(arrayBuffer);
      } catch (e) {
        console.error("Failed to load audio:", track.url, e);
      }
      return track;
    })();

    track.loadPromise = loading;
    loading.then(() => {
      if (track.loadPromise === loading) track.loadPromise = null;
    });
    return loading;
  },

  releaseUnusedTracks: function () {
    // Frees decoded music that isn't playing or about to play. loadTrack()
    // fetches it again if it's needed later.
    const allTracks = [...this.playlist, this.shopTrack, this.montyTrack];
    allTracks.forEach((track) => {
      if (
        track !== this.currentTrack &&
        track !== this.nextTrack &&
        !track.source
      ) {
        track.buffer = null;
      }
    });
  },

  playSFX: function (name, vol = 1.0, rate = 1.0) {
    if (this.ctx.state === "suspended" || !this.sfxBuffers[name]) return;

    const now = Date.now();
    if (this.lastPlayed[name] && now - this.lastPlayed[name] < 40) return;
    this.lastPlayed[name] = now;

    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();

    source.buffer = this.sfxBuffers[name];
    source.loop = false;

    const variedSounds = [
      "wall_bump",
      "missile",
      "explosion",
      "shoot",
      "quack"
    ];
    let finalRate = rate;

    if (variedSounds.includes(name)) {
      finalRate *= 0.85 + Math.random() * 0.3;
    }

    source.playbackRate.value = finalRate;

    gain.gain.value = vol;
    source.connect(gain);
    gain.connect(this.ctx.destination);

    const truncatedSounds = ["wall_bump", "trick_shot", "popup"];

    if (truncatedSounds.includes(name)) {
      source.start(0, 0, 0.5);
    } else {
      source.start();
      source.stop(this.ctx.currentTime + source.buffer.duration + 0.1);
    }
  },

  startDrag: function () {
    if (this.ctx.state === "suspended" || !this.sfxBuffers.drag) return;
    if (this.dragSource) this.stopDrag();

    this.dragGain = this.ctx.createGain();
    this.dragGain.gain.value = 0.0;
    this.dragGain.connect(this.ctx.destination);

    this.dragSource = this.ctx.createBufferSource();
    this.dragSource.buffer = this.sfxBuffers.drag;
    this.dragSource.loop = true;
    this.dragSource.connect(this.dragGain);
    this.dragSource.start();
  },

  updateDrag: function (dist, maxDist) {
    if (!this.dragSource || !this.dragGain) return;
    let ratio = Math.min(dist / maxDist, 1.0);
    this.dragGain.gain.value = ratio * 0.3;
    this.dragSource.playbackRate.value = 0.8 + ratio * 0.4;
  },

  stopDrag: function () {
    if (this.dragSource) {
      this.dragSource.stop();
      this.dragSource.disconnect();
      this.dragSource = null;
    }
    if (this.dragGain) {
      this.dragGain.disconnect();
      this.dragGain = null;
    }
  },

  playProceduralStageMusic: function () {
    let isFirstLoad = !this.playlist[0].gainNode;
    let targetTrack = null;

    let isShop = RuleState.isShopActive;
    let normalPickedId = null;
    let poolIds = [];

    if (!isShop) {
      let stage = RuleState.currentStage;
      let tier = getTierOf(stage);
      poolIds = getTierSongPool(tier); // (Vault Mode's tiers pool Classic's: see TIER SONG POOLS)

      let chunkIndex = Math.floor((getTableInTier(stage) - 1) / 5);
      chunkIndex = Math.min(chunkIndex, poolIds.length - 1);

      let seededHash = RuleState.runSeed + tier * 9999 + 1234;
      let localRandom = createPRNG(seededHash);

      let shuffledPool = [...poolIds];
      for (let i = shuffledPool.length - 1; i > 0; i--) {
        let j = Math.floor(localRandom() * (i + 1));
        [shuffledPool[i], shuffledPool[j]] = [shuffledPool[j], shuffledPool[i]];
      }

      normalPickedId = shuffledPool[chunkIndex];
    }

    let isBoundary = false;
    if (
      this.lastComputedNormalTrack !== normalPickedId ||
      RuleState.currentStage === 1
    ) {
      isBoundary = true;
      this.lastComputedNormalTrack = normalPickedId;
    }

    let isOffTierActive = false;
    let isMontyActive = false;

    if (typeof CardState !== "undefined" && CardState.activeCards) {
      isOffTierActive = checkCardActive("off_tier_music");
      isMontyActive = checkCardActive("monty_hall");
    }

    let pickedOffTierName = null;

    if (isShop) {
      targetTrack = this.shopTrack;
    } else if (isOffTierActive) {
      let allTrackIds = this.playlist.map((t) => t.id);
      let outOfTierIds = allTrackIds.filter((id) => !poolIds.includes(id));
      outOfTierIds.push("SHOP_TRACK");

      let seededHash = RuleState.runSeed + RuleState.currentStage * 777;
      let localRandom = createPRNG(seededHash);

      let pickedId =
        outOfTierIds[Math.floor(localRandom() * outOfTierIds.length)];

      if (pickedId === "SHOP_TRACK") {
        targetTrack = this.shopTrack;
        pickedOffTierName = "The Shop";
      } else {
        targetTrack = this.playlist.find((t) => t.id === pickedId);
        pickedOffTierName = getSongTierName(pickedId);
      }
    } else if (isMontyActive) {
      targetTrack = this.montyTrack;
    } else {
      if (
        !isBoundary &&
        this.currentTrack &&
        this.currentTrack !== this.shopTrack &&
        this.currentTrack !== this.montyTrack
      ) {
        targetTrack = this.currentTrack;
      } else {
        targetTrack = this.playlist.find((t) => t.id === normalPickedId);
      }
    }

    this.nextTrack = targetTrack;

    if (this.currentTrack === this.nextTrack && !this.isFadingOut) return;
    this.isFadingOut = false;

    if (isOffTierActive && !isShop && pickedOffTierName) {
      addNotification(`Playing music from ${pickedOffTierName}`);
    }

    if (isFirstLoad) {
      this.initMusic();
    }

    const trackToPlay = this.nextTrack;
    this.loadTrack(trackToPlay).then(() => {
      // A newer request may have picked a different track while this one loaded
      if (this.nextTrack !== trackToPlay) return;
      // Before the first tap the context is suspended; unlockAudio starts it
      if (isFirstLoad && this.ctx.state !== "running") return;
      this.crossfade();
    });
  },

  crossfade: function () {
    const fadeDuration = 2.0;
    const maxVolume = this.musicMuted ? 0 : 0.4;
    const now = this.ctx.currentTime;

    if (this.currentTrack && this.currentTrack !== this.nextTrack) {
      const oldTrack = this.currentTrack;

      oldTrack.gainNode.gain.cancelScheduledValues(now);
      oldTrack.gainNode.gain.setValueAtTime(oldTrack.gainNode.gain.value, now);
      oldTrack.gainNode.gain.linearRampToValueAtTime(0, now + fadeDuration);

      if (oldTrack.source) {
        const oldSource = oldTrack.source;
        oldSource.stop(now + fadeDuration);
        oldSource.onended = () => {
          oldSource.disconnect();
          this.releaseUnusedTracks();
        };
        oldTrack.source = null;
      }
    }

    if (this.nextTrack && this.nextTrack.buffer) {
      if (!this.nextTrack.source) {
        this.nextTrack.source = this.ctx.createBufferSource();
        this.nextTrack.source.buffer = this.nextTrack.buffer;
        this.nextTrack.source.loop = true;
        this.nextTrack.source.connect(this.nextTrack.gainNode);
        this.nextTrack.gainNode.gain.setValueAtTime(0, now);

        this.nextTrack.source.start(now);
      }

      this.nextTrack.gainNode.gain.cancelScheduledValues(now);
      this.nextTrack.gainNode.gain.setValueAtTime(
        this.nextTrack.gainNode.gain.value,
        now
      );
      this.nextTrack.gainNode.gain.linearRampToValueAtTime(
        maxVolume,
        now + fadeDuration
      );
    }

    this.currentTrack = this.nextTrack;
  },

  fadeOutMusic: function (duration = 2.0) {
    this.isFadingOut = true;
    const now = this.ctx.currentTime;
    if (this.currentTrack && this.currentTrack.gainNode) {
      this.currentTrack.gainNode.gain.cancelScheduledValues(now);
      this.currentTrack.gainNode.gain.setValueAtTime(
        this.currentTrack.gainNode.gain.value,
        now
      );
      this.currentTrack.gainNode.gain.linearRampToValueAtTime(
        0,
        now + duration
      );
    }
  },

  toggleMusic: function () {
    this.musicMuted = !this.musicMuted;
    let targetVolume = this.musicMuted ? 0 : 0.4;
    const now = this.ctx.currentTime;

    if (this.currentTrack) {
      this.currentTrack.gainNode.gain.cancelScheduledValues(now);
      this.currentTrack.gainNode.gain.setValueAtTime(
        this.currentTrack.gainNode.gain.value,
        now
      );
      this.currentTrack.gainNode.gain.linearRampToValueAtTime(
        targetVolume,
        now + 0.5
      );
    }
  },

  playTone: function (freq, type, duration, vol, slideFreq) {
    if (this.ctx.state === "suspended") return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
    if (slideFreq) {
      osc.frequency.exponentialRampToValueAtTime(
        slideFreq,
        this.ctx.currentTime + duration
      );
    }

    gain.gain.setValueAtTime(vol, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(
      0.00001,
      this.ctx.currentTime + duration
    );

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start();
    osc.stop(this.ctx.currentTime + duration);
  },

  playNoise: function (duration, vol) {
    if (this.ctx.state === "suspended") return;
    const bufferSize = this.ctx.sampleRate * duration;
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = this.ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 6000;
    filter.Q.value = 1.0;

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(vol, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(
      0.00001,
      this.ctx.currentTime + duration
    );

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);

    noise.start();
  },

  buttonPress: function () {
    if (this.ctx.state === "suspended") return;
    this.playTone(400, "sine", 0.05, 0.2, 500);
    setTimeout(() => {
      this.playTone(600, "sine", 0.08, 0.3, 800);
    }, 60);
  },

  clack: function (speed) {
    let vol = Math.min(speed * 0.04, 0.5);
    if (vol < 0.02) return;
    this.playNoise(0.04, vol);
    this.playTone(4000, "square", 0.02, vol * 0.5, 100);
  },

  crunch: function () {
    if (this.ctx.state === "suspended") return;
    this.playNoise(0.15, 0.5);
    this.playTone(100, "sawtooth", 0.1, 0.4, 50);
  },

  thump: function (speed) {
    let vol = Math.min(speed * 0.03, 0.4);
    if (vol < 0.02) return;

    const now = Date.now();
    if (this.lastThumpTime && now - this.lastThumpTime < 80) return;
    this.lastThumpTime = now;

    this.playSFX("wall_bump", vol);
  },

  // The table setup box's New Card slamming down (see playSetupStamp): a deep thud (the cushion bump, slowed right
  // down) with a low boom under it, then three smaller thuds after it, each quieter and a little deeper, like an echo.
  // (It used to have a short burst of noise for the card's slap, which sounded like a click: gone.)
  stamp: function () {
    if (this.ctx.state === "suspended") return;
    this.playBufferAt("wall_bump", 1.0, 0.55, 0, 0.6);
    this.playTone(110, "sine", 0.22, 0.45, 45);
    [
      [0.15, 0.38, 0.52],
      [0.3, 0.17, 0.49],
      [0.45, 0.07, 0.46]
    ].forEach(([delay, vol, rate]) => this.playBufferAt("wall_bump", vol, rate, delay, 0.4));
  },
  // A loaded sound, scheduled `delay` seconds from now on the audio clock, faded in over a few milliseconds and out over
  // `dur` seconds, so it neither starts nor stops with a click (playSFX starts at full volume and some sounds are cut
  // off short)
  playBufferAt: function (name, vol, rate, delay, dur) {
    const buf = this.sfxBuffers[name];
    if (this.ctx.state === "suspended" || !buf) return;
    const t = this.ctx.currentTime + delay;
    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    source.buffer = buf;
    source.playbackRate.value = rate;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(vol, t + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    source.connect(gain);
    gain.connect(this.ctx.destination);
    source.start(t);
    source.stop(t + dur + 0.02);
  },

  spareLost: function () {
    if (this.ctx.state === "suspended") return;
    this.playTone(400, "triangle", 0.05, 0.1, 200);
  },

  pew: function () {
    this.playSFX("missile");
  },
  win: function () {
    this.playSFX("win");
  },
  lose: function () {
    const now = Date.now();
    if (now - this.lastLoseTime < 500) return;
    this.lastLoseTime = now;
    this.playSFX("penalty");
  },
  quack: function (speed) {
    let vol = Math.min(speed * 0.04, 0.5);
    if (vol < 0.02) return;
    this.playSFX("quack", vol);
  }
};

const TriviaSys = {
  questions: [],
  isFetching: false,
  token: null,
  retryTimer: null,
  failedAttempts: 0,
  MAX_RETRIES: 5,
  MIN_RETRY_DELAY: 5500,
  decodeB64: function (str) {
    if (!str) return "";
    let sanitized = str.replace(/[^A-Za-z0-9+/=]/g, "");
    while (sanitized.length % 4 !== 0) {
      sanitized += "=";
    }
    try {
      return decodeURIComponent(escape(atob(sanitized)));
    } catch (e) {
      try {
        return atob(sanitized);
      } catch (e2) {
        console.error("Trivia decode error:", e2);
        return "Decode Error";
      }
    }
  },
  isValid: function (q) {
    let dq = this.decodeB64(q.question);
    if (dq.length > 100 || dq === "Decode Error") return false;

    let dc = this.decodeB64(q.correct_answer);
    if (dc.length > 16 || dc === "Decode Error") return false;

    for (let i = 0; i < q.incorrect_answers.length; i++) {
      let decodedInc = this.decodeB64(q.incorrect_answers[i]);
      if (decodedInc.length > 16 || decodedInc === "Decode Error") return false;
    }
    return true;
  },
  initToken: async function () {
    try {
      const res = await fetch(
        "https://opentdb.com/api_token.php?command=request"
      );
      const data = await res.json();
      if (data.response_code === 0) {
        this.token = data.token;
      }
    } catch (e) {
      console.error("Token fetch failed", e);
    }
  },
  fetchQuestions: async function () {
    if (this.isFetching) return;
    this.isFetching = true;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    let succeeded = false;

    if (!this.token) {
      await this.initToken();
    }

    try {
      let url =
        "https://opentdb.com/api.php?amount=50&category=9&difficulty=easy&encode=base64";
      if (this.token) url += `&token=${this.token}`;

      const response = await fetch(url);
      const data = await response.json();

      if (data.response_code === 4) {
        await fetch(
          `https://opentdb.com/api_token.php?command=reset&token=${this.token}`
        );
        this.isFetching = false;
        return this.fetchQuestions();
      }

      if (data.results) {
        let validBatch = data.results.filter((q) => this.isValid(q));
        this.questions.push(...validBatch);
      }

      succeeded = data.response_code === 0;
    } catch (e) {
      console.error("Trivia API fetch failed", e);
    }

    this.isFetching = false;

    // OpenTDB allows one request every 5 seconds, so retries always wait at
    // least that long, and back off after failures (offline, rate limited).
    // getQuestion() still starts a fresh fetch on demand after giving up.
    this.failedAttempts = succeeded ? 0 : this.failedAttempts + 1;

    if (this.questions.length < 5 && this.failedAttempts <= this.MAX_RETRIES) {
      let delay = succeeded
        ? this.MIN_RETRY_DELAY
        : Math.min(
            60000,
            this.MIN_RETRY_DELAY * Math.pow(2, this.failedAttempts - 1)
          );
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.fetchQuestions();
      }, delay);
    }
  },
  getQuestion: function () {
    if (this.questions.length < 5 && !this.isFetching) {
      this.fetchQuestions();
    }
    return this.questions.length > 0 ? this.questions.shift() : null;
  }
};

// Start fetching immediately in the background
TriviaSys.fetchQuestions();

function safeParse(key, fallback) {
  let val = SaveStore.get(key);
  if (!val || val === "undefined") return fallback;
  try {
    return JSON.parse(val);
  } catch (e) {
    return fallback;
  }
}

function isEffectivelyPaused(mod) {
  if (!mod || !mod.isPaused) return false;
  if (mod.id === "pause_mod") return true;
  const pauseMod =
    getCardsInPlay().find((m) => m.id === "pause_mod") ||
    (CardState.proposedCard?.id === "pause_mod"
      ? CardState.proposedCard
      : null);
  return pauseMod && !pauseMod.isPaused;
}

// ---- Scrapping and recharging: every card in the hand, plus the card in the stash. Anything that lets you scrap or
// recharge a hand card (the Scrap card on the table setup screen, the shop's Scrap and Recharge pockets, the 8 ball's
// rewards, "Ban this to fully recharge all your current cards") works on the stash card too, except a Vault card (see
// THE VAULT IS FOR KEEPS). The stash card is listed
// last, under its slot's name ("Vault:"...). Not included: a New Card that's been taken but hasn't joined the hand yet (it joins at the
// next table and can be scrapped or recharged from there). (The retired "Recharge 1 card per table" card could also
// set a stash card recharging; that code is still here, inert without the card.)
// ---- STASH ABILITIES: what the stash slot does with the one card in it. A run's slot starts LOCKED, with no name and
// no ability (nothing can go in it), until the Tier 3 pick: the player chooses 1 of 2 abilities (any of them,
// plain Stash included), which names and unlocks the slot. (Runs from before tier picks have the old, unlocked Stash.)
// Cards move in and out of the slot ONLY on the table setup screen, straight away: [Stash] on a hand card while the
// slot is free, [Add to hand] on the slot card while the hand has room. (No button on the table; the New Card can't go
// straight into the slot: Take it, then stash it at the next table's setup.) For every ability, the slot card never
// takes a hand slot, the card-shuffle hazard never picks it, and no pool offers a copy.
// THE VAULT IS FOR KEEPS (every mode): a card that goes into The Vault stays there for the rest of the run. There's no
// [Add to hand] for it, and nothing can sell or recharge it (it never counts down; see getScrappableCards). Putting a
// card in asks to be confirmed on the setup screen. That's the deal: it works all run, and you're stuck with it. In
// Vault Mode the run starts with its card already in there (see GAME MODES).
// Only a Vault card and an Extra Seat card work while they're in the slot (see getSlotCardInPlay); every other slot
// card does nothing (and is drawn greyed out). The Extra Seat's card is a hand card in all but its seat: it counts down
// and leaves when it runs out exactly like one (see tickActiveCards). Only trick shots treat it as a slot card: like
// every slot card, it never gains from them.
// (Players see the abilities by the names below: The Extra Seat, The Vault, The Boiler, The Recycle Bin, The Breaker
// and The Scale. The code, its ids and these notes still use the original names, stash, vault, charger, slot machine,
// insurance and pawn shop, the way "scrap" is still the code's word for selling. The Extra Seat was The Cupboard,
// which held its card, doing nothing and not counting down. The abilities added after the renaming
// have ids that match their names: shredder, magnet, sponge, hourglass, and faucet for The Watering Can.)
const BOILER_CHARGE = 2; // (duration The Boiler's card gains each table, see tickActiveCards)
const STASH_ABILITY_DEFS = {
  stash: {
    name: "The Extra Seat",
    rule: "An extra seat in your hand: the card in here works and counts down like a hand card (trick shots don't add to it), and leaves when it runs out."
  },
  vault: {
    name: "The Vault",
    rule: "The card in here keeps working, and never counts down. It stays in here for the rest of the run: it can't come out or be sold."
  },
  charger: {
    name: "The Boiler",
    rule: `The card in here is not active, but gains ${BOILER_CHARGE} duration each table, up to your duration cap.`
  },
  slot_machine: {
    name: "The Recycle Bin",
    rule: "The card in here is not active, and becomes a different random card at the start of each table."
  },
  insurance: {
    name: "The Breaker",
    rule: "The card in here is not active, but counts down. If you'd lose a spare shot, it's destroyed instead and you keep the spare."
  },
  pawn_shop: {
    name: "The Scale",
    rule: "The card in here is not active, and is sold at the end of the table for $1 per duration left."
  },
  shredder: {
    name: "The Shredder",
    rule: "The card in here is not active, and is destroyed at the end of the table: it won't show up again."
  },
  magnet: {
    name: "The Magnet",
    rule: "The card in here is not active, and every new card is the same color as this."
  },
  sponge: {
    name: "The Sponge",
    rule: "The card in here is not active, but soaks up one hazard a table (a random one when there are more), losing 1 duration a table. It's used up when the tier ends: one card per tier."
  },
  hourglass: {
    name: "The Hourglass",
    rule: "The card in here is not active, and loses 1 duration a table. When it runs out, you pick a prize."
  },
  faucet: {
    name: "The Watering Can",
    rule: "The card in here is not active, and loses 1 duration a table to give every card in your hand +1."
  }
};
// Each ability's icon on the slot's sleeve, above its name (see renderBonusSlot): a few plain shapes in ink on a 24 x 24
// grid, with paper cut-outs (class "cut"), in the Bauhaus spirit of the rest of the game. A chair for The Extra Seat, a
// safe for The Vault, a steaming pot for The Boiler, a turning arrow for The Recycle Bin, a bolt for The Breaker, a
// balance for The Scale, a shredder, a horseshoe magnet, a sponge, an hourglass and a watering can.
const STASH_ABILITY_ICONS = {
  stash:
    '<path d="M3.5 1h3.2l2.3 11H5.8Z"></path><rect x="5" y="11" width="15" height="3.5"></rect>' +
    '<rect x="6" y="14.5" width="2.8" height="8"></rect><rect x="16.2" y="14.5" width="2.8" height="8"></rect>',
  vault:
    '<rect x="2" y="2" width="20" height="18"></rect><rect x="4" y="20" width="4" height="2.5"></rect><rect x="16" y="20" width="4" height="2.5"></rect>' +
    '<circle class="cut" cx="12" cy="11" r="5.5"></circle><circle cx="12" cy="11" r="2.5"></circle>',
  charger:
    '<path d="M2 11h20a10 10 0 0 1-20 0Z"></path><rect x="5.5" y="2" width="3" height="6"></rect><rect x="10.5" y="0.5" width="3" height="7.5"></rect><rect x="15.5" y="2" width="3" height="6"></rect>',
  slot_machine:
    '<path d="M12 6A7 7 0 1 0 19 13" fill="none" stroke="currentColor" stroke-width="3.2"></path><path d="M10.5 1 17 6 10.5 11Z"></path>',
  insurance: '<path d="M14.5 1 4 14h7l-2.5 9L20 9h-7l2.5-8Z"></path>',
  pawn_shop:
    '<rect x="2" y="5" width="20" height="2.5"></rect><rect x="10.75" y="3" width="2.5" height="17"></rect><rect x="6" y="20" width="12" height="3"></rect>' +
    '<path d="M1 13.5h8a4 4 0 0 1-8 0ZM15 13.5h8a4 4 0 0 1-8 0Z"></path>' +
    '<path d="M5 7.5 2.5 13.5M5 7.5 7.5 13.5M19 7.5 16.5 13.5M19 7.5 21.5 13.5" fill="none" stroke="currentColor" stroke-width="1.3"></path>',
  shredder:
    '<path d="M6 8V2h12v6" fill="none" stroke="currentColor" stroke-width="2"></path><rect x="2" y="8" width="20" height="5"></rect>' +
    '<rect x="4" y="14" width="2.5" height="9"></rect><rect x="8.5" y="14" width="2.5" height="7"></rect><rect x="13" y="14" width="2.5" height="9"></rect><rect x="17.5" y="14" width="2.5" height="7"></rect>',
  magnet:
    '<path d="M5 2v10a7 7 0 0 0 14 0V2" fill="none" stroke="currentColor" stroke-width="5"></path>' +
    '<rect class="cut" x="2.5" y="4" width="5" height="2.5"></rect><rect class="cut" x="16.5" y="4" width="5" height="2.5"></rect>',
  sponge:
    '<rect x="2" y="5" width="20" height="14"></rect><circle class="cut" cx="7" cy="10" r="2.2"></circle><circle class="cut" cx="15" cy="9" r="1.6"></circle>' +
    '<circle class="cut" cx="11" cy="15" r="2.2"></circle><circle class="cut" cx="18" cy="15" r="1.5"></circle>',
  hourglass:
    '<rect x="4" y="1" width="16" height="3"></rect><rect x="4" y="20" width="16" height="3"></rect><path d="M6 4h12l-6 8ZM12 12l6 8H6Z"></path>',
  faucet:
    '<path d="M7 9h8.5L17 21H5.5Z"></path><path d="M6.5 11.5A3.5 3.5 0 0 0 6 18.5" fill="none" stroke="currentColor" stroke-width="2.6"></path>' +
    '<path d="M15.6 15.6 19.4 7.6l2.6 1.2-4.6 9.6Z"></path><rect x="18" y="3.4" width="6.4" height="3.2" transform="rotate(25 21.2 5)"></rect>'
};
function stashAbilityIcon(ability) {
  const shapes = STASH_ABILITY_ICONS[ability];
  if (!shapes) return "";
  return `<svg class="bonus-sleeve-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${shapes}</svg>`;
}
function getStashAbility() {
  if (RuleState.stashAbility === "none") return "none"; // (still locked)
  return STASH_ABILITY_DEFS[RuleState.stashAbility] ? RuleState.stashAbility : "stash";
}
// The slot is locked, with no name and no ability, until the player picks its ability at the start of Tier 3
function isStashSlotLocked() {
  return getStashAbility() === "none";
}
// The slot card that's in play, if any: a Vault card or an Extra Seat card (every other slot card does nothing)
function getSlotCardInPlay() {
  let ability = getStashAbility();
  return (ability === "vault" || ability === "stash") && CardState.heldCard ? CardState.heldCard : null;
}
// The Extra Seat's card, if any: it works and counts down like a hand card (but trick shots don't add to it)
function getExtraSeatCard() {
  return getStashAbility() === "stash" && CardState.heldCard ? CardState.heldCard : null;
}
// Every card whose effect is in play from the hand or the slot (not the New Card: see checkCardActive)
function getCardsInPlay() {
  let slotCard = getSlotCardInPlay();
  return slotCard ? [...CardState.activeCards, slotCard] : CardState.activeCards;
}
// Slot machine: at the start of each table, the slot card becomes a different random card (stable rolls: reloading
// can't reroll it). Never a Ban Me card, a banned or removed card, or a copy of anything held. It keeps its duration.
function spinSlotMachine() {
  if (getStashAbility() !== "slot_machine" || !CardState.heldCard || RuleState.isShopActive) return;
  let card = CardState.heldCard;
  let held = new Set([...CardState.activeCards, ...CardState.pendingCards].map((m) => m.id));
  if (CardState.proposedCard) held.add(CardState.proposedCard.id);
  let pool = CardLibrary.filter(
    (d) =>
      d.id !== card.id &&
      d.category !== "ban_me" &&
      isCardInRun(d.id) &&
      !held.has(d.id)
  );
  if (pool.length === 0) return;
  let next = pool[Math.floor(getStableRandom("slotMachine")() * pool.length)];
  // (shown as a spin of the slot card's row when the table setup box opens, see handleSlotSpin: the card changes now)
  let fromDef = CardLibrary.find((d) => d.id === card.id);
  UIState.pendingSlotSpin = {
    card: card,
    from: card.id,
    fromTitle: fromDef ? parseCardTextHTML(fromDef.title, card) : "",
    pool: pool.map((d) => d.id)
  };
  card.id = next.id;
  delete card.banValue;
  delete card.targetCategory;
  PlayLog.event("slot_machine", next.id);
}
// Insurance (The Breaker): when a spare shot would be lost, the slot card is destroyed instead (true if it was), ripping
// in its slot (see DESTROYED CARDS). It's as if no spare was lost: nothing that comes with losing one happens, and
// nothing the card does when removed triggers. Otherwise the card counts down like a hand card (see countDownBreaker).
function useInsuranceInsteadOfSpare() {
  if (getStashAbility() !== "insurance" || !CardState.heldCard) return false;
  let card = CardState.heldCard;
  let def = CardLibrary.find((d) => d.id === card.id);
  destroyCard(card, document.querySelector("#hold-slot .mod-card"));
  CardState.heldCard = null;
  addNotification(`${STASH_ABILITY_DEFS.insurance.name}: "${def ? parseCardTextPlain(def.title, card) : card.id}" destroyed instead of a spare shot`, "bad");
  PlayLog.event("insurance", card.id);
  renderUI();
  return true;
}
// Pawn shop: the slot card is sold as its table ends (see processStageAdvancement), for $1 per duration it has left.
// It's a real sale: "Selling a card pays double" and the income multiplier apply, and "Sell this to..." cards trigger.
// (Cards only go in on the setup screen, so a card is always in the slot for a whole table before it's sold.)
function getPawnShopPrice(card) {
  let price = Math.max(0, card.ttl || 0);
  if (DerivedState.isDoubleScrapActive()) price *= 2;
  return price * DerivedState.getIncomeMultiplier();
}
function sellPawnShopCard(logIt = true) {
  if (getStashAbility() !== "pawn_shop" || !CardState.heldCard || RuleState.isShopActive) return;
  let card = CardState.heldCard;
  let def = CardLibrary.find((d) => d.id === card.id);
  let title = def ? parseCardTextPlain(def.title, card) : card.id; // (named before the sale: a crystal card's name changes)
  let price = getPawnShopPrice(card);
  CardState.heldCard = null;
  addCash(price);
  UIState.currencyAnimStart = performance.now();
  addNotification(`${STASH_ABILITY_DEFS.pawn_shop.name}: sold "${title}" for $${price}`, "money");
  if (logIt) PlayLog.event("pawn_shop", card.id + "@$" + price);
  handleCardRemoval(card, true, true); // (a sale: "Sell this to..." effects happen; silent, as the line above says it)
}
// ---- DESTROYED CARDS: a destroyed card is gone from the run for good (RuleState.deletedMods): no card pool offers it
// again. It's not a ban: no cost, no ban slot, no ban reward. It isn't a removal either: no removal effects happen
// (handleCardRemoval isn't called, so a destroyed Investment doesn't pay). Two things destroy cards: the "Skipped cards are destroyed"
// hazard (the New Card left undecided as its table ends) and The Shredder. A destroyed card rips in half on screen, from
// where it was shown (see playCardRip; its look is in style.css).
function destroyCard(card, anchorEl) {
  if (!RuleState.deletedMods.includes(card.id)) RuleState.deletedMods.push(card.id);
  // (already ripped, before the pause that let the rip finish: see advanceStageAfterRips)
  let early = (UIState.preRippedIds || []).indexOf(card.id);
  if (early >= 0) UIState.preRippedIds.splice(early, 1);
  else playCardRip(card, anchorEl);
}
// Two copies of the card, cut along a jagged tear, laid over where it was, fall apart and fade. Called before the screen
// is redrawn, while the card is still there to measure.
function playCardRip(card, anchorEl) {
  try {
    if (!anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    anchorEl.style.visibility = "hidden"; // (the card itself goes; its two halves take its place)
    let layer = document.getElementById("rip-layer");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "rip-layer";
      document.body.appendChild(layer);
    }
    ["left", "right"].forEach((side) => {
      const half = document.createElement("div");
      half.className = "card-rip-half is-" + side;
      half.style.left = rect.left + "px";
      half.style.top = rect.top + "px";
      half.style.width = rect.width + "px";
      half.style.height = rect.height + "px";
      const cardEl = createCardDOM(card, "proposed");
      cardEl.style.setProperty("--card-w", rect.width + "px"); // (the same size it was shown at)
      cardEl.style.filter = "none";
      half.appendChild(cardEl);
      layer.appendChild(half);
      setTimeout(() => half.remove(), 1000);
    });
    AudioSys.playNoise(0.18, 0.35); // (a short tearing sound)
  } catch (err) {}
}

// The Shredder: the card in here is destroyed as its table ends (see processStageAdvancement), the same moment The
// Scale sells. Destroyed, so no removal effects (see DESTROYED CARDS): it's not a sale, a ban or a removal.
function shredCard(logIt = true) {
  if (getStashAbility() !== "shredder" || !CardState.heldCard || RuleState.isShopActive) return;
  let card = CardState.heldCard;
  let def = CardLibrary.find((d) => d.id === card.id);
  let title = def ? parseCardTextPlain(def.title, card) : card.id;
  destroyCard(card, document.querySelector("#hold-slot .mod-card"));
  CardState.heldCard = null;
  addNotification(`${STASH_ABILITY_DEFS.shredder.name}: "${title}" destroyed`);
  if (logIt) PlayLog.event("shredder", card.id);
  renderUI();
}

// The Magnet: every new card is the color of the card in here, from the table after it goes in until it comes out (the
// New Card draw in advanceStageCards, and the "choose the next card" menus). It's applied after "The next card will be a
// new color", which wins: when the Magnet's color is already in your hand, the new-color pool has none of it, so the Magnet
// leaves that pool as it is. It also does nothing when no card of its color is left to offer.
function getMagnetCategory() {
  if (getStashAbility() !== "magnet" || !CardState.heldCard) return null;
  let def = CardLibrary.find((d) => d.id === CardState.heldCard.id);
  return def ? def.category : null;
}
function filterCardsByMagnet(pool) {
  let category = getMagnetCategory();
  if (!category) return pool;
  let pulled = pool.filter((m) => m.category === category);
  return pulled.length > 0 ? pulled : pool;
}

// The Sponge: while it holds a card, the table's hazard is switched off, one hazard at a time: where a table has more
// than one, one of them, picked at random each table (see getSpongeSoakedHazard; the rails show it as "Soaked"). The
// card loses 1 duration as each table ends (soakSponge) and leaves the slot when it runs out, or as its tier's last
// table ends, whatever duration it has left (v53: a long card soaked on into the next tier). One card per tier: the
// first card that soaks up a table claims the tier (RuleState.spongeClaim), and once it leaves the slot the slot locks
// until the next tier (see isSpongeSpent), when a new card can go in. Otherwise fresh cards could keep it going all run.
function getTierIndex() {
  return getTierOf(RuleState.currentStage);
}
// The Sponge is used up for the rest of the tier once the card that claimed it has left the slot, whether it ran out,
// was taken out or was sold: the slot locks, like before Tier 3, until the next tier starts (see renderBonusSlot; "To
// bonus" isn't offered). Taking a card back out on the screen it went in on, before it has soaked up any table, is just
// an undo: nothing has claimed the tier yet.
function isSpongeSpent() {
  let claim = RuleState.spongeClaim;
  if (RuleState.isShopActive || getStashAbility() !== "sponge" || !claim || claim.tier !== getTierIndex()) return false;
  return !(CardState.heldCard && CardState.heldCard.id === claim.cardId);
}
// What the locked Sponge says (in its pocket, and in its notifications)
function getSpongeLockText() {
  // (Endless: the next tier always comes, the lap's last tier's being the next lap's first)
  return getTierIndex() >= getFinalTierIndex() && !isEndlessRun()
    ? "Locked for the rest of the run"
    : "Unlocks again next tier";
}
// The hazard The Sponge soaks up on this table, out of the hazards in effect (after the shuffle card, if it's in play):
// one at a time, so in the final tier, where a table has two, it picks one of them at random for each table (seeded
// by the table, so it stays the same all table, through a reload).
function getSpongeSoakedHazard(hazards) {
  if (!isSpongeSoaking()) return null;
  let inEffect = hazards.filter(Boolean);
  if (inEffect.length <= 1) return inEffect[0] || null;
  let localRandom = createPRNG(RuleState.runSeed + RuleState.currentStage * 3331);
  return inEffect[Math.floor(localRandom() * inEffect.length)];
}
function isSpongeSoaking() {
  if (RuleState.isShopActive || getStashAbility() !== "sponge" || !CardState.heldCard) return false;
  let claim = RuleState.spongeClaim;
  return !claim || claim.tier !== getTierIndex() || claim.cardId === CardState.heldCard.id;
}
// As a soaked table ends (after its hazards are recorded, see processStageAdvancement): 1 duration off, and the card
// leaves when it runs out, or when this is its tier's last table
function soakSponge() {
  if (!isSpongeSoaking()) return;
  let card = CardState.heldCard;
  RuleState.spongeClaim = { tier: getTierIndex(), cardId: card.id };
  card.ttl = Math.max(0, (card.ttl || 0) - 1);
  let tierOver = isTierEnd(RuleState.currentStage);
  if (card.ttl <= 0 || tierOver) {
    let def = CardLibrary.find((d) => d.id === card.id);
    CardState.heldCard = null;
    handleCardRemoval(card, false, true); // (it ran out, like any card: not destroyed)
    addNotification(
      `${STASH_ABILITY_DEFS.sponge.name}: "${def ? parseCardTextPlain(def.title, card) : card.id}" is used up` +
        (tierOver ? " as the tier ends. A new card can go in next tier." : `. ${getSpongeLockText()}.`)
    );
  }
}

// The Hourglass: the card in here loses 1 duration as each table ends (countDownHourglass; not on penalties). When it runs
// out, the player picks 1 of 2 prizes as the next table (or the shop) starts, before its New Card is drawn, so "choose the
// next card" applies straight away (see offerHourglassPrize, called from generateStage). The prizes are kept modest: a
// short card can run out quickly, and often. The two on offer come from stable rolls, so reloading shows the same two.
function countDownHourglass() {
  if (getStashAbility() !== "hourglass" || !CardState.heldCard || RuleState.isShopActive) return;
  CardState.heldCard.ttl = Math.max(0, (CardState.heldCard.ttl || 0) - 1);
}
// The Breaker: the card in here loses 1 duration as each table ends, like a hand card (trick shots don't add to it:
// they never touch the slot card). When it runs out it leaves the slot safely, like any card that runs out (its
// removal effects happen; it isn't destroyed). Only covering a lost spare shot destroys it (useInsuranceInsteadOfSpare).
function countDownBreaker() {
  if (getStashAbility() !== "insurance" || !CardState.heldCard || RuleState.isShopActive) return;
  let card = CardState.heldCard;
  card.ttl = Math.max(0, (card.ttl || 0) - 1);
  if (card.ttl > 0) return;
  let def = CardLibrary.find((d) => d.id === card.id);
  CardState.heldCard = null;
  handleCardRemoval(card, false, true); // (it ran out, like any card: not destroyed)
  addNotification(`${STASH_ABILITY_DEFS.insurance.name}: "${def ? parseCardTextPlain(def.title, card) : card.id}" ran out`);
}
function getHourglassPrizes() {
  let pool = [{ id: "cash", label: `+$${BaseConfig.HOURGLASS_PRIZE_CASH}` }];
  if (!areSparesClosed()) pool.unshift({ id: "spare", label: "+1 spare shot" }); // (see NO MORE SPARE SHOTS)
  // (not offered when it would do nothing: a card choice already on its way, or no card below the duration cap)
  if (!CardState.comboChoicePending) pool.push({ id: "card_choice", label: "Choose the next card (1 of 2)" });
  let cap = getCurrentMaxTtl();
  if (CardState.activeCards.some((m) => m.ttl < cap)) pool.push({ id: "recharge", label: "Recharge all your cards" });
  return shuffledWith(getStableRandom("hourglassPrize"), pool).slice(0, 2);
}
function applyHourglassPrize(prize) {
  if (prize === "spare") {
    RuleState.shotsRemaining += 1;
    UIState.spareShotsAnimStart = performance.now();
    addNotification("+1 spare shot", "good");
  } else if (prize === "cash") {
    addCash(BaseConfig.HOURGLASS_PRIZE_CASH);
    UIState.currencyAnimStart = performance.now();
    addNotification(`+$${BaseConfig.HOURGLASS_PRIZE_CASH}`, "money");
  } else if (prize === "card_choice") {
    CardState.comboChoicePending = true; // (the same choice a trick shot can give: see COMBO_MOD_CHOICES)
    addNotification("You'll choose the next card");
  } else if (prize === "recharge") {
    let cap = getCurrentMaxTtl();
    CardState.activeCards.forEach((m) => {
      m.ttl = Math.max(m.ttl, cap); // (never lowered: a card past the cap keeps its extra)
    });
    addNotification("All your cards recharged");
  }
}
// Returns true when a prize is being offered: onDone runs once it's been picked
function offerHourglassPrize(onDone) {
  let card = CardState.heldCard;
  if (getStashAbility() !== "hourglass" || !card || card.ttl > 0) return false;
  CardState.heldCard = null;
  handleCardRemoval(card, false, true); // (it ran out, like any card: not destroyed)
  renderUI();
  openActionMenu("hourglass", (prize) => {
    PlayLog.event("hourglass", prize);
    applyHourglassPrize(prize);
    renderUI();
    onDone();
  });
  return true;
}
function openHourglassMenu(els, onCompleteCallback) {
  const { menu, title, newModSection, list, playBtn, closeBtn } = els;
  title.innerText = STASH_ABILITY_DEFS.hourglass.name;
  closeBtn.style.display = "none";
  playBtn.parentElement.style.display = "none";
  newModSection.style.display = "block";
  newModSection.innerHTML = `<div style="color: var(--ink); font-size: 14px; text-align: center; margin-bottom: 10px;">Time's up! Pick a prize:</div>`;
  const btnContainer = document.createElement("div");
  btnContainer.style.display = "flex";
  btnContainer.style.flexDirection = "column";
  btnContainer.style.gap = "10px";
  btnContainer.style.padding = "10px";
  getHourglassPrizes().forEach((opt) => {
    const btn = document.createElement("button");
    btn.className = "action-btn";
    btn.style.padding = "12px";
    btn.style.fontSize = "16px";
    // (cash and spare shots green, card rewards blue, as on the 8 ball's menu)
    let optColor = opt.id === "spare" || opt.id === "cash" ? THEME.green : THEME.blue;
    btn.style.background = optColor;
    btn.style.color = themeTextOn(optColor);
    btn.innerText = opt.label;
    btn.onclick = () => {
      menu.style.display = "none";
      AudioSys.buttonPress();
      if (onCompleteCallback) onCompleteCallback(opt.id);
    };
    btnContainer.appendChild(btn);
  });
  list.appendChild(btnContainer);
}

// The Watering Can: as each table starts (see generateStage), every card in your hand gains 1 duration, and the card in
// here loses 1. It can take a card past the duration cap: it's watering, not a recharge. When the can's card runs dry,
// it leaves the slot. With an empty hand, nothing is watered and the can's card doesn't lose any.
function dripFaucet() {
  if (getStashAbility() !== "faucet" || !CardState.heldCard || RuleState.isShopActive) return;
  let hand = CardState.activeCards.filter((m) => !m.queuedForRemoval);
  if (hand.length === 0) return;
  let card = CardState.heldCard;
  card.ttl = Math.max(0, (card.ttl || 0) - 1);
  hand.forEach((target) => (target.ttl = (target.ttl || 0) + 1));
  UIState.pendingDrip = hand.map((target) => target.id); // (shown on the setup screen, see showFaucetDrip)
  if (card.ttl <= 0) {
    let def = CardLibrary.find((d) => d.id === card.id);
    CardState.heldCard = null;
    handleCardRemoval(card, false, true); // (it ran dry, like any card running out: not destroyed)
    addNotification(
      `${STASH_ABILITY_DEFS.faucet.name}: "${def ? parseCardTextPlain(def.title, card) : card.id}" ran dry`
    );
  }
}
// On the setup screen: a "+1" floats off the duration of each card the Watering Can watered
function showFaucetDrip() {
  let ids = [].concat(UIState.pendingDrip || []);
  UIState.pendingDrip = null;
  ids.forEach((id) => {
    let row = document.getElementById(`action-mod-item-${id}`);
    let ttl = row && row.querySelector(".setup-ttl");
    if (!ttl) return;
    let plus = document.createElement("span");
    plus.className = "combo-popup";
    plus.textContent = "+1";
    ttl.insertAdjacentElement("afterend", plus);
    setTimeout(() => plus.remove(), 4000);
  });
}

// (not a Vault card: it's in there for good, and never counts down, see THE VAULT IS FOR KEEPS)
function isVaultCard(card) {
  return !!card && card === CardState.heldCard && getStashAbility() === "vault";
}
function getScrappableCards() {
  return CardState.heldCard && !isVaultCard(CardState.heldCard)
    ? [...CardState.activeCards, CardState.heldCard]
    : [...CardState.activeCards];
}
function removeScrappedCard(mod) {
  if (mod === CardState.heldCard) CardState.heldCard = null;
  else CardState.activeCards = CardState.activeCards.filter((m) => m.id !== mod.id);
}
function handleCardRemoval(mod, isManualScrap = false, silent = false) {
  if (!silent) {
    const modDef = CardLibrary.find((m) => m.id === mod.id);
    if (modDef) {
      addNotification(
        `Card removed: '${parseCardTextPlain(modDef.title, mod)}'`, "bad"
      );
    }
  }

  RuleState.lastRemovedModId = mod.id;
  if (!RuleState.modsScrappedThisStage) RuleState.modsScrappedThisStage = [];
  RuleState.modsScrappedThisStage.push(mod.id);

  if (mod.id === "investment_mod") {
    let mult = DerivedState.getIncomeMultiplier();
    let baseVal = mod.investmentValue || BaseConfig.INVESTMENT_BASE_VALUE;
    let val = baseVal * mult;
    addCash(val);
    addNotification(`Gained $${val} from card removal`, "money");
  }

  if (mod.id === "crystal_mod" && isManualScrap) {
    if (RuleState.isCrystalGrowing) {
      let mult = DerivedState.getIncomeMultiplier();
      let val = RuleState.crystalValue * mult;
      addCash(val);
      addNotification(`Sold crystal for $${val}`, "money");

      if (val > GlobalStats.maxCrystalSold) {
        GlobalStats.maxCrystalSold = val;
        saveGlobalStats();
      }

      RuleState.isCrystalGrowing = false;
      RuleState.crystalValue = 0;
      RuleState.crystalSize = BaseConfig.CRYSTAL_MIN_SIZE;
    } else {
      RuleState.isCrystalGrowing = true;
      RuleState.crystalValue = BaseConfig.CRYSTAL_VALUE_INCREMENT;
      RuleState.crystalSize = BaseConfig.CRYSTAL_MIN_SIZE;

      if (RuleState.crystalValue > GlobalStats.maxCrystalSeen) {
        GlobalStats.maxCrystalSeen = RuleState.crystalValue;
        saveGlobalStats();
      }

      addNotification(`Crystal planted`);
    }
  }

  if (mod.id === "scrap_for_shots" && isManualScrap) {
    let amount = RuleState.bannedCards.length;
    if (areSparesClosed()) {
      addNotification("No spare shots after Lap 1: it paid nothing", "bad"); // (see NO MORE SPARE SHOTS)
    } else if (amount > 0) {
      RuleState.shotsRemaining += amount;
      UIState.spareShotsAnimStart = performance.now();
      addNotification(`Gained +${amount} spare shot(s) from selling`);
    } else {
      addNotification(`Sold for +0 shots (no bans used)`);
    }
  }

  if (mod.id === "hazard_preview" && isManualScrap) {
    let currentTier = getTierOf(Math.max(1, RuleState.currentStage));
    let targetTier = RuleState.isShopActive ? currentTier : currentTier + 1;
    let hazardName = "Unknown";

    if (isVaultModeRun() && targetTier >= 1) {
      // (Vault Mode: the next tier's hazard offers, or the final tier's hazards: see VAULT MODE'S HAZARD PICKS)
      hazardName = previewVaultHazards(currentTier, targetTier);
    } else if (RuleState.previewedNextHazard) {
      if (RuleState.previewedNextHazard === "Assorted") {
        hazardName = "Assorted, two at a time";
      } else if (RuleState.previewedNextHazard === "None") {
        hazardName = "No more hazards";
      } else {
        let hDef = HazardLibrary.find(
          (h) => h.id === RuleState.previewedNextHazard
        );
        if (hDef) hazardName = hDef.title;
      }
    } else {
      if (currentTier >= getFinalTierIndex() && !RuleState.isShopActive) {
        // Final tier: the hazard changes every table, so preview the next table's hazard (that table then uses it)
        if (RuleState.currentStage >= getFinalStage()) {
          RuleState.previewedNextHazard = "None";
          hazardName = "No more hazards";
        } else if (isLapEnd(RuleState.currentStage)) {
          // (Endless: a lap's last table. The next is a new lap's Tier 1, which has none of its own)
          hazardName = "None: a new lap starts";
        } else {
          let next = pickAssortedHazardSlots(RuleState.currentStage + 1);
          if (!next[0] && next[1]) next = [next[1], null];
          RuleState.previewedNextHazards = next; // (a banned one stays named here; it's left out when the table starts)
          RuleState.previewedNextHazard = null;
          let names = next.filter(Boolean).map(hazardTitleWithBan);
          hazardName = names.length ? names.join(" & ") : "None";
        }
      } else if (targetTier >= getFinalTierIndex()) {
        if (targetTier === getFinalTierIndex()) {
          RuleState.previewedNextHazard = "Assorted";
          hazardName = "Assorted, two at a time";
        } else {
          RuleState.previewedNextHazard = "None";
          hazardName = "No more hazards";
        }
      } else {
        let rolled = rollTierHazard(targetTier); // (the same roll the tier would make: see rollTierHazard)
        if (rolled) {
          RuleState.previewedNextHazard = rolled.id;
          if (!RuleState.runHazards.includes(rolled.id)) RuleState.runHazards.push(rolled.id);
          noteRolledHazard(rolled.id);
          hazardName = rolled.title;
        } else {
          RuleState.previewedNextHazard = "None";
          hazardName = "None";
        }
      }
    }
    addNotification(`Next hazard${hazardName.includes(" & ") ? "s" : ""}: ${hazardName}`);
  }
}

// ---- Card text fitting ----
// Long titles/descriptions get their text size trimmed a little so they fit the card. The trim is worked
// out ONCE per card text, on a hidden card at a fixed reference size, and applied to the card as the CSS
// variables --title-fit and --desc-fit. Every card size is laid out in card units, so the same trim looks
// identical in the New Card slot, the hand, the stash and the zoomed card (and on any screen size).
const CardTextFit = {
  cache: new Map(),
  measurer: null,
  // Text sizes to try (1 = normal), from "normal" down to "smallest". The title is trimmed only as much as
  // it takes to make it wrap the same way at every card size; the description is trimmed until it fits.
  titleSteps: [1, 0.98, 0.96, 0.94, 0.92, 0.9, 0.88, 0.85],
  descSteps: [1, 0.98, 0.96, 0.94, 0.92, 0.9, 0.88, 0.86, 0.84, 0.82, 0.8, 0.78, 0.76, 0.74, 0.72, 0.7]
};

function getCardMeasurer() {
  if (!CardTextFit.measurer) {
    const tpl = document.getElementById("mod-card-template");
    const el = tpl.content.querySelector(".mod-card").cloneNode(true);
    el.classList.add("cat-meta");
    // A hidden card at the reference size (115px wide), outside the layout
    el.style.cssText =
      "position:absolute; left:-9999px; top:0; visibility:hidden; pointer-events:none; --card-w:115px;";
    el.querySelector(".mod-card-badge").textContent = "DESTRUCTIVE";
    el.querySelector(".mod-ttl").textContent = "5";
    document.body.appendChild(el);
    CardTextFit.measurer = el;
  }
  return CardTextFit.measurer;
}

// Card widths (px) the text has to fit at: the smallest top-row card on a narrow phone up to the biggest hand card
const CARD_FIT_WIDTHS = [88, 91, 94, 97, 100, 103, 106, 109, 112, 115, 118];

// The widths to check: the fixed range above, plus the exact hand-card and top-row-card widths on this screen
function getCardFitWidths() {
  const hand = Math.min(window.innerWidth * 0.3, 115);
  return {
    list: [...CARD_FIT_WIDTHS, hand, hand * 0.85].sort((a, b) => a - b),
    sig: Math.round(hand * 10)
  };
}

// How many lines an element's text wraps into (counted from the real line boxes)
function countTextLines(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const tops = [];
  for (const r of range.getClientRects()) {
    if (r.width < 0.5 || r.height < 0.5) continue;
    if (!tops.some((t) => Math.abs(t - r.top) < r.height * 0.5)) tops.push(r.top);
  }
  return tops.length;
}

function computeCardTextFit(titleHtml, descHtml) {
  const normal = { title: 1, desc: 1 };
  // Don't measure before the card font has loaded (the sizes would be wrong); the game redraws once it has
  if (document.fonts && document.fonts.check && !document.fonts.check("700 11px Archivo")) return normal;
  const widths = getCardFitWidths();
  const key = widths.sig + "\u0001" + titleHtml + "\u0001" + descHtml;
  if (CardTextFit.cache.has(key)) return CardTextFit.cache.get(key);

  const el = getCardMeasurer();
  const titleEl = el.querySelector(".mod-card-title");
  const descEl = el.querySelector(".mod-card-tip");
  titleEl.innerHTML = titleHtml;
  descEl.innerHTML = descHtml;
  descEl.style.display = descHtml ? "" : "none";
  // Let the description take its natural height so we can see where its text really ends
  descEl.style.flex = "none";
  descEl.style.overflow = "visible";

  // For one pair of text sizes at one card width: does everything fit, and how many lines does each wrap into?
  const measure = (t, d, width) => {
    el.style.setProperty("--card-w", width + "px");
    el.style.setProperty("--title-fit", t);
    el.style.setProperty("--desc-fit", d);
    const cs = getComputedStyle(el);
    const innerBottom =
      el.getBoundingClientRect().bottom -
      parseFloat(cs.paddingBottom) -
      parseFloat(cs.borderBottomWidth);
    const textBottom = (descHtml ? descEl : titleEl).getBoundingClientRect().bottom;
    return {
      fits: textBottom + width * 0.01 <= innerBottom, // ~1% of the card width as a safety margin
      titleLines: countTextLines(titleEl),
      descLines: descHtml ? countTextLines(descEl) : 0
    };
  };
  const sameEverywhere = (results, field) => results.every((r) => r[field] === results[0][field]);

  // Step 1: the title keeps its normal size unless it wraps differently at different card sizes. Then take
  // the smallest trim that makes it wrap identically at every size.
  let titleFit = 1;
  for (const t of CardTextFit.titleSteps) {
    const results = widths.list.map((w) => measure(t, 1, w));
    if (sameEverywhere(results, "titleLines")) {
      titleFit = t;
      break;
    }
  }

  // Step 2: the description. Take the first size that fits at EVERY card width; if one of the next few sizes
  // down also wraps identically at every width, take that one instead.
  let fitting = null;
  let stable = null;
  let fitIndex = -1;
  CardTextFit.descSteps.forEach((d, i) => {
    if (stable || (fitIndex >= 0 && i - fitIndex > 3)) return;
    const results = widths.list.map((w) => measure(titleFit, d, w));
    if (!results.every((r) => r.fits)) return;
    if (fitting === null) {
      fitting = d;
      fitIndex = i;
    }
    if (sameEverywhere(results, "descLines")) stable = d;
  });

  descEl.style.flex = "";
  descEl.style.overflow = "";
  el.style.setProperty("--card-w", "115px");

  // Nothing fits even at the smallest description size: use it. (The zoomed card grows to show the rest.)
  const smallest = CardTextFit.descSteps[CardTextFit.descSteps.length - 1];
  const result = { title: titleFit, desc: stable ?? fitting ?? smallest };
  CardTextFit.cache.set(key, result);
  return result;
}

// If measuring ever fails (an environment without the measuring APIs, say), cards simply use the normal text size
function getCardTextFit(titleHtml, descHtml) {
  try {
    return computeCardTextFit(titleHtml, descHtml);
  } catch (err) {
    return { title: 1, desc: 1 };
  }
}

function applyCardTextFit(cardEl, titleEl, descEl) {
  const fit = getCardTextFit(
    titleEl.innerHTML,
    descEl.style.display === "none" ? "" : descEl.innerHTML
  );
  cardEl.style.setProperty("--title-fit", fit.title);
  cardEl.style.setProperty("--desc-fit", fit.desc);
}

if (typeof document !== "undefined" && document.fonts && document.fonts.addEventListener) {
  // When the card font finishes loading, redo the fitting and redraw
  document.fonts.addEventListener("loadingdone", () => {
    CardTextFit.cache.clear();
    try {
      renderUI();
    } catch (err) {}
  });
}

function createCardDOM(modState, context = "active") {
  const template = document.getElementById("mod-card-template");
  const clone = template.content.cloneNode(true);
  const cardEl = clone.querySelector(".mod-card");
  const titleEl = clone.querySelector(".mod-card-title");
  const ttlEl = clone.querySelector(".mod-ttl");
  const tipEl = clone.querySelector(".mod-card-tip");
  const badgeEl = clone.querySelector(".mod-card-badge");

  const modDef = CardLibrary.find((m) => m.id === modState.id);
  if (!modDef) return cardEl;

  let catConfig = CategoryConfig[modDef.category] || {
    class: "cat-meta",
    name: "Meta"
  };
  cardEl.classList.add(catConfig.class);
  cardEl.setAttribute("data-mod-id", modState.id);

  if (badgeEl) {
    badgeEl.innerText = catConfig.name;
  }

  let descText = modDef.title;

  titleEl.innerHTML = parseCardTextPlain(descText, modState);
  // (a spare shot card that pays nothing now: its text struck through, and a note under it. See NO MORE SPARE SHOTS.)
  const isDead = isDeadSpareCard(modState.id);
  if (isDead) {
    cardEl.classList.add("is-dead-card");
    titleEl.innerHTML = `<s>${titleEl.innerHTML}</s><span class="dead-card-note">${DEAD_SPARE_CARD_NOTE}</span>`;
  }

  if (modDef.description) {
    tipEl.innerHTML = (isDead ? DEAD_SPARE_CARD_TIP + " " : "") + parseCardTextPlain(modDef.description, modState);
  } else {
    tipEl.style.display = "none";
  }

  applyCardTextFit(cardEl, titleEl, tipEl);

  if (context === "held") {
    ttlEl.innerText = modState.ttl;
    if (getStashAbility() === "vault") {
      // (a Vault card works from the slot, so it isn't greyed out; it never counts down, so a lock shows where its
      // duration would be)
      ttlEl.innerHTML = lockIcon(THEME.white, 'width="11" height="11" aria-label="Never counts down"');
    } else if (getStashAbility() === "stash") {
      // (an Extra Seat card is a hand card in all but its seat: drawn like one, recharging banner and all)
      if (modState.isPaused) {
        cardEl.style.filter = "brightness(0.6)";
        let banner = document.createElement("div");
        banner.className = "mod-status-banner banner-recharging";
        banner.innerText = "RECHARGING";
        cardEl.appendChild(banner);
      }
    } else {
      // (any other slot card does nothing while it's in there. A Pawn shop card shows what it will sell for where its
      // duration would be.)
      if (getStashAbility() === "pawn_shop") ttlEl.innerText = "$" + getPawnShopPrice(modState);
      cardEl.style.filter = "brightness(0.45) grayscale(0.85)";
    }
  } else if (context === "proposed") {
    ttlEl.innerText = modState.ttl;
  } else {
    if (modState.queuedForRemoval) {
      ttlEl.innerText = "X";
      cardEl.style.filter = "brightness(0.5) grayscale(0.8)";
    } else {
      ttlEl.innerText = modState.ttl;
      if (modState.isPaused) {
        cardEl.style.filter = "brightness(0.6)";

        let banner = document.createElement("div");
        banner.className = "mod-status-banner banner-recharging";
        banner.innerText = "RECHARGING";
        cardEl.appendChild(banner);
      }
    }
  }

  return cardEl;
}

// ---- Card text: fills in a card's placeholders ({FILTER_TARGET}, $X, [crystal_action]...) from its state. Colour
// words come out wrapped in [brackets]; the two functions below turn those into coloured text or plain words.
function fillCardTextPlaceholders(desc, modObj = null) {
  if (!desc) return "";
  let text = desc.replace(/\{HAND_SIZE\}/g, String(getHandSize()));
  let mult = DerivedState.getIncomeMultiplier();

  let investVal =
    (modObj && modObj.investmentValue
      ? modObj.investmentValue
      : BaseConfig.INVESTMENT_BASE_VALUE) * mult;

  let baseBanVal =
    modObj && modObj.banValue
      ? modObj.banValue
      : RuleState.banForMoneyGlobalValue;

  // (modObj.banPaid: the amount a banned copy actually paid, for the banned-cards list)
  let banVal =
    modObj && modObj.banPaid !== undefined ? modObj.banPaid : baseBanVal * mult;
  let banNext = Math.min(getCashCap(), baseBanVal * 2); // (the same doubling as onNewCardSkipped)

  let currentTier = getTierOf(Math.max(1, RuleState.currentStage));
  let uncompletedTiers = getTiersLeft(currentTier); // (Vault Mode has 3 tiers: see RUN RULES)

  text = text.replace(
    "Sell a card for $X",
    `Sell a card for $${DerivedState.getScrapReward(false)}`
  );
  text = text.replace(
    "Gain X spare shot(s)",
    `Gain ${RuleState.bannedCards.length} spare shot(s)`
  );
  text = text.replace("X bullet(s) spawn", `${RuleState.bannedCards.length} bullet(s) spawn`);
  text = text.replace(
    "white hits red, earn $X",
    `white hits red, earn $${RuleState.bannedCards.length * mult}`
  );
  text = text.replace("Gain $X", `Gain $${investVal}`);
  text = text.replace("[ban_val]", banVal);
  text = text.replace("[ban_next]", banNext);
  text = text.replace("[uncompleted_tiers]", uncompletedTiers);

  if (text.includes("[crystal_action]")) {
    if (RuleState.isCrystalGrowing) {
      text = text.replace(
        "[crystal_action]",
        `sell your crystal for $${RuleState.crystalValue * mult}`
      );
    } else {
      text = text.replace("[crystal_action]", "grow a crystal");
    }
  }

  if (text.includes("{FILTER_TARGET}")) {
    const colorMap = {
      meta: "red",
      utility: "yellow",
      money: "green",
      anti_blue: "blue",
      random: "random"
    };
    let targetCat =
      modObj && modObj.targetCategory ? modObj.targetCategory : "random";
    text = text.replace("{FILTER_TARGET}", `[${colorMap[targetCat]}]`);
  }
  return text;
}

// The words a spare shot card gets once it pays nothing (see NO MORE SPARE SHOTS): a note under its struck-through
// title, and a line before its description
const DEAD_SPARE_CARD_NOTE = "No spares after Lap 1";
const DEAD_SPARE_CARD_NOTE_WEIGHT = 500; // (the shop's cards draw it in this weight: .dead-card-note in style.css matches)
const DEAD_SPARE_CARD_TIP = "No spare shots after Lap 1: this card pays nothing now.";
// Whether this text is a spare shot card's title or description, at a time it pays nothing (modObj: the card, when the
// caller has it; a menu showing a card by its title alone is matched by the title)
function getDeadSpareCardTextKind(desc, modObj) {
  if (!areSparesClosed() || !desc) return null;
  for (const id of SPARE_SHOT_CARDS) {
    if (modObj && modObj.id && modObj.id !== id) continue;
    let def = CardLibrary.find((d) => d.id === id);
    if (!def) continue;
    if (desc === def.title) return "title";
    if (desc === def.description) return "tip";
  }
  return null;
}
// Card text as HTML, with [colour] words in their category's colour (card faces, menus)
function parseCardTextHTML(desc, modObj = null) {
  let html = parseCardTextColorsHTML(desc, modObj);
  let dead = getDeadSpareCardTextKind(desc, modObj);
  if (dead === "title") return `<s>${html}</s><span class="dead-card-note">${DEAD_SPARE_CARD_NOTE}</span>`;
  if (dead === "tip") return `${DEAD_SPARE_CARD_TIP} ${html}`;
  return html;
}
function parseCardTextColorsHTML(desc, modObj = null) {
  let text = fillCardTextPlaceholders(desc, modObj);
  return text.replace(/\[(.*?)\]/g, (match, innerText) => {
    let lower = innerText.toLowerCase().replace("-", "_");
    let catClass = "cat-meta";

    if (lower === "red") catClass = CategoryConfig.meta.class;
    else if (lower === "yellow") catClass = CategoryConfig.utility.class;
    else if (lower === "green") catClass = CategoryConfig.money.class;
    else if (lower === "blue") catClass = CategoryConfig.anti_blue.class;
    else if (lower === "random" || lower === "white")
      catClass = CategoryConfig.ban_me.class;
    else if (CategoryConfig[lower]) catClass = CategoryConfig[lower].class;

    return `<span class="${catClass}">${innerText}</span>`;
  });
}

// Card text as plain words (notifications, logs)
function parseCardTextPlain(desc, modObj = null) {
  return fillCardTextPlaceholders(desc, modObj).replace(/\[(.*?)\]/g, "$1");
}

let parsedStats = safeParse("billiards_global_stats", {});

const GlobalStats = {
  runsCompleted: parsedStats.runsCompleted || 0,
  runsWon: parsedStats.runsWon || 0,
  runsLost: parsedStats.runsLost || 0,
  totalRunTimeMs: parsedStats.totalRunTimeMs || 0,
  winningRunTimeMs: parsedStats.winningRunTimeMs || 0,
  globalModPicks: parsedStats.globalModPicks || {},
  winningModTicks: parsedStats.winningModTicks || {},
  maxSpareShots: parsedStats.maxSpareShots || 0,
  bestStageReached: parsedStats.bestStageReached || 0,
  bestStageSpares: parsedStats.bestStageSpares || 0,
  highScore: parsedStats.highScore || 0,
  triviaAttempts: parsedStats.triviaAttempts || 0,
  triviaCorrect: parsedStats.triviaCorrect || 0,
  montyAttempts: parsedStats.montyAttempts || 0,
  montyCorrect: parsedStats.montyCorrect || 0,
  montySwitches: parsedStats.montySwitches || 0,
  montySwitchWins: parsedStats.montySwitchWins || 0,
  maxBluesDestroyedOneTable: parsedStats.maxBluesDestroyedOneTable || 0,
  maxCurrencyEarnedOneRun: parsedStats.maxCurrencyEarnedOneRun || 0,
  maxCrystalSold: parsedStats.maxCrystalSold || 0,
  maxCrystalSeen: parsedStats.maxCrystalSeen || 0,
  // ---- Per mode (see GAME MODES). Every win before game modes was a Classic win, so Classic's best starts from the
  // old high score. highScore stays the best of any mode.
  classicBest: parsedStats.classicBest !== undefined ? parsedStats.classicBest : parsedStats.highScore || 0,
  // (card id: the best final score of a won Vault Mode run with it. Only scores from runs of today's length count: the
  // 50-table Vault Mode runs of v29 were cleared when it became 30 tables, see vaultRunLength)
  vaultBest: parsedStats.vaultRunLength === VAULT_MODE_FINAL_STAGE ? parsedStats.vaultBest || {} : {},
  vaultRunLength: VAULT_MODE_FINAL_STAGE,
  vaultLastCard: parsedStats.vaultLastCard || null, // (the card last picked for a Vault Mode run: the picker opens on it)
  endlessBest: parsedStats.endlessBest || 0, // (the furthest table reached in Endless, saved as it's dealt: see ENDLESS)
  endlessBestLap: parsedStats.endlessBestLap || 0, // (the lap that table was in)
  endlessRuns: parsedStats.endlessRuns || 0 // (Endless runs played: not counted in runsCompleted, they can't be won)
};

// (guarded: several callers are half-way through something, a purchase in the shop or a physics step, and a full or
// blocked storage must only lose the lifetime stats' latest change, never stop what they were doing)
function saveGlobalStats() {
  try {
    localStorage.setItem("billiards_global_stats", JSON.stringify(GlobalStats));
  } catch (err) {
    console.error("Failed to save lifetime stats", err);
  }
}

function recordRunEnd(isWin) {
  PlayLog.endRun(isWin);
  if (isEndlessRun()) return recordEndlessRunEnd();
  GlobalStats.runsCompleted++;

  if (RuleState.currencyEarnedThisRun > GlobalStats.maxCurrencyEarnedOneRun) {
    GlobalStats.maxCurrencyEarnedOneRun = RuleState.currencyEarnedThisRun;
  }

  if (RuleState.currentStage > GlobalStats.bestStageReached) {
    GlobalStats.bestStageReached = RuleState.currentStage;
    GlobalStats.bestStageSpares = RuleState.shotsRemaining;
  } else if (
    RuleState.currentStage === GlobalStats.bestStageReached &&
    RuleState.shotsRemaining > GlobalStats.bestStageSpares
  ) {
    GlobalStats.bestStageSpares = RuleState.shotsRemaining;
  }

  if (!isWin) {
    let totalShots = RuleState.shots + RuleState.currentStageShots;
    let tablesPlayed = RuleState.currentStage;
    let finalRatio = tablesPlayed > 0 ? totalShots / tablesPlayed : 0;
    if (!RuleState.tierRatioHistory.some((h) => h.label === "End")) {
      RuleState.tierRatioHistory.push({
        label: "End",
        table: RuleState.currentStage,
        ratio: finalRatio,
        spares: Math.max(0, RuleState.shotsRemaining), // (the run ends at -1: the graph shows it out of spares, 0)
        money: RuleState.blueCurrency
      });
    }
  }

  if (isWin) {
    GlobalStats.runsWon++;
    GlobalStats.winningRunTimeMs += getRunPlayMs();
    GlobalStats.maxSpareShots = Math.max(
      GlobalStats.maxSpareShots,
      RuleState.shotsRemaining
    );

    if (RuleState.finalScore > GlobalStats.highScore) {
      GlobalStats.highScore = RuleState.finalScore;
    }
    // (each mode's best: Classic's, or the Vault Mode card's, see GAME MODES)
    if (isVaultModeRun()) {
      let card = RuleState.vaultModeCard;
      if (card) GlobalStats.vaultBest[card] = Math.max(GlobalStats.vaultBest[card] || 0, RuleState.finalScore);
    } else {
      GlobalStats.classicBest = Math.max(GlobalStats.classicBest || 0, RuleState.finalScore);
    }

    for (let modId in RuleState.currentRunModTicks) {
      GlobalStats.winningModTicks[modId] =
        (GlobalStats.winningModTicks[modId] || 0) +
        RuleState.currentRunModTicks[modId];
    }
  } else {
    GlobalStats.runsLost++;
  }
  GlobalStats.totalRunTimeMs += getRunPlayMs();
  saveGlobalStats();
}
// An Endless run's end (see ENDLESS): it can't be won, so it's counted on its own, not in the runs, wins and losses of
// the other modes (and their furthest table). Its best was saved table by table (see noteEndlessTableReached).
function recordEndlessRunEnd() {
  GlobalStats.endlessRuns = (GlobalStats.endlessRuns || 0) + 1;
  if (RuleState.currentStage > (GlobalStats.endlessBest || 0)) {
    GlobalStats.endlessBest = RuleState.currentStage;
    GlobalStats.endlessBestLap = getLapOfTable(RuleState.currentStage);
  }
  if (RuleState.currencyEarnedThisRun > GlobalStats.maxCurrencyEarnedOneRun) {
    GlobalStats.maxCurrencyEarnedOneRun = RuleState.currencyEarnedThisRun;
  }
  if (!RuleState.tierRatioHistory.some((h) => h.label === "End")) {
    let tables = getTablesPlayed(RuleState.currentStage);
    RuleState.tierRatioHistory.push({
      label: "End",
      table: RuleState.currentStage,
      ratio: tables > 0 ? (RuleState.shots + RuleState.currentStageShots) / tables : 0,
      spares: Math.max(0, RuleState.shotsRemaining), // (the run ends at -1: the graph shows it out of spares, 0)
      money: RuleState.blueCurrency
    });
  }
  // (a run that kept going after a Classic win had its time up to then counted with the win: see KEEP GOING)
  GlobalStats.totalRunTimeMs += Math.max(0, getRunPlayMs() - (RuleState.endlessFromClassic ? RuleState.keepGoingPlayMs || 0 : 0));
  saveGlobalStats();
}
// The table a run starts on: 1, or Lap 2's first for Endless from the menu (see ENDLESS_START)
function getRunFirstTable() {
  return isEndlessRun() && !RuleState.endlessFromClassic ? ENDLESS_START.table : 1;
}
// The tables a run has played up to this one (Endless from the menu starts at Lap 2: the tables before it weren't
// played, see ENDLESS_START), for its shots per table
function getTablesPlayed(stage) {
  return Math.max(0, stage - (getRunFirstTable() - 1));
}

// Runs saved before tier picks existed keep their old rules: 5 hand slots and a duration cap that rises by itself each
// tier ("legacy"). Every new run uses tier picks ("picks").
const SAVED_PROGRESSION =
  SaveStore.get("billiards_progression") ||
  (SaveStore.get("billiards_saved_state_exists") === "true" ? "legacy" : "picks");
// (The run's seed is saved the moment a run begins, not only with the first table, so reopening the game on a new
// run's first screens, the Tier 1 pick and the first New Card, keeps the same seed and the same offers: no rerolling
// them by reloading, see getStableRandom. startRun saves it.)

// ---- The PhysicsState fields that cards and hazards change each table, at their defaults. The one list of them: PhysicsState
// starts with these, and resetTransientState puts them all back before a table's cards are applied, so a card's effect
// never outlasts the card. (A function, so every table gets fresh lists.)
function physicsEffectDefaults() {
  return {
    powerMultiplier: BaseConfig.POWER_MULTIPLIER,
    ballDensityMultiplier: 1.0,
    ballRestitution: 0.99,
    ballFrictionAir: 0.012,
    pocketScaleMultiplier: 1.0,
    holeScaleMultiplier: 1.0, // (blue holes: only "Pockets are larger" grows them, see holeRadius)
    isSticky: false,
    isStickyWalls: false,
    isBlackHole: false,
    isFrictionless: false,
    isRepulsive: false,
    isExplosive: false,
    isBlueWalls: false,
    isBlueHoles: false,
    isHungryPockets: false,
    isRedMissiles: false,
    isHalfBlues: false,
    isHoldStopAll: false,
    isFireWhite: false,
    isImpactBrake: false,
    isWallsFire: false,
    isEarthquakeWalls: false,
    isWallMissile: false,
    isAbsorbBlues: false,
    isBlueDeathBullets: false,
    earthquakeTriggeredThisShot: false,
    dyingBalls: [],
    shockwaves: [],
    missiles: [],
    missilesInitialized: false,
    impactLog: [],
    bluesPocketedThisShot: 0,
    zoomScale: BaseConfig.BASE_ZOOM,
    shotInFlight: false,
    isRedClothesline: false,
    isWhiteRedTether: false,
    clotheslineAnchor: null,
    lastLightningTime: 0,
    isPocketMissiles: false,
    pocketMissileQueue: [],
    pocketMissileZones: [],
    pocketMissileTick: 0,
    isChainLightning: false,
    chainLightningQueue: [],
    isBulletBounceBonus: false,
    isWallBullets: false,
    isAnyBallWallTrigger: false,
    isPocketSpray: false,
    isWallPocketLightning: false,
    isShotgunCue: false,
    isBulletFireTrails: false,
    isBlueFireZones: false,
    isBanBullets: false
  };
}

// ---- The RuleState fields that cards and hazards change each table, at their defaults. The one list of them: RuleState
// starts with these, and resetTransientState puts them all back before a table's cards are applied, so a card's effect
// never outlasts the card. (A function, so every table gets fresh lists.)
function ruleEffectDefaults() {
  return {
    canResurrectWhite: false,
    isWhiteIgnore: false,
    isBlueIgnore: false,
    isBlueMega: false,
    isDoubleBlues: false,
    isThickAim: false,
    isRedHintsActive: false,
    canShootMoving: false,
    isAltWinBlue: false,
    ghostRoles: [],
    playerRoles: ["white"],
    targetRoles: ["red"],
    targetDestroyedByExplosion: false,
    explosionWinPosition: null,
    explosionWinBody: null,
    globalSizeClassOffset: 0,
    isSplitCue: false,
    isWallsSplit: false,
    isTriviaActive: false,
    isMontyHallActive: false,
    montyHallTriggered: false,
    isTurretWhite: false,
    isDucks: false,
    isShowInfoActive: false,
    isWhiteCenter: false,
    isHazardShuffled: false,
    shuffledHazardId: null,
    isBanBountyActive: false,
    isTableMines: false,
    isBallInHand: false,
    isInterestActive: false,
    isConsolationActive: false,
    isWallCashActive: false,
    isBlueBountyActive: false
  
  };
}
const RuleState = {
  ...ruleEffectDefaults(), // (the fields cards and hazards change each table: see ruleEffectDefaults)
  // ---- (Set during play; declared here so it's clear they exist and what they start as)
  bankedCurrency: 0, // cash earned on this table, paid out when it's won (lost on a penalty)
  stageBluesDestroyed: 0,
  // Spare shots lost on this table, given back when it's put back to its start with its spares (see
  // refundSparesLostThisTable). Saved with the table.
  sparesLostThisTable: parseInt(SaveStore.get("billiards_spares_lost_table"), 10) || 0,
  modsScrappedThisStage: [],
  lastRemovedModId: null,
  replaceUsedThisStage: false,
  banBountyClaimedThisStage: false,
  hazardShuffledAnnouncedThisStage: false,
  montyHallSwitched: false,
  lastCuePos: null, // where the white / red last started (the next table keeps its own one away from there)
  lastRedPos: null,
  startDeal: null, // this table's starting layout, for a ban's re-deal (see redealAfterBan)
  startDealStage: null,
  startScorchNodes: null,
  currentStage: parseInt(SaveStore.get("billiards_stage"), 10) || 1,
  shots: parseInt(SaveStore.get("billiards_strokes"), 10) || 0,
  shotsRemaining:
    SaveStore.get("billiards_shots_remaining") !== null
      ? parseInt(SaveStore.get("billiards_shots_remaining"), 10)
      : getStartingShots(SaveStore.get("billiards_run_mode")),
  runEnded: SaveStore.get("billiards_run_ended") === "true",
  runWon: SaveStore.get("billiards_run_won") === "true",
  // (the time actually played, see RUN TIME; a run saved before this was counted starts from the old estimate)
  runPlayMs:
    SaveStore.get("billiards_play_time") !== null && SaveStore.get("billiards_play_time") !== undefined
      ? parseInt(SaveStore.get("billiards_play_time"), 10) || 0
      : Math.max(0, Date.now() - parseInt(SaveStore.get("billiards_start_time") || Date.now().toString(), 10)),
  runSeed:
    parseInt(SaveStore.get("billiards_run_seed"), 10) ||
    Math.floor(Math.random() * 9999999),
  modUsageTracker: safeParse("billiards_mod_usage", {}),
  currentRunModTicks: safeParse("billiards_run_mod_ticks", {}),
  tierRatioHistory: safeParse("billiards_tier_ratio_history", []),

  totalBluesSunk: parseInt(SaveStore.get("billiards_blues"), 10) || 0,
  blueCurrency: (() => {
    let savedCurrency = parseInt(SaveStore.get("billiards_currency"), 10);
    return isNaN(savedCurrency) ? BaseConfig.STARTING_CURRENCY : savedCurrency;
  })(),
  currencyEarnedThisRun:
    parseInt(SaveStore.get("billiards_currency_earned"), 10) || 0,
  currentNoScratchStreak:
    parseInt(SaveStore.get("billiards_no_scratch_cur"), 10) || 0,
  longestNoScratchStreak:
    parseInt(SaveStore.get("billiards_no_scratch_max"), 10) || 0,
  currentHoleInOneStreak:
    parseInt(SaveStore.get("billiards_hio_cur"), 10) || 0,
  longestHoleInOneStreak:
    parseInt(SaveStore.get("billiards_hio_max"), 10) || 0,
  triviaCorrectTotal:
    parseInt(SaveStore.get("billiards_trivia_correct"), 10) || 0,
  triviaWrongTotal:
    parseInt(SaveStore.get("billiards_trivia_wrong"), 10) || 0,
  bannedCards: safeParse("billiards_banned_cards", []),
  // Destroyed cards (see DESTROYED CARDS): skipped New Cards under the "Skipped cards are destroyed" hazard, and the
  // cards The Shredder destroyed. Like banned cards, they are GONE:
  // no card pool may ever offer them again (New Card draws, choose-a-card menus, the shop, the 8 ball's reward, the
  // card-shuffle hazard, "replace your hand"...). "Skipped" means ONLY the New Card left undecided when the table
  // ends (the "Skip & destroy" button); the cards you don't pick from a choose-a-card menu are not skipped.
  deletedMods: safeParse("billiards_deleted_mods", []),

  runHazards: safeParse("billiards_run_hazards", []),
  bannedHazards: safeParse("billiards_banned_hazards", []),
  // Every hazard rolled this run, in order, banned ones included (bans don't take them off this list). The final tier
  // draws from it, so each of its slots keeps its hazard after a ban and shows as "(banned)". (Older saves: rebuilt
  // from the run's hazards plus the banned ones.)
  rolledHazards: safeParse("billiards_rolled_hazards", null),
  // This table's holes ("Blue balls become holes"): [{ x, y, radius, isSquare }]. Made when the table is dealt, kept
  // for the rest of the table (resets included), saved with the table. See BLUE HOLES.
  tableHoles: safeParse("billiards_table_holes", []),
  // Hazards whose slot on this table is empty because they're banned, shown as "Hazard: <name> (banned)": for the rest
  // of the tier in tiers 2-4, per table in the final tier
  bannedHazardSlots: safeParse("billiards_banned_hazard_slots", []),
  tableHazards: loadTableHazards(), // (the table's hazard slots: see THE TABLE'S HAZARDS)
  previewedNextHazards: safeParse("billiards_preview_hazards", null),
  // (Vault Mode: the hazards this tier's screen offers to pick from. Not saved: rolled again the same, see
  // getVaultHazardOffers)
  vaultHazardOffers: [],
  hazardShuffle: safeParse("billiards_hazard_shuffle", null),
  previewedNextHazard: SaveStore.get("billiards_preview_hazard") || null,
  eightBallTableForTier: SaveStore.get("billiards_eight_ball_table")
    ? parseInt(SaveStore.get("billiards_eight_ball_table"), 10)
    : null,

  currentStageShots:
    parseInt(SaveStore.get("billiards_stage_shots"), 10) || 0,
  // ---- COLOR vs ROLE (read before checking a ball's color). A ball's label ("white", "red", "blue", "black") is its
  // BODY COLOR; its ROLE is what it does on this table: the cue (playerRoles), a target (targetRoles), or a penalty
  // ball (penaltyRoles). Cards like "Red ball acts as cue" and "Blue balls also act as target balls" move roles between
  // colors, so: when a rule or a card's text talks about the cue / a target / a penalty ball, check the role lists
  // (as wall cards, ball in hand, lightning, heavy balls and repulsion do); only when it names a COLOR ("White ball is
  // a turret", "Red ball is tied to a clothesline", "a red ball must touch a white ball") check b.label. On screen,
  // roles are the marks inside the balls (see drawRoleMark), never their color.
  penaltyRoles: ["blue"],
  trickShotRewardedThisStage: false,
  trickShotReasons: [], // (what made the winning shot a trick shot, named under the HUD's trick badge: see TRICK SHOT NAMES)
  winType: null,
  currentTip: null,

  isShopActive: SaveStore.get("billiards_shop_active") === "true",
  isShopNext: SaveStore.get("billiards_shop_next") === "true",
  hasLostSpareThisRun:
    SaveStore.get("billiards_lost_spare") !== null
      ? SaveStore.get("billiards_lost_spare") === "true"
      : (SaveStore.get("billiards_shots_remaining") !== null
          ? parseInt(SaveStore.get("billiards_shots_remaining"), 10)
          : getStartingShots(SaveStore.get("billiards_run_mode"))) < getStartingShots(SaveStore.get("billiards_run_mode")),

  scrapUsedThisStage: false,
  freeShotUsedThisStage:
    SaveStore.get("billiards_free_shot_used") === "true",
  shufflesRemaining: (() => {
    let savedShuffles = parseInt(
      SaveStore.get("billiards_shuffles_left"),
      10
    );
    return isNaN(savedShuffles) ? 2 : savedShuffles;
  })(),
  hasTakenFirstShotThisStage:
    SaveStore.get("billiards_first_shot_taken") === "true",
  // (Ban bullets card: they've come out on this attempt at the table, see spawnBanBullets)
  banBulletsFired: SaveStore.get("billiards_ban_bullets_fired") === "true",
  progression: SAVED_PROGRESSION,
  handSize:
    parseInt(SaveStore.get("billiards_hand_size"), 10) ||
    (SAVED_PROGRESSION === "legacy" ? 5 : 3),
  durationCap: parseInt(SaveStore.get("billiards_duration_cap"), 10) || 5,
  // The run's game mode, "classic" or "vault", and Vault Mode's card (see GAME MODES). Runs from before game modes are
  // Classic.
  runMode: SaveStore.get("billiards_run_mode") || "classic",
  vaultModeCard: SaveStore.get("billiards_vault_card") || null,
  // ("none": the slot is still locked, see STASH ABILITIES. Runs from before tier picks have the old, unlocked Stash.)
  stashAbility:
    SaveStore.get("billiards_stash_ability") || (SAVED_PROGRESSION === "legacy" ? "stash" : "none"),
  // The tier rewards left in the bag, a copy per entry (null: a full bag). See THE TIER REWARD BAG.
  tierOfferBag: safeParse("billiards_tier_offer_bag", null),
  // The Sponge's claim on a tier: { tier, cardId } of the card that first soaked up a table this tier (see isSpongeSoaking)
  spongeClaim: safeParse("billiards_sponge_claim", null),
  // ---- Endless (see ENDLESS): the lap perks picked so far (an id per pick), whether a drawback disabled the bonus slot
  // (v40-v49 had drawbacks: a run from then can still have it), where this lap's hazards start in rolledHazards, the lap start whose hand has been emptied, the
  // Endless best from before the run (the left rail's "Best"), and what cost the last spare shot (the end screen's)
  lapPerks: safeParse("billiards_lap_perks", []),
  bonusSlotDisabled: SaveStore.get("billiards_bonus_disabled") === "true",
  lapHazardStart: parseInt(SaveStore.get("billiards_lap_hazard_start"), 10) || 0,
  lapStartedAt: parseInt(SaveStore.get("billiards_lap_started"), 10) || 0,
  endlessBestAtStart: parseInt(SaveStore.get("billiards_endless_best_start"), 10) || 0,
  lastSpareLoss: safeParse("billiards_last_spare_loss", null),
  pendingSpareCause: null, // (what the spare shot about to be lost goes on, set just before: see onSpareShotLost)
  // A won Classic run carried on with "Keep going" (its Lap 1 was that Classic run), and the play time it had when it
  // did, already counted in the lifetime stats (see keepGoingIntoEndless)
  endlessFromClassic: SaveStore.get("billiards_endless_from_classic") === "true",
  keepGoingPlayMs: parseInt(SaveStore.get("billiards_keep_going_ms"), 10) || 0,
  // Endless: this tier's extra hazards, on every table of it (see EXTRA HAZARDS)
  tierExtraHazards: safeParse("billiards_tier_extra_hazards", []),
  // Locked pockets: they're open on this attempt at the table (its first shot is over, see the hazard)
  pocketsUnlocked: SaveStore.get("billiards_pockets_unlocked") === "true",
  // Ball in hand card: the cue ball has been placed on one of the spots this table (see isCuePlacementPending)
  cueBallPlacedThisStage: SaveStore.get("billiards_cue_placed") === "true",
  pauseUsedThisStage: false,

  isCrystalGrowing:
    SaveStore.get("billiards_crystal_growing") === "true",
  crystalValue:
    parseInt(SaveStore.get("billiards_crystal_value"), 10) || 0,
  crystalSize:
    parseInt(SaveStore.get("billiards_crystal_size"), 10) ||
    BaseConfig.CRYSTAL_MIN_SIZE,

  banForMoneyGlobalValue:
    parseInt(SaveStore.get("billiards_ban_money_val"), 10) ||
    BaseConfig.BAN_FOR_MONEY_BASE_VALUE,
  // What "Ban this to gain $X" paid out when it was banned, shown in the banned-cards list (by card id)
  bannedCardValues: safeParse("billiards_banned_card_values", {}),

  redIsCueConsumed:
    SaveStore.get("billiards_red_is_cue_consumed") === "true",

  lastActiveHazardId: SaveStore.get("billiards_last_hazard") || null,
  lastActiveHazardIds: safeParse("billiards_last_hazards", null),

  finalScore: parseInt(SaveStore.get("billiards_final_score"), 10) || 0,
  calledPocket: safeParse("billiards_called_pocket", null),
  callShotConsumedThisStage:
    SaveStore.get("billiards_call_shot_consumed") === "true",
  slotTaxAppliedThisStage: false,
  currentTrivia: safeParse("billiards_current_trivia", null),
  carriedScorchNodes: safeParse("billiards_carried_scorch", []),
  // (a new run's colour is rolled just below, from the run's seed: see rollColorTaxColor)
  colorTaxHazardColor: SaveStore.get("billiards_color_tax") || null,
  extraBanSlots:
    parseInt(SaveStore.get("billiards_extra_ban_slots"), 10) || 0,
  pendingMissBlues: 0
};
// ---- The "Must have a <colour> card or cash is halved" hazard's colour: one of every card colour, white (Ban Me)
// included, rolled once per run from the run's seed, so it's the same however often the game is reopened. The one place
// it's picked: the first run on a device and every run after a reset use the same colours (the first run used to leave
// white out).
const COLOR_TAX_COLORS = ["red", "yellow", "green", "blue", "white"];
function rollColorTaxColor(seed) {
  let random = createPRNG(seed + 5557);
  return COLOR_TAX_COLORS[Math.floor(random() * COLOR_TAX_COLORS.length)];
}
if (!RuleState.colorTaxHazardColor) RuleState.colorTaxHazardColor = rollColorTaxColor(RuleState.runSeed);

const UIState = {
  triviaBox: null, // (where the trivia question's box went, and for what: see getTriviaBoxY)
  // ---- (Set during play; declared here so it's clear they exist and what they start as)
  isMainMenu: false, // the main menu's table is up (see THE MAIN MENU): no run is in progress
  isPostWinPlayout: false,
  isFastForwarding: false,
  endGameAnimStart: null,
  ballInHandSpots: null,
  brakeFlashes: [],
  flashAlpha: 0,
  shakeEndTime: 0,
  currentBorderColor: null,
  darkBorderColor: null,
  isBorderDarkened: false,
  isDragging: false,
  dragStart: { x: 0, y: 0 },
  dragCurrent: { x: 0, y: 0 },
  dragHistory: [],
  smoothedDragPos: { x: 0, y: 0 },
  isPointerDown: false,
  hasStarted: false,
  isTableFrozen: true,
  isTransitioning: false,
  isCallingShot: false,
  winRings: [], // the bands rippling out of a won table's pocket (see WIN RINGS)
  firePool: Array.from({ length: 1000 }, () => ({
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    life: 0,
    scale: 0,
    decay: 0.03
  })),
  scorchNodes: [],
  notifications: [],
  lastSaveShownAt: 0, // when a save last went through (the save icon: see drawSaveIndicator)
  engagedMovingShot: false,
  poppingModId: null,
  isShufflingTtl: false,
  shuffleIntervalId: null,
  wasTableMoving: false,
  spareShotsAnimStart: 0,
  currencyAnimStart: 0,
  currencyFlyers: [],
  lightningFlashes: [],
  lightningScorches: [],
  pendingProgressionCallback: null,
  isPenaltyPending: false, // a penalty's 2.5s pause before the table resets (nothing is saved meanwhile)
  isEightBallRewardOpen: false, // the 8 ball's reward menu is open (the table is already won; see offerEightBallRewardIfWon)
  cardsChangedAfterWin: false, // the 8 ball's reward changed the hand: refresh card effects once the playout settles
  newCardSkippedBeforeReload: false, // a won table's New Card was skipped before the game closed (don't ask again)
  lastInputTime: 0, // the last touch or key press (see RUN TIME)
  tableTextBottom: 0, // where the table's hazard lines end this frame (see drawOverlayText)
  isDrawingDarkTable: false, // drawing the table under "blue balls are invisible in the dark" (see captureLitScene)
  frameScale: 1, // how many 60Hz frames the current screen frame stands for (see draw)
  lastDrawTime: 0,
  endScreenShownAt: 0, // when the end-of-run screen first appeared (its buttons wait a moment, see END SCREEN BUTTONS)
  endScreenButtons: null, // (the end screen's buttons where they were last drawn, for taps)
  isAnimatingMods: false,
  isRipPausing: false, // moving on waits for a destroyed card's rip to finish (see advanceStageAfterRips)
  preRippedIds: [], // (the cards that ripped during that wait, so destroying them doesn't rip them again: see destroyCard)
  pendingSlotSpin: null, // the slot machine's change this table, shown as a spin on the setup screen (see spinSlotMachine)
  pendingDrip: null, // the Watering Can's cards this table, shown on the setup screen (see dripFaucet)
  setupShuffles: 0, // shuffles still running in the setup box; Play waits for them (see setupShuffleStarted)
  setupStampSoundTimer: null, // (the setup box's stamp and shake, see playSetupStamp)
  setupShakeTimer: null
};

const PhysicsState = {
  ...physicsEffectDefaults(), // (the fields cards and hazards change each table: see physicsEffectDefaults)
  // ---- (Set during play; declared here so it's clear they exist and what they start as)
  shotOrigin: null,
  targetsSunkThisShot: 0,
  movingReshotsUsed: 0, // shots taken this shot while the table was still moving (see canTakeShot)
  bluesDestroyedAtWin: 0,
  multiBallPocket: null,
  cachedMontyEvents: null,
  isTargetUnlocked: false,
  lastMissileTriggerTime: 0,
  closedPocketWalls: [], // the barrier walls of pockets closed to every ball (see CLOSED POCKETS: BARRIERS)
  tableSizeOffset: undefined, // (undefined until a table has been dealt: see syncBallSizesToCards)
  initialTableSnapshot: [],
  balls: [],
  walls: [],
  constraints: [],
  activePockets: [],
  tableColor: BaseConfig.TABLE_COLOR,
  shotFrames: 0,
};


const CardState = {
  pendingMutation: null, // the card-shuffle hazard's pending change, shown on the table setup screen
  activeCards: safeParse("billiards_active_mods", []),
  pendingCards: safeParse("billiards_pending_mods", []),
  proposedCard: safeParse("billiards_proposed_mod", null),
  heldCard: safeParse("billiards_held_mod", null),
  shopMods: safeParse("billiards_shop_mods", []),
  comboChoicePending: SaveStore.get("billiards_combo_choice_pending") === "true",
  isRestored: SaveStore.get("billiards_saved_state_exists") === "true",
  lingeringCategoryFilter: null,
  lingeringMaxNewMods: false,
  lingeringEmptySlotChoices: false,
  lingeringNewColorFilter: false
};

function checkCardActive(modId, options = {}) {
  const {
    checkQueued = true,
    checkProposed = true,
    checkPending = false
  } = options;

  const isNullifier = getCardsInPlay().some(
    (m) => m.id === "nullifier" && !isEffectivelyPaused(m)
  );

  const inActive = CardState.activeCards.some((m) => {
    if (m.id !== modId || isEffectivelyPaused(m)) return false;
    if (checkQueued && m.queuedForRemoval) return false;
    return true;
  });

  if (inActive) return true;

  // (a Vault or Extra Seat card is in play too, see STASH ABILITIES)
  let slotCard = getSlotCardInPlay();
  if (slotCard && slotCard.id === modId && !isEffectivelyPaused(slotCard)) return true;

  if (checkProposed && !isNullifier && CardState.proposedCard) {
    if (
      CardState.proposedCard.id === modId &&
      !isEffectivelyPaused(CardState.proposedCard)
    ) {
      return true;
    }
  }

  if (checkPending) {
    return CardState.pendingCards.some(
      (m) => m.id === modId && !isEffectivelyPaused(m)
    );
  }

  return false;
}

const DerivedState = {
  isNullifierActive: function () {
    return getCardsInPlay().some(
      (m) => m.id === "nullifier" && !isEffectivelyPaused(m)
    );
  },

  isHalfOffActive: function () {
    return checkCardActive("half_off");
  },

  isFirstShotFreeActive: function () {
    return (
      !RuleState.isShopActive &&
      !RuleState.freeShotUsedThisStage &&
      checkCardActive("first_shot_free")
    );
  },

  isDoubleScrapActive: function () {
    return checkCardActive("double_scrap");
  },

  isFreezeActive: function () {
    return checkCardActive("freeze_mods", {
      checkQueued: false,
      checkPending: true
    });
  },

  isMaxNewModsActive: function () {
    return (
      checkCardActive("max_new_mods", {
        checkQueued: false,
        checkProposed: false
      }) && !this.isNullifierActive()
    );
  },

  isLightningActive: function () {
    if (RuleState.isShopActive) return false;
    return checkCardActive("pocket_lightning", { checkQueued: false });
  },

  isPocketMissilesActive: function () {
    if (RuleState.isShopActive) return false;
    return checkCardActive("pocket_missiles", { checkQueued: false });
  },

  isHazardActive: function (hazardId) {
    return getActiveHazards().includes(hazardId);
  },

  getIncomeMultiplier: function () {
    if (RuleState.isShopActive) return 1;

    const isNullifier = this.isNullifierActive();
    let proposed = CardState.proposedCard;
    let validProposed =
      proposed &&
      !isNullifier &&
      !proposed.isBanned &&
      !isEffectivelyPaused(proposed)
        ? proposed
        : null;

    let rainbowActive =
      getCardsInPlay().some(
        (m) =>
          m.id === "rainbow_trick" &&
          !m.queuedForRemoval &&
          !isEffectivelyPaused(m)
      ) ||
      (validProposed && validProposed.id === "rainbow_trick");

    if (!rainbowActive) return 1;

    // The number of DIFFERENT colors among the working cards in your hand (two of one color is fine): RAINBOW_DOUBLE_COLORS
    // or more doubles income, RAINBOW_TRIPLE_COLORS (all five) triples it
    let working = CardState.activeCards.filter((m) => !m.queuedForRemoval && !isEffectivelyPaused(m));
    let categories = new Set();
    working.forEach((mod) => {
      const def = CardLibrary.find((m) => m.id === mod.id);
      if (def) categories.add(def.category);
    });
    if (categories.size >= BaseConfig.RAINBOW_TRIPLE_COLORS) return 3;
    return categories.size >= BaseConfig.RAINBOW_DOUBLE_COLORS ? 2 : 1;
  },

  getShopPricing: function () {
    const halfOff = this.isHalfOffActive();
    // (Endless's laps raise them, and half off halves them: see getClimbPrice)
    const price = (base) => getClimbPrice(base, halfOff);
    return {
      topUpCost: price(BaseConfig.SHOP_TOP_UP_COST),
      randomModCost: price(BaseConfig.SHOP_RANDOM_MOD_COST),
      spareCost: price(getRunRules().shopSparePrice()),
      banSlotCost: price(BaseConfig.SHOP_BAN_SLOT_COST)
    };
  },

  getScrapReward: function (isShopContext) {
    const doubleScrap = this.isDoubleScrapActive();
    const baseVal = isShopContext
      ? BaseConfig.SCRAP_REWARD_SHOP
      : BaseConfig.SCRAP_REWARD_BASE;
    let val = doubleScrap ? baseVal * 2 : baseVal;

    if (!isShopContext) {
      val *= this.getIncomeMultiplier();
    }
    return val;
  },

  // (the Ban button's price, and the Take button's under "The Take button costs cash": both go up with Endless's laps
  // like the shop's, v53, and half off halves them: see getClimbPrice)
  getBanCost: function () {
    return getClimbPrice(getRunRules().banCost(), this.isHalfOffActive()); // (see RUN RULES)
  },

  getKeepCost: function () {
    const tier = getTierOf(Math.max(1, RuleState.currentStage)) + 1;
    return getClimbPrice(getRunRules().keepCost(tier), this.isHalfOffActive()); // (see RUN RULES: $1 per tier)
  },

  getActiveShooters: function () {
    return PhysicsState.balls.filter(
      (b) =>
        (RuleState.playerRoles.includes(b.label) ||
          (RuleState.isTurretWhite && b.label === "white")) &&
        !b.isSquare &&
        (!b.isStatic || (RuleState.isTurretWhite && b.label === "white"))
    );
  },

  // The New Card can still be taken or banned (see TAKE AND BAN, where the rules are)
  canInteractWithProposed: function () {
    const blocked = getTakeBanBlocked();
    return !blocked.take || !blocked.ban;
  }
};

const CardLibrary = [
  {
    id: "split_cue",
    category: "utility",
    title: "Cue ball splits other balls into babies",
    priority: 1,
    description: "Splitting a ball creates 2-4 babies one size smaller than their parent. If a ball is at least two sizes larger than another, it can squish it.",
    execute: () => (RuleState.isSplitCue = true)
  },
  {
    id: "blue_death_bullets",
    category: "anti_blue",
    title: "If a blue ball is destroyed, it explodes into bullets",
    description: "Destroying a blue ball will create bullets that fire out in every direction, hitting other balls.",
    execute: () => (PhysicsState.isBlueDeathBullets = true)
  },
  {
    id: "absorb_blues",
    category: "anti_blue",
    title: "White ball absorbs blue balls",
    description: "If the white ball touches a blue ball, it swallows it (giving cash). If it swallows enough of them, it will grow larger.",
    execute: () => (PhysicsState.isAbsorbBlues = true)
  },
  {
    id: "earthquake_walls",
    category: "utility",
    title: "If cue ball hits a wall, target balls slide toward pockets",
    description: "The first time the cue ball hits a wall in a shot, a small earthquake shakes resting target balls toward the nearest pocket. Only one earthquake per shot.",
    execute: () => (PhysicsState.isEarthquakeWalls = true)
  },
  {
    id: "replace_mod",
    category: "meta",
    title: "Replace one card with this table's new card",
    description: "Can't sell an older card to make room for a new one? Just replace it. Can be used once per table & does not count as a sale.",
    execute: () => {}
  },
  {
    id: "hazard_preview",
    category: "meta",
    title: "Sell this to see what the next Hazard will be",
    description: "If you sell this card, the next tier's Hazard will be revealed early so you can prepare. In the final tier, it shows the next table's two hazards.",
    execute: () => {}
  },
  {
    id: "table_mines",
    category: "anti_blue",
    title: "Place 1 mine for every card in your hand",
    priority: 1,
    description: "Activated by touch. Blue balls caught in the blast will be destroyed.",
    execute: () => (RuleState.isTableMines = true)
  },
  {
    id: "rainbow_trick",
    category: "meta",
    title: "Dbl income with 3+ card colors in your hand",
    description: "Counts the different card colors in your hand (two of one color is fine). All five colors triple your income instead. Doesn't work in the shop.",
    execute: () => {}
  },
  {
    id: "hazard_shuffler",
    category: "meta",
    title: "Hazard will be ignored or shuffled",
    priority: 1,
    description: "There's an equal chance the current table's hazard will either be ignored, or shuffled to a different hazard. When a table has more than one hazard, each is ignored or shuffled separately.",
    execute: () => (RuleState.isHazardShuffled = true)
  },
  {
    id: "crystal_mod",
    category: "money",
    title: "Sell this to [crystal_action]",
    priority: 1,
    description: "Adds a crystal to the table that cannot be interacted with. Increases in value each table. If you see this card again, it will allow you to sell the crystal.",
    execute: () => {}
  },
  {
    id: "impact_brake",
    category: "utility",
    title: "Cue ball stops when it hits another ball",
    description: "Any time the cue ball hits another ball, it will rapidly brake.",
    execute: () => (PhysicsState.isImpactBrake = true)
  },
  {
    id: "pocket_missiles",
    category: "anti_blue",
    title: "When cue ball hits target ball, missiles fire from pockets",
    description: "Each pocket destroys 1 blue ball in the zone directly in front of it.",
    execute: () => (PhysicsState.isPocketMissiles = true)
  },
  {
    id: "investment_mod",
    category: "money",
    title: "Gain $X if this card is removed",
    description: `Each table the card is active, the amount increases by $${BaseConfig.INVESTMENT_BASE_VALUE}.`,
    execute: () => {}
  },
  {
    id: "scrap_for_shots",
    category: "meta",
    title: "Gain X spare shot(s) if this is sold",
    description: "Amount is based on the number of bans used so far. Doesn't pay out unless it is sold.",
    execute: () => {}
  },
  {
    id: "ban_bounty",
    category: "money",
    title: "The first time white hits red, earn $X",
    description: "Works once per table. Gives $1 multiplied by the number of bans used.",
    execute: () => (RuleState.isBanBountyActive = true)
  },
  {
    id: "ban_for_money",
    category: "ban_me",
    title:
      "Ban this to gain $[ban_val]; Each time you skip it, it doubles",
    description: "Does nothing if taken. If you skip it, it will be worth $[ban_next] the next time.",
    execute: () => {},
    onBan: (modObj) => {
      let mult = DerivedState.getIncomeMultiplier();
      let baseVal =
        modObj && modObj.banValue
          ? modObj.banValue
          : BaseConfig.BAN_FOR_MONEY_BASE_VALUE;
      let val = baseVal * mult;
      addCash(val);
      // (remembered, so the banned-cards list shows what it paid, not what it would be worth now)
      RuleState.bannedCardValues = Object.assign({}, RuleState.bannedCardValues, { ban_for_money: val });
      spawnCurrencyFlyer(WIDTH / 2, HEIGHT / 2, val);
      addNotification(`Gained $${val}`, "money");
    }
  },
  {
    id: "ban_for_shots",
    category: "ban_me",
    title:
      "Ban this to gain [uncompleted_tiers] spare shots, 1 per uncompleted tier",
    description: "Does nothing if taken. The earlier in the run you ban this, the more spare shots you will get.",
    execute: () => {},
    onBan: () => {
      if (areSparesClosed()) return addNotification("No spare shots after Lap 1: the ban paid nothing", "bad"); // (see NO MORE SPARE SHOTS)
      let currentTier = getTierOf(Math.max(1, RuleState.currentStage));
      let uncompletedTiers = getTiersLeft(currentTier); // (Vault Mode has 3 tiers: see RUN RULES)
      RuleState.shotsRemaining += uncompletedTiers;
      UIState.spareShotsAnimStart = performance.now();
      addNotification(`Gained +${uncompletedTiers} spare shots`);
    }
  },
  {
    id: "ban_for_max_ttl",
    category: "ban_me",
    title: "Ban this to fully recharge all your current cards",
    description: "Does nothing if taken. Raises the duration of all the cards in your hand, and the card in your bonus slot, to your duration cap. (A card already above it keeps its duration.)",
    execute: () => {},
    onBan: () => {
      let currentMaxTtl = getCurrentMaxTtl();
      let cards = getScrappableCards(); // (the hand and the stash card)
      let modCount = cards.filter((mod) => mod.ttl < currentMaxTtl).length; // (the ones it actually raises)
      cards.forEach((mod) => {
        mod.ttl = Math.max(mod.ttl, currentMaxTtl); // (never down: see getCurrentMaxTtl)
      });
      addNotification(
        `${modCount} card${modCount === 1 ? "" : "s"} fully recharged to ${currentMaxTtl}`
      );
    }
  },
  {
    id: "ban_hazard",
    category: "ban_me",
    title: "Ban this card to ban this hazard",
    description: "The current hazard will not appear again this run, not even during the final tier or when another hazard is shuffled. Doesn't do anything if there's no hazard currently. In the final tier, both of the table's hazards are banned.",
    execute: () => {},
    onBan: () => {
      // Bans every hazard on this table (both of them in the final tier). For each one: if the shuffle card swapped it,
      // the swapped-in hazard is banned and that slot stays empty for this table; otherwise the hazard itself is banned.
      let picks = RuleState.isHazardShuffled ? getHazardShuffle() : getRolledHazards().map(() => null);
      let toBan = [];
      getRolledHazards().forEach((h, i) => {
        if (!h) return;
        if (picks[i]) {
          toBan.push(picks[i]);
          picks[i] = null;
        } else {
          toBan.push(h);
          setTableHazardSlot(i, null);
        }
      });
      toBan = toBan.filter((h, i) => toBan.indexOf(h) === i);
      let activeHazard = toBan[0] || null;
      if (activeHazard) {
        toBan.forEach((h) => RuleState.bannedHazards.push(h));
        RuleState.bannedHazardSlots = [...(RuleState.bannedHazardSlots || []), ...toBan];
        RuleState.runHazards = RuleState.runHazards.filter((h) => !toBan.includes(h));
        if (RuleState.isHazardShuffled) RuleState.shuffledHazardId = picks[0];
        let titles = toBan.map(hazardTitle);
        addNotification(`Hazard${titles.length > 1 ? "s" : ""} banned: ${titles.join(" & ")}`);
        // (the table itself is handled by performBan, as for every ban: back to its start if it's still in play,
        // untouched if it's already won, apart from fitting a table whose size changed)
      } else {
        addNotification("No active hazard to ban.");
      }
    }
  },
  {
    id: "ban_for_new_mods",
    category: "ban_me",
    title: "Ban this to replace your hand with {HAND_SIZE} random cards",
    description: "Your current cards will be removed & replaced with {HAND_SIZE} new ones (one per hand slot) with random durations. If the table is still in play, it goes back to its starting point, including spare shots.",
    execute: () => {},
    onBan: () => {
      let removedModIds = [];

      CardState.activeCards.forEach((mod) => {
        handleCardRemoval(mod);
        removedModIds.push(mod.id);
      });

      CardState.activeCards = [];

      // (never banned or removed cards: they're gone from the run, see RuleState.deletedMods; and never a copy of
      // the stash card or of a stash card on its way into the hand)
      let availableCards = CardLibrary.filter(
        (modDef) =>
          isCardInRun(modDef.id) &&
          !removedModIds.includes(modDef.id) &&
          modDef.category !== "ban_me" &&
          !(CardState.heldCard && CardState.heldCard.id === modDef.id) &&
          !CardState.pendingCards.some((m) => m.id === modDef.id)
      );

      for (let i = availableCards.length - 1; i > 0; i--) {
        let j = Math.floor(Math.random() * (i + 1));
        [availableCards[i], availableCards[j]] = [
          availableCards[j],
          availableCards[i]
        ];
      }

      let pickedMods = availableCards.slice(0, getHandSize());
      let currentMaxTtl = getCurrentMaxTtl();

      pickedMods.forEach((modDef) => {
        let randomTtl = Math.floor(Math.random() * (currentMaxTtl - 2 + 1)) + 2;
        registerActiveCard(modDef.id, randomTtl);
      });

      // The table goes back to its starting point only if it's still in play (performBan re-deals it, with the new
      // hand's effects); spare shots used on it come back with it. A ban after the table is won changes nothing on
      // the table, so nothing comes back.
      if (isTableInPlay()) {
        refundSparesLostThisTable();
        RuleState.currentStageShots = 0;
        RuleState.bankedCurrency = 0;
        RuleState.stageBluesDestroyed = 0;
        RuleState.banBountyClaimedThisStage = false;
        RuleState.redIsCueConsumed = false;
      }

      PhysicsState.shotInFlight = false;

      addNotification("Table reset with new cards.");
    }
  },
  {
    id: "pocket_lightning",
    category: "anti_blue",
    title: "Cue ball hitting a target ball sends lightning between pockets",
    description: "Bolts run between pairs of pockets. Any ball they strike catches fire, and blue balls burn up. Storms a-comin'!",
    execute: () => {}
  },
  {
    id: "double_scrap",
    category: "money",
    title: "Selling a card pays double",
    description: "Gain more cash while trimming the fat.",
    execute: () => {}
  },
  // RETIRED for now: "Play music from a different tier". Uncomment the lines below to put it back in the game.
  // {
  //   id: "off_tier_music",
  //   category: "meta",
  //   title: "Play music from a different tier",
  //   description: "Changes the music track every table it is active.",
  //   execute: () => {}
  // },
  // RETIRED for now: "The next table's card will be {FILTER_TARGET}" (choosing the next card's color; "The next card
  // will be a new color" does much the same job with less to manage). Uncomment the lines below to put it back in the
  // game; its supporting code (filterCardsByCategory, the setup screen's CHANGE button, targetCategory) is still in
  // place and simply never shows without the card.
  // {
  //   id: "category_filter",
  //   category: "meta",
  //   title: "The next table's card will be {FILTER_TARGET}",
  //   description: "The next new card will be whatever category the color indicates; for example 'yellow' means the next table's card will be a 'utility' type.",
  //   execute: () => {}
  // },
  {
    id: "new_color_filter",
    category: "meta",
    title: "The next card will be a new color",
    description: "The next new card will be a color you don't have in your hand yet. If you have all colors, it will be random.",
    execute: () => {}
  },
  {
    id: "white_center",
    category: "utility",
    title: "White ball starts in the center",
    description: "The white ball will always spawn directly in the center of the table, ensuring every other ball is between the white ball and a pocket.",
    execute: () => (RuleState.isWhiteCenter = true)
  },
  {
    id: "half_off",
    category: "money",
    title: "Every purchase is half-off",
    description: "Works in and out of the shop.",
    execute: () => {}
  },
  {
    id: "max_new_mods",
    category: "meta",
    title: "Every new card will be fully charged",
    description: "Every incoming card will have full duration (based on the Tier).",
    execute: () => {}
  },
  {
    id: "first_shot_free",
    category: "utility",
    title: "The first shot is free even if you miss",
    description: "Only works once per table.",
    execute: () => {}
  },
  {
    id: "walls_split",
    category: "utility",
    title: "Walls split balls into babies",
    priority: 1,
    description: "Every time a ball hits a wall it splits, until the babies are the smallest size. A bullet that bounces off a wall splits into two bullets (bullets never shrink). Splitting a ball creates 2-4 babies one size smaller than their parent. If a ball is at least two sizes larger than another it can squish it.",
    execute: () => (RuleState.isWallsSplit = true)
  },
  {
    id: "expanded_pockets",
    category: "utility",
    title: "Pockets are larger",
    description: "Easier to shoot balls into, whether you meant to or not.",
    execute: () => {
      // (blue holes grow with the pockets under this card, and only this one: see holeRadius)
      PhysicsState.pocketScaleMultiplier *= 1.3;
      PhysicsState.holeScaleMultiplier *= 1.3;
    }
  },
  {
    id: "white_ignore",
    category: "utility",
    title: "White ball can't be pocketed",
    description: "A white line closes every pocket to the white ball: it bounces off like a cushion. No more scratching.",
    execute: () => (RuleState.isWhiteIgnore = true)
  },
  // RETIRED for now: "Cue ball is sticky" and "Walls are sticky" (rarely worth taking). Uncomment the lines below to put
  // them back in the game; their supporting code (PhysicsState.isSticky and isStickyWalls, see STICKY CUE BALL and
  // updateStickyBalls) is still in place and simply never fires without the cards.
  // {
  //   id: "sticky_cue",
  //   category: "utility",
  //   title: "Cue ball is sticky",
  //   description: "Not great for trick shots but can make normal shots easier.",
  //   execute: () => (PhysicsState.isSticky = true)
  // },
  // {
  //   id: "sticky_walls",
  //   category: "utility",
  //   title: "Walls are sticky",
  //   description: "Any ball that touches a wall stops dead, every time. Not great for trick shots but can make normal shots easier.",
  //   execute: () => (PhysicsState.isStickyWalls = true)
  // },
  {
    id: "black_hole",
    category: "utility",
    title:
      "Pockets attract target & penalty balls but repel the cue ball",
    description: "If a target or penalty ball is also a cue ball, the effect will be canceled out.",
    execute: () => (PhysicsState.isBlackHole = true)
  },
  {
    id: "repulsive_cue",
    category: "utility",
    title: "Cue ball repels other balls",
    description: "Sinking a ball without making physical contact with the cue ball counts as a trick shot.",
    execute: () => (PhysicsState.isRepulsive = true)
  },
  {
    id: "explosive_cue",
    category: "anti_blue",
    title: "Cue ball explodes on impact; destroys blue balls",
    description: "Destroy a lot of blues in a single blast. Balls that are not destroyed will catch fire. Sinking a ball without making physical contact with the cue ball counts as a trick shot.",
    execute: () => (PhysicsState.isExplosive = true)
  },
  {
    id: "shoot_moving",
    category: "utility",
    title: `Cue ball can be shot ${BaseConfig.MOVING_RESHOTS} more times while moving`,
    description: `Shoot again before the cue ball stops, up to ${BaseConfig.MOVING_RESHOTS} times a shot. If the cue ball never stopped rolling, it all still counts as 1 shot.`,
    execute: () => (RuleState.canShootMoving = true)
  },
  {
    id: "hold_stop_all",
    category: "utility",
    title: "Tap and hold to stop balls",
    description: "Tap and hold the screen to immediately stop all rolling balls.",
    execute: () => (PhysicsState.isHoldStopAll = true)
  },
  {
    id: "alt_win_blue",
    category: "utility",
    title: "Can also win by destroying all blue balls",
    description: "If the winning shot destroys more than 1, it counts as a trick. Can still win the normal way too.",
    execute: () => (RuleState.isAltWinBlue = true)
  },
  {
    id: "blue_walls",
    category: "utility",
    title: "Blue balls become walls",
    description: "Blue balls will now be immovable squares. Bullets destroy them too.",
    execute: () => (PhysicsState.isBlueWalls = true)
  },
  {
    id: "blue_holes",
    category: "utility",
    title: "Blue balls become holes",
    description: "When the table is dealt, every blue ball becomes a hole a little bigger than itself. Any ball whose center rolls over a hole falls in, unless it's bigger than the hole: target balls win, the cue ball scratches. Blue balls added later stay balls.",
    execute: () => (PhysicsState.isBlueHoles = true)
  },
  {
    id: "red_is_cue",
    category: "utility",
    title: "Red ball acts as cue for the first shot",
    description: "Just shoot the red ball directly into a pocket if you want. No one's gonna stop you. After the first shot, the cue role reverts to the white ball.",
    execute: () => {
      if (!RuleState.redIsCueConsumed) {
        RuleState.playerRoles = ["red"];
      }
      if (!RuleState.targetRoles.includes("red")) {
        RuleState.targetRoles.push("red");
      }
    }
  },
  {
    id: "blues_are_targets",
    category: "utility",
    title: "Blue balls also act as target balls",
    description: "Red ball too far away to pocket? Try pocketing a blue one that's closer.",
    execute: () => {
      if (!RuleState.targetRoles.includes("blue"))
        RuleState.targetRoles.push("blue");
    }
  },
  {
    id: "table_reshuffle",
    category: "utility",
    title: "You may shuffle the table layout before starting",
    description: "Adds a button which allows you to reshuffle the positions of everything up to 2 times before your first shot.",
    execute: () => {}
  },
  {
    id: "resurrect",
    category: "anti_blue",
    title: "If white ball is pocketed it takes the place of a blue ball",
    description: "Sinking a white ball will no longer give a penalty. Replacing a blue ball will destroy it, giving cash. If there are no blue balls left, it will be a normal scratch.",
    execute: () => (RuleState.canResurrectWhite = true)
  },
  // RETIRED for now: "Balls are larger" and "Balls are smaller" (rarely worth taking). Uncomment the lines below to put
  // them back in the game; their supporting code (RuleState.globalSizeClassOffset and the size classes) is still in
  // place and simply never changes without the cards.
  // {
  //   id: "chunky_up",
  //   category: "utility",
  //   title: "Balls are larger",
  //   description: "Balls are one size bigger. There are four ball sizes in the game.",
  //   execute: () => (RuleState.globalSizeClassOffset += 1)
  // },
  // {
  //   id: "chunky_down",
  //   category: "utility",
  //   title: "Balls are smaller",
  //   description: "Balls are one size smaller. There are four ball sizes in the game.",
  //   execute: () => (RuleState.globalSizeClassOffset -= 1)
  // },
  // RETIRED for now: "The new card is ignored". It could switch off the very New Card that caused a card-shuffle hazard
  // after the shuffle had already happened: with "Hazard will be ignored or shuffled" as the New Card, the shuffle could
  // turn a hand card into this one, which switched the shuffler off and put the original hazard back. Uncomment the
  // lines below to put it back in the game; its supporting code (isNullifierActive and the checks that use it) is still
  // in place and simply never fires without the card.
  // {
  //   id: "nullifier",
  //   category: "meta",
  //   title: "The new card is ignored",
  //   description: "Don't want to risk a random new card ruining your run? This keeps you safe.",
  //   execute: () => {}
  // },
  {
    id: "blue_ignore",
    category: "utility",
    title: "Blue balls can't be pocketed",
    description: "A blue line closes every pocket to blue balls: they bounce off like a cushion. A good way to prevent penalties.",
    execute: () => (RuleState.isBlueIgnore = true)
  },
  {
    id: "double_pockets",
    category: "utility",
    title: "Double the number of pockets",
    priority: 2,
    description: "If there are multiple cards active that change the number of pockets, this one will apply last.",
    execute: () => {
      const get1D = (x, y) => {
        if (y === 0) return x;
        if (x === WIDTH) return WIDTH + y;
        if (y === HEIGHT) return WIDTH + HEIGHT + (WIDTH - x);
        if (x === 0) return 2 * WIDTH + HEIGHT + (HEIGHT - y);
        return 0;
      };

      const get2D = (d) => {
        let p = 2 * WIDTH + 2 * HEIGHT;
        d = ((d % p) + p) % p;
        if (d <= WIDTH) return { x: d, y: 0 };
        if (d <= WIDTH + HEIGHT) return { x: WIDTH, y: d - WIDTH };
        if (d <= 2 * WIDTH + HEIGHT)
          return { x: WIDTH - (d - WIDTH - HEIGHT), y: HEIGHT };
        return { x: 0, y: HEIGHT - (d - 2 * WIDTH - HEIGHT) };
      };

      let pockets = [...PhysicsState.activePockets];
      pockets.sort((a, b) => get1D(a.x, a.y) - get1D(b.x, b.y));

      let newPockets = [];
      let pLen = 2 * WIDTH + 2 * HEIGHT;

      for (let i = 0; i < pockets.length; i++) {
        let p1 = pockets[i];
        let p2 = pockets[(i + 1) % pockets.length];

        let d1 = get1D(p1.x, p1.y);
        let d2 = get1D(p2.x, p2.y);

        if (i === pockets.length - 1) d2 += pLen;

        let midD = (d1 + d2) / 2;
        let mid2D = get2D(midD);

        newPockets.push({ x: mid2D.x, y: mid2D.y, type: "side" });
      }

      PhysicsState.activePockets.push(...newPockets);
    }
  },
  {
    id: "scrap_mod",
    category: "meta",
    title: "Sell a card for $X once per table",
    priority: 1,
    description: "Frees up a slot and gives cash.",
    execute: () => {}
  },
  // RETIRED for now: "Other cards can't expire or be shuffled" (the stash slot's Vault ability does the same job for one
  // card). Uncomment the lines below to put it back in the game; its supporting code (isFreezeActive) is still in place.
  // {
  //   id: "freeze_mods",
  //   category: "meta",
  //   title: "Other cards can't expire or be shuffled",
  //   priority: 1,
  //   description: "As long as you have this card, the other cards in your hand will stay put. (But you can still sell them.)",
  //   execute: () => {}
  // },
  {
    id: "ghost_blue",
    category: "utility",
    title: "Blue balls are ghosts",
    description: "Ghosts cannot be interacted with. Or reasoned with.",
    execute: () => {
      if (!RuleState.ghostRoles.includes("blue")) {
        RuleState.ghostRoles.push("blue");
      }
    }
  },
  {
    id: "mega_blue",
    category: "utility",
    title: "Blue balls combine into 1 giant ball",
    description: "Size is based on the number of blues that were combined.",
    execute: () => (RuleState.isBlueMega = true)
  },
  {
    id: "thick_aim",
    category: "utility",
    title: "Aiming line is enhanced",
    description: "Some additional help lining up shots.",
    execute: () => (RuleState.isThickAim = true)
  },
  {
    id: "red_show_hints",
    category: "utility",
    title: "Red ball shows lines to pockets while aiming",
    description: "Adds some additional visual indicators to help plan and aim shots.",
    execute: () => (RuleState.isRedHintsActive = true)
  },
  {
    id: "red_missiles",
    category: "anti_blue",
    title: "Red ball shoots missiles at blue balls",
    priority: 1,
    description: "Pretty self-explanatory. Good way to get cash.",
    execute: () => (PhysicsState.isRedMissiles = true)
  },
  {
    id: "half_blues",
    category: "anti_blue",
    title: "Remove half the blue balls at the start",
    priority: 1,
    // (they're never dealt, so nothing that happens to a destroyed blue happens to them: see applyHalfBlues)
    description: "Half the blues (always leaving at least one) are taken off before you shoot. They aren't destroyed, so no cash.",
    execute: () => (PhysicsState.isHalfBlues = true)
  },
  {
    id: "play_trivia",
    category: "money",
    title: "Play trivia",
    description: "Win a prize if you get the answer correct. No penalty for answering wrong.",
    execute: () => (RuleState.isTriviaActive = true)
  },
  {
    id: "monty_hall",
    category: "money",
    title: "Solve the Monty Hall problem",
    description: "One pocket contains a prize and the rest are empty. Make your choice, and watch as empty pockets are closed. Only one other pocket remains. Do you switch your guess, or stay with your first choice?",
    execute: () => {
      RuleState.isMontyHallActive = true;
      PhysicsState.pocketScaleMultiplier *= 1.5;
    }
  },
  {
    id: "combo_chooser",
    category: "meta",
    title: "Trick shots let you choose the next table's card",
    description: "Lets you choose from 2 options after a successful trick shot.",
    execute: () => {}
  },
  {
    id: "empty_slot_choices",
    category: "meta",
    title: "You can choose the next card; 1 choice per empty slot",
    description: "For example, if your whole hand is empty, you will get 5 choices of card for the next table. Only triggers if you have more than one empty slot.",
    execute: () => {}
  },
  {
    id: "turret_white",
    category: "anti_blue",
    title: "White ball becomes a stationary turret",
    description: "Bullets pierce and destroy blue balls, giving cash.",
    execute: () => (RuleState.isTurretWhite = true)
  },
  {
    id: "white_red_tether",
    category: "anti_blue",
    title: "White ball is tethered to red ball",
    priority: 1,
    description: "The white and red balls are tied together with an infinite clothesline. Destroys balls.",
    execute: () => (PhysicsState.isWhiteRedTether = true)
  },
  {
    id: "fire_white",
    category: "anti_blue",
    title: "White ball is on fire",
    description: "Fire destroys blue balls.",
    execute: () => (PhysicsState.isFireWhite = true)
  },
  {
    id: "walls_fire",
    category: "anti_blue",
    title: "Walls are on fire",
    description: "Any ball that touches a wall catches fire. Fire destroys blue balls after a few seconds (blue walls too).",
    execute: () => (PhysicsState.isWallsFire = true)
  },
  // RETIRED for now: "Fire lasts between tables". Fire carries over by default instead (see FIRE CARRIES OVER).
  // Uncomment the lines below to put the card back (it would also need captureCarriedFire to check for it again).
  // {
  //   id: "fire_carries_over",
  //   category: "anti_blue",
  //   title: "Fire lasts between tables",
  //   description: "As long as this card is active, the fire on the table when it ends comes back on the next table.",
  //   execute: () => {}
  // },
  {
    id: "wall_missile",
    category: "anti_blue",
    title: "Hit a wall with cue to fire 1 missile at a blue ball",
    priority: 1,
    description: "Every time your cue ball hits a wall, a missile fires from a pocket at a random blue ball, destroying it.",
    execute: () => (PhysicsState.isWallMissile = true)
  },
  {
    id: "red_clothesline",
    category: "anti_blue",
    title: "Red ball is tethered to a clothesline",
    priority: 1,
    description: "Clothesline will destroy any blues it touches.",
    execute: () => (PhysicsState.isRedClothesline = true)
  },
  // RETIRED for now: "Recharge 1 card per table" (the stash slot's Charger ability does the same job). Uncomment the
  // lines below to put it back in the game; its supporting code (isEffectivelyPaused, the setup screen's Recharge and
  // Resume buttons, the RECHARGING banner) is still in place and simply never shows without the card.
  // {
  //   id: "pause_mod",
  //   category: "meta",
  //   title: "Recharge 1 card per table",
  //   description: "Recharging will deactivate a card and allow it to gain additional duration each table.",
  //   execute: () => {}
  // },
  // RETIRED for now: "Show stats". Uncomment the lines below to put it back in the game.
  // {
  //   id: "show_info",
  //   category: "meta",
  //   title: "Show stats",
  //   description: "Take a beat to reflect on your journey.",
  //   execute: () => (RuleState.isShowInfoActive = true)
  // },
  {
    id: "ball_in_hand",
    category: "utility",
    title: "Choose where the cue ball starts",
    description: `Before your first shot, tap one of the ${BaseConfig.BALL_IN_HAND_SPOTS} marked spots to start the cue ball there. One is where it would have started anyway. Once it's placed, it stays.`,
    execute: () => (RuleState.isBallInHand = true)
  },
  {
    id: "chain_lightning",
    category: "anti_blue",
    title: "Destroying a blue chains lightning to the nearest blue",
    description:
      "Each destroyed blue ball sends lightning to the closest blue ball within range and sets it on fire. When that one burns up, the chain continues.",
    execute: () => (PhysicsState.isChainLightning = true)
  },
  {
    id: "bullet_bounces",
    category: "anti_blue",
    title: `Bullets bounce ${BaseConfig.BULLET_BONUS_BOUNCES} additional times`,
    description: "Works on every bullet, whatever fired it.",
    execute: () => (PhysicsState.isBulletBounceBonus = true)
  },
  {
    id: "shotgun_cue",
    category: "anti_blue",
    title: `Cue ball fires ${BaseConfig.SHOTGUN_BULLETS} bullets in the opposite direction every shot`,
    description: "A tight shotgun blast out the back of the cue ball, away from where you aim. Every shot, including shots taken while it's moving.",
    execute: () => (PhysicsState.isShotgunCue = true)
  },
  {
    id: "bullet_fire_trails",
    category: "anti_blue",
    title: "Bullets leave fire trails",
    description: "Every bullet leaves a trail of fire behind it, and any ball that rolls over it catches fire. Needs another card that fires bullets.",
    execute: () => (PhysicsState.isBulletFireTrails = true)
  },
  {
    id: "blue_fire_zones",
    category: "anti_blue",
    title: "Destroyed blues leave a large fiery ground zone",
    description: "Wherever a blue ball is destroyed, a big patch of fire burns for the rest of the table. Any ball that rolls into it catches fire.",
    execute: () => (PhysicsState.isBlueFireZones = true)
  },
  {
    id: "ban_bullets",
    category: "anti_blue",
    title: "X bullet(s) spawn randomly at table start",
    description: "One for every ban you've used. On the table's first shot, and the first shot after it resets, they appear at random spots and ricochet around like any bullet.",
    execute: () => (PhysicsState.isBanBullets = true)
  },
  {
    id: "wall_bullets",
    category: "anti_blue",
    title: `If cue ball hits wall, it fires ${BaseConfig.WALL_BULLET_COUNT} bullets in random directions`,
    description: "Fires on every bounce. Bullets destroy blue balls and push the red ball. Blue walls count as walls too.",
    execute: () => (PhysicsState.isWallBullets = true)
  },
  {
    id: "any_ball_wall_triggers",
    category: "meta",
    title: "ANY ball can trigger wall hit effects",
    description:
      "Cards which trigger an effect when the cue ball hits a wall can now be triggered by any ball, on every bounce.",
    execute: () => (PhysicsState.isAnyBallWallTrigger = true)
  },
  {
    id: "wall_cash",
    category: "money",
    title: `Earn $${BaseConfig.WALL_HIT_CASH} each time cue ball hits a wall`,
    description:
      "Pays on every bounce. It's paid when you clear the table, like cash from blue balls.",
    execute: () => (RuleState.isWallCashActive = true)
  },
  {
    id: "pocket_spray",
    category: "anti_blue",
    title: `Pocketing a target ball sprays ${BaseConfig.POCKET_SPRAY_BULLETS} bullets from the pocket`,
    description:
      "Any target ball you pocket (the red, blue balls when they're targets, the 8 ball) sprays bullets back into the table.",
    execute: () => (PhysicsState.isPocketSpray = true)
  },
  {
    id: "wall_pocket_lightning",
    category: "anti_blue",
    title: "Cue ball hitting a wall makes each pocket strike nearby balls",
    description:
      "Lightning strikes the balls near each pocket and sets them on fire. Blue balls burn up. Works on every bounce.",
    execute: () => (PhysicsState.isWallPocketLightning = true)
  },
  {
    id: "interest_mod",
    category: "money",
    title: `Earn ${BaseConfig.INTEREST_PERCENT}% interest at the end of each table`,
    description: "Paid on all the cash you have when the table ends, rounded down. Doesn't work in the shop.",
    execute: () => (RuleState.isInterestActive = true)
  },
  {
    id: "consolation_prize",
    category: "money",
    title: `Earn $${BaseConfig.CONSOLATION_PRIZE} consolation prize when you lose a spare shot`,
    description: "Paid right away, whether you missed, scratched, or got a penalty.",
    execute: () => (RuleState.isConsolationActive = true)
  },
  {
    id: "blue_bounty",
    category: "money",
    title: `A marked blue ball pays $${BaseConfig.BLUE_BOUNTY_REWARD}`,
    description: `One blue ball each table is marked with a gold $${BaseConfig.BLUE_BOUNTY_REWARD}. Destroy it for the bonus, on top of the usual cash for blue balls. When blue balls are target balls, sinking it pays the bonus too.`,
    execute: () => (RuleState.isBlueBountyActive = true)
  },
  {
    id: "ban_for_ban_slots",
    category: "ban_me",
    title: `Ban this for ${BaseConfig.EXTRA_BAN_SLOTS} extra ban slots`,
    description: "Does nothing if taken. Raises your ban limit for the rest of the run. Banning this card uses one ban, like any other.",
    execute: () => {},
    onBan: () => {
      RuleState.extraBanSlots =
        (RuleState.extraBanSlots || 0) + BaseConfig.EXTRA_BAN_SLOTS;
      addNotification(`Ban limit raised to ${getMaxBans()}`);
    }
  }
];

const HazardLibrary = [
  {
    id: "hungry_pockets",
    title: "Half the pockets are bad",
    description: "Half of the pockets will destroy any ball that enters, and the other half will be safe.",
    execute: () => (PhysicsState.isHungryPockets = true)
  },
  {
    id: "color_tax",
    get title() {
      return `Must have a ${RuleState.colorTaxHazardColor || "red"} card or cash is halved`;
    },
    get description() {
      return `Once you reach the end of the current tier, half your cash will be automatically removed if you don't have at least one card of the required color in your hand.`;
    },
    execute: () => {}
  },
  {
    id: "empty_slot_tax",
    title: "You will be fined $1 for each empty slot in your hand",
    description: "At the start of each table, immediately lose $1 for every empty slot in your hand. Keep 'em filled!",
    execute: () => {
      if (UIState.isAnimatingMods) return;

      if (!RuleState.slotTaxAppliedThisStage && !RuleState.isShopActive) {
        RuleState.slotTaxAppliedThisStage = true;

        let totalLocked =
          CardState.activeCards.filter((m) => !m.queuedForRemoval)
            .length + CardState.pendingCards.length;
        let emptySlots = Math.max(0, getHandSize() - totalLocked);

        if (emptySlots > 0 && RuleState.blueCurrency > 0) {
          let amountLost = Math.min(RuleState.blueCurrency, emptySlots);
          RuleState.blueCurrency -= amountLost;

          setTimeout(() => {
            addNotification(
              `Fined $${amountLost} for ${emptySlots} empty slot${emptySlots > 1 ? "s" : ""}`, "bad"
            );
          }, 100);
        }
      }
    }
  },
  {
    id: "call_your_shot",
    title: "Call your shots",
    description: "At the start of the table, choose one pocket to remain open. All the others are closed by a red line. If you scratch or get a penalty reset, the pockets open again.",
    execute: () => {}
  },
  {
    id: "delete_skipped",
    title: "Skipped cards are destroyed",
    description: "If you don't Take or Ban the new card, it's destroyed: gone from the run for good. Like banning, but with no extra benefits.",
    execute: () => {}
  },
  {
    id: "table_larger",
    title: "The table is larger",
    description: "Its size is more than before. I don't know how else to say it",
    execute: () => {
      PhysicsState.zoomScale = BaseConfig.BASE_ZOOM * 1.5;
      WIDTH = BaseConfig.BASE_WIDTH * 1.5;
      HEIGHT = BaseConfig.BASE_HEIGHT * 1.5;
    }
  },
  {
    // INTENTIONAL LOOPHOLE, don't "fix" it: only the Take button costs cash, so the Replace card (which swaps a hand
    // card for the New Card) gets around it. Giving clever players another way to deal with this hazard is deliberate.
    id: "paid_keeps",
    title: "The Take button costs cash",
    description: "Taking a new card costs $1 per tier: $1 in Tier 1, up to $5 in Tier 5.",
    execute: () => {}
  },
  {
    id: "no_trick_rewards",
    title: "Trick shots don't give rewards",
    description: "Trick shots will no longer give bonus duration or cash.",
    execute: () => {}
  },
  {
    id: "double_blues",
    title: "Blue balls doubled",
    description: "The final amount of blue balls will be doubled.",
    execute: () => (RuleState.isDoubleBlues = true)
  },
  {
    id: "four_pockets",
    title: "Table has 4 pockets",
    description: "No more corners; just one pocket in the middle of each wall.",
    execute: () => {}
  },
  {
    id: "frictionless",
    title: "Table is slippery",
    description: "Table will act like ice, making balls travel further before stopping.",
    execute: () => {
      PhysicsState.isFrictionless = true;
      PhysicsState.ballFrictionAir = 0.008;
      PhysicsState.ballRestitution = 0.95;
    }
  },
  {
    id: "no_fire",
    title: "No more fire",
    description: "Cards that create fire will have their fires put out immediately, making it harder to destroy blue balls.",
    execute: () => {}
  },
  {
    id: "heavy_balls",
    title: "Non-cue balls are heavy",
    description: "All non-cue balls will be a bit heavier to move.",
    execute: () => (PhysicsState.ballDensityMultiplier *= 4.0)
  },
  {
    id: "locked_pockets",
    title: "Pockets are locked for the first shot",
    description: "A gate closes every pocket to every ball for the table's first shot. They open once that shot is over, or sooner if a red ball touches a white ball (bullets count too).",
    execute: () => {}
  },
  {
    id: "no_blue_money",
    title: "No cash from blue balls",
    description: "Blue balls no longer give cash when destroyed.",
    execute: () => {}
  },
  {
    id: "randomize_mod",
    title: "One card in your hand is shuffled each table",
    description: "At the start of a table, chooses one of your cards at random and shuffles it to a different card.",
    execute: () => {}
  },
  {
    id: "miss_adds_blue",
    title: "Every miss adds a blue ball",
    description: "Whenever you lose a spare shot, a new blue ball is added to the table. It stays even if the table resets.",
    execute: () => {}
  },
  {
    id: "lights_out",
    title: "Blue balls are invisible in the dark",
    description: "The table goes dark, and any blue ball in the dark can't be seen.",
    execute: () => {}
  },
  {
    id: "previous_tier_caps",
    title: "Your duration cap is 2 lower this tier",
    description: "Cards can't last as long: new cards, recharges and anything else that uses your duration cap use one 2 lower.",
    execute: () => {}
  },
  {
    id: "blind_draws",
    title: "New cards are face-down",
    description: "You won't know what the new card is until you Take or Ban it. It still works while it's on the table, so play to find out.",
    execute: () => {}
  }
];

function resetTransientState() {
  // Missiles, queued shots and pocket zones are all cleared below, so nothing is coming for any ball any more
  PhysicsState.balls.forEach((b) => {
    b.isTargeted = false;
    b.preSelectedTarget = null;
    b.missileWarmup = 0;
  });
  Object.assign(PhysicsState, physicsEffectDefaults());

  UIState.firePool.forEach((p) => (p.active = false));
  // (scorch marks are NOT cleared here: they're table state, cleared on a new table, a reset, or a ban. Nor are money
  // flyers: they belong to the cash box, not the table, so cash paid just before card effects are reapplied, like a
  // "Ban this to gain $X" payout, still flies there)
  UIState.lightningFlashes = [];
  // (lightning footprints are not cleared here: they last the whole table, see leaveLightningFootprint)

  WIDTH = BaseConfig.BASE_WIDTH;
  HEIGHT = BaseConfig.BASE_HEIGHT;
  sizeCanvas(); // (see SHARP DRAWING)

  Object.assign(RuleState, ruleEffectDefaults());

  UIState.isPointerDown = false;
  UIState.hasStarted = false;
  UIState.isTableFrozen = true;
  engine.timing.timeScale = 0;
}

function applyCardEffects() {
  resetTransientState();

  CardState.lingeringCategoryFilter = null;
  CardState.lingeringMaxNewMods = false;
  CardState.lingeringEmptySlotChoices = false;
  CardState.lingeringNewColorFilter = false;

  // The main menu's table: no cards or hazards, just its three mode pockets (see THE MAIN MENU)
  if (UIState.isMainMenu) {
    PhysicsState.tableColor = MAIN_MENU.felt;
    UIState.currentBorderColor = THEME.ink;
    UIState.darkBorderColor = THEME.ink;
    canvas.style.borderColor = UIState.currentBorderColor;
    canvas.style.boxShadow = "";
    UIState.isBorderDarkened = false;
    PhysicsState.activePockets = getMainMenuPockets();
    RuleState.playerRoles = ["white"];
    RuleState.targetRoles = [];
    RuleState.penaltyRoles = [];
    sizeCanvas(); // (see SHARP DRAWING)
    renderUI();
    return;
  }

  if (RuleState.isShopActive) {
    PhysicsState.tableColor = THEME.shopFelt;
    UIState.currentBorderColor = THEME.ink;
    UIState.darkBorderColor = THEME.ink;
    canvas.style.borderColor = UIState.currentBorderColor;
    canvas.style.boxShadow = "";
    UIState.isBorderDarkened = false;

    // (see THE SHOP's layout)
    const at = (spot, type) => ({ x: shopUnit(spot.x), y: shopUnit(spot.y), type: type });
    PhysicsState.activePockets = [
      at(SHOP_LAYOUT.exit, "shop_exit"),
      ...SHOP_LAYOUT.services.map((service) => at(service, service.type)),
      ...SHOP_LAYOUT.cards.map((card) => at(card.pocket, shopCardPocketType(card.category)))
    ];

    RuleState.playerRoles = ["white"];
    RuleState.targetRoles = ["red"];
    RuleState.penaltyRoles = ["blue"];

    sizeCanvas(); // (see SHARP DRAWING)
    renderUI();
    return;
  }

  let currentTableInTier = getTableInTier(RuleState.currentStage);
  if (currentTableInTier === RuleState.eightBallTableForTier) {
    if (!RuleState.targetRoles.includes("black")) {
      RuleState.targetRoles.push("black");
    }
  }

  let tier = getTierOf(RuleState.currentStage);
  // (Bauhaus: one fixed light color per tier and a black frame, see THEME.tierFelts)

  PhysicsState.tableColor = getTierFelt(tier); // (Vault Mode's tiers borrow Classic's: see VAULT MODE'S TIERS)
  UIState.currentBorderColor = THEME.ink;
  UIState.darkBorderColor = THEME.ink;
  canvas.style.borderColor = UIState.currentBorderColor;
  canvas.style.boxShadow = "";
  UIState.isBorderDarkened = false;

  const isNullifierActive = DerivedState.isNullifierActive();

  let allModsToApply = [];
  CardState.activeCards.forEach((mod) => {
    if (isEffectivelyPaused(mod)) return;
    allModsToApply.push(mod);
  });
  // (a Vault or Extra Seat card works from the slot, see STASH ABILITIES)
  let slotCard = getSlotCardInPlay();
  if (slotCard && !isEffectivelyPaused(slotCard)) allModsToApply.push(slotCard);

  if (
    CardState.proposedCard &&
    !isNullifierActive &&
    !CardState.proposedCard.isBanned
  ) {
    if (!isEffectivelyPaused(CardState.proposedCard)) {
      allModsToApply.push(CardState.proposedCard);
    }
  }

  const tier1Mods = [];
  const tier2Mods = [];

  allModsToApply.forEach((modData) => {
    if (modData.id === "category_filter") {
      CardState.lingeringCategoryFilter =
        modData.targetCategory || "random";
    }
    if (modData.id === "max_new_mods") {
      CardState.lingeringMaxNewMods = true;
    }
    if (modData.id === "empty_slot_choices") {
      CardState.lingeringEmptySlotChoices = true;
    }
    if (modData.id === "new_color_filter") {
      CardState.lingeringNewColorFilter = true;
    }

    const modDef = CardLibrary.find((m) => m.id === modData.id);
    if (modDef) {
      if (modDef.priority === 2) tier2Mods.push(modDef);
      else tier1Mods.push(modDef);
    }
  });

  tier1Mods.forEach((mod) => mod.execute && mod.execute());

  if (RuleState.isHazardShuffled) {
    let picks = getHazardShuffle();
    RuleState.shuffledHazardId = picks[0];
    if (
      !RuleState.hazardShuffledAnnouncedThisStage &&
      !RuleState.isShopActive
    ) {
      RuleState.hazardShuffledAnnouncedThisStage = true;
      let rolled = getRolledHazards();
      let two = rolled.filter(Boolean).length > 1;
      let msgs = [];
      rolled.forEach((h, i) => {
        if (!h) return;
        if (!two) msgs.push(picks[i] ? `Hazard shuffled: ${hazardTitle(picks[i])}` : `Hazard ignored!`);
        else msgs.push(picks[i] ? `${hazardTitle(h)} shuffled: ${hazardTitle(picks[i])}` : `${hazardTitle(h)} ignored!`);
      });
      msgs.forEach((m, k) => setTimeout(() => addNotification(m), 1000 + k * 600));
    }
  }
  getActiveHazards().forEach((id) => {
    const hazardDef = HazardLibrary.find((h) => h.id === id);
    if (hazardDef && hazardDef.execute) hazardDef.execute();
  });
  sizeCanvas(); // (see SHARP DRAWING)

  const montyActive = allModsToApply.some((m) => m.id === "monty_hall");
  const fourPocketsActive =
    allModsToApply.some((m) => m.id === "four_pockets") ||
    DerivedState.isHazardActive("four_pockets");

  if (fourPocketsActive) {
    PhysicsState.activePockets = [
      { x: WIDTH / 2, y: 0, type: "side" },
      { x: WIDTH / 2, y: HEIGHT, type: "side" },
      { x: 0, y: HEIGHT / 2, type: "side" },
      { x: WIDTH, y: HEIGHT / 2, type: "side" }
    ];
  } else if (montyActive) {
    PhysicsState.activePockets = [
      { x: WIDTH / 2, y: 0, type: "side" },
      { x: 0, y: HEIGHT / 2, type: "side" },
      { x: WIDTH, y: HEIGHT / 2, type: "side" }
    ];
  } else {
    PhysicsState.activePockets = getBasePockets();
  }

  tier2Mods.forEach((mod) => mod.execute && mod.execute());

  const doublePocketsActive = allModsToApply.some(
    (m) => m.id === "double_pockets"
  );
  if (doublePocketsActive) {
    if (fourPocketsActive) {
      PhysicsState.activePockets = getBasePockets();
      PhysicsState.activePockets.push({ x: WIDTH / 2, y: 0, type: "side" });
      PhysicsState.activePockets.push({
        x: WIDTH / 2,
        y: HEIGHT,
        type: "side"
      });
    } else if (montyActive) {
      PhysicsState.activePockets = getBasePockets();
    }
  }

  if (PhysicsState.activePockets.length > 0) {
    let totalPockets = PhysicsState.activePockets.length;
    // (half the pockets are bad: an odd count's extra pocket is a safe one, in the player's favor. v53; it was a bad one)
    let safeCount = PhysicsState.isHungryPockets
      ? Math.ceil(totalPockets / 2)
      : totalPockets;

    // Seeded by run, table and pocket count, so every card refresh gives the same roles: bad pockets, the good / prize
    // pocket and Trivia's right answer stay put for the whole table
    let rolesRandom = createPRNG(RuleState.runSeed + RuleState.currentStage * 3331 + totalPockets * 17);
    let indices = Array.from({ length: totalPockets }, (_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      let j = Math.floor(rolesRandom() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }

    let safeIndices = new Set(indices.slice(0, safeCount));
    let goodIndex = indices[0];

    PhysicsState.activePockets.forEach((p, index) => {
      p.isSafe = safeIndices.has(index);
      p.isGood = index === goodIndex;
      p.isPrize = p.isGood;
    });
  }

  if (PhysicsState.isRedClothesline) {
    // (the run's seed too: with the table number alone, a given table had the same anchor in every run)
    let seededHash = RuleState.runSeed + RuleState.currentStage * 12345;
    let localRandom = createPRNG(seededHash);

    localRandom();
    localRandom();

    if (localRandom() > 0.5) {
      PhysicsState.clotheslineAnchor = {
        x: localRandom() * WIDTH,
        y: localRandom() > 0.5 ? 0 : HEIGHT
      };
    } else {
      PhysicsState.clotheslineAnchor = {
        x: localRandom() > 0.5 ? 0 : WIDTH,
        y: localRandom() * HEIGHT
      };
    }
  }

  const allBaseLabels = ["white", "red", "blue"];
  RuleState.penaltyRoles = allBaseLabels.filter(
    (role) =>
      !RuleState.targetRoles.includes(role) &&
      !RuleState.playerRoles.includes(role)
  );

  if (RuleState.isTriviaActive) {
    if (!RuleState.currentTrivia) {
      // The question drawn for a table is kept (by run and table number), so reopening the game before the table is
      // saved shows the same question. Questions come from an online quiz in the order it sends them, so unlike the
      // game's other rolls they can't be re-rolled the same way (see getStableRandom).
      let kept = null;
      try {
        kept = JSON.parse(localStorage.getItem("billiards_trivia_draw") || "null");
      } catch (err) {}
      if (kept && kept.runSeed === RuleState.runSeed && kept.stage === RuleState.currentStage) {
        RuleState.currentTrivia = kept.trivia;
      } else {
        let q = TriviaSys.getQuestion();
        if (q) {
          RuleState.currentTrivia = {
            question: TriviaSys.decodeB64(q.question),
            correctAnswer: TriviaSys.decodeB64(q.correct_answer),
            incorrectAnswers: q.incorrect_answers.map((a) =>
              TriviaSys.decodeB64(a)
            )
          };
          try {
            localStorage.setItem(
              "billiards_trivia_draw",
              JSON.stringify({
                runSeed: RuleState.runSeed,
                stage: RuleState.currentStage,
                trivia: RuleState.currentTrivia
              })
            );
          } catch (err) {}
        }
      }
    }

    if (RuleState.currentTrivia && PhysicsState.activePockets.length > 0) {
      let correctAnswer = RuleState.currentTrivia.correctAnswer;
      let incorrectAnswers = [...RuleState.currentTrivia.incorrectAnswers];
      let answersRandom = createPRNG(RuleState.runSeed + RuleState.currentStage * 4441); // (same answers on every refresh)

      for (let i = incorrectAnswers.length - 1; i > 0; i--) {
        let j = Math.floor(answersRandom() * (i + 1));
        [incorrectAnswers[i], incorrectAnswers[j]] = [
          incorrectAnswers[j],
          incorrectAnswers[i]
        ];
      }

      let safePocket = PhysicsState.activePockets.find((p) => p.isGood);
      if (safePocket) {
        safePocket.triviaAnswer = correctAnswer;
        safePocket.isCorrect = true;
      }

      let ansIdx = 0;
      PhysicsState.activePockets.forEach((p) => {
        if (!p.isGood) {
          p.triviaAnswer = incorrectAnswers[ansIdx % incorrectAnswers.length];
          p.isCorrect = false;
          ansIdx++;
        }
      });
    }
  }

  if (DerivedState.isPocketMissilesActive()) {
    let targetPockets = PhysicsState.activePockets.filter(
      (p) => !p.type.startsWith("shop") && !p.isMontyClosed && !p.isMontyTested
    );

    let pocketCount = targetPockets.length;
    let offset = (pocketCount - 6) * (25 / 6);

    let scaledDist = Math.max(50, BaseConfig.POCKET_MISSILE_ZONE_DIST - offset);
    let scaledRad = Math.max(
      30,
      BaseConfig.POCKET_MISSILE_ZONE_RADIUS - offset
    );

    const zoneDistance = scaledDist * BaseConfig.CHUNK_SCALE;
    const zoneRadius = scaledRad * BaseConfig.CHUNK_SCALE;

    PhysicsState.pocketMissileZones = targetPockets.map((p) => {
      let normal = getPocketInwardNormal(p.x, p.y);
      return {
        x: p.x + normal.x * zoneDistance,
        y: p.y + normal.y * zoneDistance,
        radius: zoneRadius,
        origin: { x: p.x, y: p.y },
        flashState: 0,
        hasTarget: false,
        warmup: 0,
        hasFired: false
      };
    });
  } else {
    PhysicsState.pocketMissileZones = [];
  }

  addHolesToPockets(); // (holes come last: no trivia, Monty Hall or missile zones on them, see BLUE HOLES)

  renderUI();
  syncBallSizesToCards();
}

// (A trick shot's +duration goes to the cards in the hand only, never to the stash card: decided, don't change.)
function applyTrickShotRewards(winningPocketPos) {
  // (play log: tr = rewarded, tr- = a trick shot that got nothing because of the "Trick shots don't give rewards" hazard)
  PlayLog.flag(DerivedState.isHazardActive("no_trick_rewards") ? "tr-" : "tr");
  RuleState.trickShotRewardedThisStage = true;

  if (!DerivedState.isHazardActive("no_trick_rewards")) {
    let bonusAmount = BaseConfig.COMBO_BONUS;

    CardState.activeCards.forEach((mod) => {
      mod.ttl += bonusAmount;
    });

    let mult = DerivedState.getIncomeMultiplier();
    let cashReward = 1 * mult;
    addCash(cashReward);

    if (winningPocketPos) {
      spawnCurrencyFlyer(winningPocketPos.x, winningPocketPos.y, cashReward);
    } else {
      spawnCurrencyFlyer(WIDTH / 2, HEIGHT / 2, cashReward);
    }

    renderUI();
    triggerComboPopups(bonusAmount);

    const isNullifierActive = DerivedState.isNullifierActive();
    let comboChooserActive =
      checkCardActive("combo_chooser") &&
      !(
        isNullifierActive &&
        CardState.activeCards.some(
          (m) => m.id === "combo_chooser" && m.newlyLockedThisStage
        )
      );

    if (comboChooserActive) {
      CardState.comboChoicePending = true;
    }
  }

  AudioSys.playSFX("trick_shot");
  // The won table was saved the moment it was won, before these rewards: save it again so a reload keeps them
  // (and moves on with the same card choice, see getStableRandom)
  if (RuleState.winType !== null && !RuleState.isShopActive) savePendingWin();
}

function tickActiveCards(isStageAdvance) {
  let currentMaxTtl = getCurrentMaxTtl();
  const freezeActive = DerivedState.isFreezeActive();

  // A recharging stash card gains duration each table like a recharging hand card. (A stash card never counts down
  // here: it does nothing while it waits. The abilities whose card counts down, The Sponge, The Hourglass and The
  // Breaker, do it themselves as the table ends: see STASH ABILITIES. See getScrappableCards.)
  // A Charger slot (The Boiler) charges its card faster: BOILER_CHARGE a table (see STASH ABILITIES). (Never past the
  // cap, and never down: a card already above the cap, say under the "2 lower" hazard, keeps its duration.)
  if (
    CardState.heldCard &&
    isStageAdvance &&
    (getStashAbility() === "charger" || isEffectivelyPaused(CardState.heldCard))
  ) {
    let held = CardState.heldCard;
    let charge = getStashAbility() === "charger" ? BOILER_CHARGE : 1;
    held.ttl = Math.max(held.ttl, Math.min(held.ttl + charge, currentMaxTtl));
  }

  // (The Extra Seat's card counts down with the hand, exactly like a hand card: a paused one recharges in the block
  // above instead. It leaves below, the same way a hand card does.)
  let seat = getExtraSeatCard();
  [...CardState.activeCards, ...(seat ? [seat] : [])].forEach((mod) => {
    if (isEffectivelyPaused(mod)) {
      if (isStageAdvance && mod !== seat) {
        // (never down: a card already above the cap keeps its duration)
        mod.ttl = Math.max(mod.ttl, Math.min(mod.ttl + 1, currentMaxTtl));
      }
    } else {
      if (isStageAdvance && mod.id === "investment_mod") {
        mod.investmentValue =
          (mod.investmentValue || BaseConfig.INVESTMENT_BASE_VALUE) +
          BaseConfig.INVESTMENT_BASE_VALUE;
      }
      if (mod.ttl > 0) {
        mod.ttl--;
      }
    }
  });

  CardState.activeCards = CardState.activeCards.filter(
    (mod) => {
      let keep = true;
      if (mod.id === "freeze_mods" && mod.ttl <= 0) keep = false;
      else if (freezeActive) {
        mod.queuedForRemoval = false;
        keep = true;
      } else if (mod.queuedForRemoval) keep = false;
      else if (mod.ttl > 0) keep = true;
      else keep = false;

      if (!keep) handleCardRemoval(mod);
      return keep;
    }
  );
  if (seat && CardState.heldCard === seat) {
    let keep = seat.id === "freeze_mods" && seat.ttl <= 0 ? false : freezeActive ? true : seat.ttl > 0;
    if (!keep) {
      CardState.heldCard = null;
      handleCardRemoval(seat);
    }
  }

  const hasPauseMod =
    getCardsInPlay().some((m) => m.id === "pause_mod") ||
    (CardState.proposedCard &&
      CardState.proposedCard.id === "pause_mod" &&
      CardState.proposedCard.isKept);

  if (!hasPauseMod) {
    CardState.activeCards.forEach((mod) => {
      mod.isPaused = false;
    });
    if (CardState.heldCard) CardState.heldCard.isPaused = false;
  }
}

function getDynamicProperties() {
  return {
    ballRadius: BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE,
    pocketRadius:
      BaseConfig.POCKET_RADIUS *
      BaseConfig.CHUNK_SCALE *
      PhysicsState.pocketScaleMultiplier,
    wallGap:
      BaseConfig.WALL_GAP *
      BaseConfig.CHUNK_SCALE *
      PhysicsState.pocketScaleMultiplier,
    wallThickness: BaseConfig.WALL_THICKNESS * BaseConfig.CHUNK_SCALE
  };
}

function getRadiusForClass(sizeClass) {
  let baseRadius = BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE;

  if (sizeClass <= 1) {
    return baseRadius * 0.7;
  } else if (sizeClass === 2) {
    return baseRadius * 1.0;
  } else if (sizeClass === 3) {
    return baseRadius * 1.4;
  } else {
    return baseRadius * 2.0;
  }
}

// A blue hole's size: its blue ball's size (BLUE_HOLE_SIZE times it, stored with the hole), grown with the pockets by
// "Pockets are larger" only (Monty Hall's larger pockets leave holes as they are). Every hole size is read through here.
function holeRadius(hole) {
  return hole.radius * (PhysicsState.holeScaleMultiplier || 1);
}

function getPocketRadius(pocket) {
  if (pocket.isHole) return holeRadius(pocket); // (a hole is its blue ball's size, grown with the pockets: see BLUE HOLES)
  const props = getDynamicProperties();
  return pocket.type === "side" || pocket.type.startsWith("shop")
    ? props.pocketRadius * BaseConfig.SIDE_POCKET_RATIO
    : props.pocketRadius;
}

// A shop card pocket's place in CardState.shopMods (shop_mod_1 is 0...), or -1 for any other pocket
function shopCardIndex(p) {
  return p && p.type && p.type.startsWith("shop_mod_") ? parseInt(p.type.slice(9), 10) - 1 : -1;
}
// Whether a shop pocket can be used right now. One that can't is crossed out (see drawPockets) and isn't a pocket at
// all: the cue ball rolls over it (see getPocketAt).
function isShopPocketAvailable(p) {
  const pricing = DerivedState.getShopPricing();
  const cash = RuleState.blueCurrency;
  let i = shopCardIndex(p);
  if (i >= 0) {
    return !!CardState.shopMods[i] && cash >= pricing.randomModCost && CardState.activeCards.length < getHandSize();
  }
  switch (p.type) {
    case "shop_scrap":
      return getScrappableCards().length > 0; // (the stash card counts, see getScrappableCards)
    case "shop_top_up":
      return cash >= pricing.topUpCost && getScrappableCards().some((m) => m.ttl < getCurrentMaxTtl());
    case "shop_spare":
      return !areSparesClosed() && cash >= pricing.spareCost; // (out of stock after Endless's Lap 1: NO MORE SPARE SHOTS)
    case "shop_ban":
      return cash >= pricing.banSlotCost;
    default:
      return true; // (the exit, and the main menu's other pockets)
  }
}

// Whether a ball over pocket p drops in: not a closed pocket or a ghost hole (see CLOSED POCKETS: BARRIERS), and a ball
// no bigger than the pocket (a hole takes balls up to its own size: see BLUE HOLES)
function canDropIntoPocket(b, p) {
  if (isPocketLocked(p) || isHoleInactive(p)) return false;
  return b.customRadius <= (p.isHole ? holeRadius(p) + 0.5 : getPocketRadius(p) * 0.65);
}
// ---- SLOW BALLS: A SHOT ISN'T OVER WHILE A BALL IS STILL ROLLING IN. A ball counts as stopped below a crawl
// (REST_SPEED), but a crawling ball still rolls a little further before it really stops: each physics step takes
// frictionAir off its speed, so it goes about speed x (1 - frictionAir) / frictionAir further, ~8 table units at the
// crawl. If that would carry it into a pocket it can drop into, it isn't stopped yet: the shot waits for it to drop in
// (a spare shot used to be charged for the shot, then the ball rolled in). Any other crawling ball is stopped dead
// once the shot is judged (see evaluateShotCompletion), so nothing creeps on after it.
const REST_SPEED = 0.1;
function willRollIntoPocket(b) {
  if (!(b.speed > 0.002) || b.isStatic || b.isSquare || b.isWeaponBullet) return false;
  if (RuleState.ghostRoles.includes(b.label)) return false;
  if ((RuleState.isWhiteIgnore && b.label === "white") || (RuleState.isBlueIgnore && b.label === "blue")) return false;
  const player = PhysicsState.balls.find((cb) => RuleState.playerRoles.includes(cb.label));
  if (player && player.stuckTo && player.stuckTo.has(b)) return false; // (carried by the sticky cue ball)
  const f = b.frictionAir > 0.0005 ? b.frictionAir : 0;
  const reach = f ? Math.min(160, (b.speed * (1 - f)) / f) : 160;
  const dx = b.velocity.x / b.speed;
  const dy = b.velocity.y / b.speed;
  for (let d = 0; d <= reach + 0.01; d += 2) {
    const x = b.position.x + dx * Math.min(d, reach);
    const y = b.position.y + dy * Math.min(d, reach);
    const p = getPocketAt(x, y);
    if (p && canDropIntoPocket(b, p)) return true;
  }
  return false;
}
function getPocketAt(x, y, extraRadius = 0) {
  for (let p of PhysicsState.activePockets) {
    if (p.type.startsWith("shop") && !isShopPocketAvailable(p)) continue;

    let currentPocketRadius = getPocketRadius(p);
    if (p.isHole && p.isSquare) {
      // (a square hole, from "Blue balls become walls": the point is inside the square)
      if (Math.abs(x - p.x) < currentPocketRadius + extraRadius && Math.abs(y - p.y) < currentPocketRadius + extraRadius) {
        return p;
      }
      continue;
    }
    if (Math.hypot(x - p.x, y - p.y) < currentPocketRadius + extraRadius) {
      return p;
    }
  }
  return null;
}

function getPocketInwardNormal(px, py) {
  const isLeft = px < 50;
  const isRight = px > WIDTH - 50;
  const isTop = py < 50;
  const isBottom = py > HEIGHT - 50;

  let nx = 0;
  let ny = 0;

  if (isLeft) nx = 1;
  else if (isRight) nx = -1;

  if (isTop) ny = 1;
  else if (isBottom) ny = -1;

  const length = Math.hypot(nx, ny);
  if (length === 0) return { x: 0, y: 0 };

  return { x: nx / length, y: ny / length };
}

// ---- The DURATION CAP: the most duration a card is ever GIVEN: a new card's roll (2 up to the cap), recharges (the
// shop, the 8 ball, the recharge-all ban card), the Charger, cards that come "at full duration". It starts at
// START_DURATION_CAP and only rises when the player picks "Duration cap +2" at a tier start; there's no upper limit
// (older "legacy" runs: it still rises by 1 each tier by itself, up to MAX_MOD_DURATION). It is not a ceiling on a
// card's duration: a trick shot's +duration can take a card past it, and nothing ever LOWERS a card that's above it
// (say after the "2 lower this tier" hazard): everything that fills a card up to the cap leaves such a card alone.
function getCurrentMaxTtl() {
  // (the run's mode sets it: see RUN RULES. Vault Mode: set by the tier, see VAULT MODE'S TIERS.)
  let cap = getRunRules().durationCap();
  // "Your duration cap is 2 lower this tier" hazard
  if (isPreviousTierCapsActive()) cap = Math.max(2, cap - 2);
  return cap;
}
// ---- Hand size: how many hand slots are unlocked (up to BaseConfig.HAND_SIZE). Picked up at tier starts.
// (Vault Mode's hand slots and duration cap come from the tier, see VAULT MODE'S TIERS. In the shop the table count has
// already moved on to the next tier, but the shop is still the finished tier's: its values until the next tier starts.)
function getVaultSetTier() {
  let tier = getTierOf(Math.max(1, RuleState.currentStage));
  return RuleState.isShopActive ? Math.max(0, tier - 1) : tier;
}
function getHandSize() {
  return getRunRules().handSize(); // (see RUN RULES)
}
// The hand slots drawn (unlocked or not): Classic's 5, or 6 once an Endless run has a 6th (see ENDLESS). With 6 the
// hand's two rows hold 3 each, the front row at the back row's size so three fit across (see .is-three in style.css).
function getHandSlotCount() {
  return Math.max(BaseConfig.HAND_SIZE, Math.min(ENDLESS_MAX_HAND_SLOTS, getHandSize()));
}

function isPreviousTierCapsActive() {
  return (
    !RuleState.isShopActive &&
    DerivedState.isHazardActive("previous_tier_caps")
  );
}

function getMaxBans() {
  return BaseConfig.MAX_BANS + (RuleState.extraBanSlots || 0);
}

function getPocketTargetPoint(p, safeRad) {
  let pr = getPocketRadius(p) * 0.65;
  let j1, j2;

  if (p.x === 0 && p.y === 0) {
    j1 = { x: pr, y: 0 };
    j2 = { x: 0, y: pr };
  } else if (p.x === WIDTH && p.y === 0) {
    j1 = { x: WIDTH - pr, y: 0 };
    j2 = { x: WIDTH, y: pr };
  } else if (p.x === 0 && p.y === HEIGHT) {
    j1 = { x: pr, y: HEIGHT };
    j2 = { x: 0, y: HEIGHT - pr };
  } else if (p.x === WIDTH && p.y === HEIGHT) {
    j1 = { x: WIDTH - pr, y: HEIGHT };
    j2 = { x: WIDTH, y: HEIGHT - pr };
  } else if (p.x === 0) {
    j1 = { x: 0, y: p.y - pr };
    j2 = { x: 0, y: p.y + pr };
  } else if (p.x === WIDTH) {
    j1 = { x: WIDTH, y: p.y - pr };
    j2 = { x: WIDTH, y: p.y + pr };
  } else if (p.y === 0) {
    j1 = { x: p.x - pr, y: 0 };
    j2 = { x: p.x + pr, y: 0 };
  } else if (p.y === HEIGHT) {
    j1 = { x: p.x - pr, y: HEIGHT };
    j2 = { x: p.x + pr, y: HEIGHT };
  } else {
    j1 = { x: p.x, y: p.y };
    j2 = { x: p.x, y: p.y };
  }

  let getSafePoint = (jx, jy) => {
    let sx = jx;
    let sy = jy;
    if (jx === 0) sx += safeRad;
    if (jx === WIDTH) sx -= safeRad;
    if (jy === 0) sy += safeRad;
    if (jy === HEIGHT) sy -= safeRad;
    return { x: sx, y: sy };
  };

  let sj1 = getSafePoint(j1.x, j1.y);
  let sj2 = getSafePoint(j2.x, j2.y);

  return {
    x: (sj1.x + sj2.x) / 2,
    y: (sj1.y + sj2.y) / 2
  };
}

function saveProgress(force = false) {
  // A winning shot's rewards are credited right away, but the move to the
  // next table is only saved once that table is set up. Skipping saves in
  // between stops a reload from replaying the table with the rewards kept.
  if (!force && UIState.isTransitioning && RuleState.winType !== null) return;
  // During a penalty's pause the table is half-way through being reset (the scratched cue ball may be gone); a save
  // now would keep that broken table. A reload during the pause replays the penalty instead (chargeInterruptedShot).
  if (!force && UIState.isPenaltyPending) return;
  // The main menu is no run: nothing to save, and a save would make the game reopen into a run (see THE MAIN MENU)
  if (UIState.isMainMenu) return;

  try {
    // Everything is collected here and written in one step at the end (see SaveStore)
    const out = {};
    const put = (key, value) => {
      out[key] = String(value);
    };
    put("billiards_banned_card_values", JSON.stringify(RuleState.bannedCardValues || {}));
    put("billiards_rolled_hazards", JSON.stringify(RuleState.rolledHazards || null));
    put("billiards_table_holes", JSON.stringify(RuleState.tableHoles || []));
    put("billiards_banned_hazard_slots", JSON.stringify(RuleState.bannedHazardSlots || []));

    put("billiards_stage", RuleState.currentStage.toString());
    put("billiards_strokes", RuleState.shots.toString());
    put(
      "billiards_stage_shots",
      (RuleState.currentStageShots || 0).toString()
    );
    put(
      "billiards_free_shot_used",
      (!!RuleState.freeShotUsedThisStage).toString()
    );
    put(
      "billiards_shuffles_left",
      (RuleState.shufflesRemaining ?? 2).toString()
    );
    put(
      "billiards_first_shot_taken",
      (!!RuleState.hasTakenFirstShotThisStage).toString()
    );
    put("billiards_ban_bullets_fired", (!!RuleState.banBulletsFired).toString());
    put("billiards_cue_placed", (!!RuleState.cueBallPlacedThisStage).toString());
    put("billiards_progression", RuleState.progression);
    put("billiards_run_mode", RuleState.runMode || "classic");
    put("billiards_vault_card", RuleState.vaultModeCard || "");
    put("billiards_hand_size", String(RuleState.handSize));
    put("billiards_duration_cap", String(RuleState.durationCap));
    put("billiards_stash_ability", RuleState.stashAbility || "none");
    put("billiards_tier_offer_bag", JSON.stringify(RuleState.tierOfferBag || null));
    put("billiards_sponge_claim", JSON.stringify(RuleState.spongeClaim || null));
    put("billiards_lap_perks", JSON.stringify(RuleState.lapPerks || []));
    put("billiards_bonus_disabled", String(!!RuleState.bonusSlotDisabled));
    put("billiards_lap_hazard_start", String(RuleState.lapHazardStart || 0));
    put("billiards_lap_started", String(RuleState.lapStartedAt || 0));
    put("billiards_endless_best_start", String(RuleState.endlessBestAtStart || 0));
    put("billiards_last_spare_loss", JSON.stringify(RuleState.lastSpareLoss || null));
    put("billiards_endless_from_classic", String(!!RuleState.endlessFromClassic));
    put("billiards_keep_going_ms", String(RuleState.keepGoingPlayMs || 0));
    put("billiards_tier_extra_hazards", JSON.stringify(RuleState.tierExtraHazards || []));
    put("billiards_pockets_unlocked", String(!!PhysicsState.isTargetUnlocked));
    put(
      "billiards_extra_ban_slots",
      (RuleState.extraBanSlots || 0).toString()
    );
    put(
      "billiards_shots_remaining",
      RuleState.shotsRemaining.toString()
    );
    put("billiards_run_ended", RuleState.runEnded.toString());
    put("billiards_run_won", RuleState.runWon.toString());
    put("billiards_run_seed", RuleState.runSeed.toString());
    put("billiards_play_time", Math.round(getRunPlayMs()).toString());
    put("billiards_spares_lost_table", String(RuleState.sparesLostThisTable || 0));
    put(
      "billiards_mod_usage",
      JSON.stringify(RuleState.modUsageTracker) || "{}"
    );
    put(
      "billiards_run_mod_ticks",
      JSON.stringify(RuleState.currentRunModTicks) || "{}"
    );
    put(
      "billiards_tier_ratio_history",
      JSON.stringify(RuleState.tierRatioHistory) || "[]"
    );
    put(
      "billiards_blues",
      RuleState.totalBluesSunk.toString()
    );
    put(
      "billiards_currency",
      RuleState.blueCurrency.toString()
    );
    put(
      "billiards_currency_earned",
      RuleState.currencyEarnedThisRun.toString()
    );
    put(
      "billiards_no_scratch_cur",
      RuleState.currentNoScratchStreak.toString()
    );
    put(
      "billiards_no_scratch_max",
      RuleState.longestNoScratchStreak.toString()
    );
    put(
      "billiards_hio_cur",
      RuleState.currentHoleInOneStreak.toString()
    );
    put(
      "billiards_hio_max",
      RuleState.longestHoleInOneStreak.toString()
    );
    put(
      "billiards_trivia_correct",
      RuleState.triviaCorrectTotal.toString()
    );
    put(
      "billiards_trivia_wrong",
      RuleState.triviaWrongTotal.toString()
    );
    put(
      "billiards_banned_cards",
      JSON.stringify(RuleState.bannedCards)
    );
    put(
      "billiards_deleted_mods",
      JSON.stringify(RuleState.deletedMods)
    );

    put(
      "billiards_active_mods",
      JSON.stringify(CardState.activeCards) || "[]"
    );
    put(
      "billiards_pending_mods",
      JSON.stringify(CardState.pendingCards) || "[]"
    );
    put(
      "billiards_proposed_mod",
      JSON.stringify(CardState.proposedCard) || "null"
    );
    put(
      "billiards_held_mod",
      JSON.stringify(CardState.heldCard) || "null"
    );
    // (a card choice earned by the winning trick shot, given when the next table's card is drawn)
    put(
      "billiards_combo_choice_pending",
      CardState.comboChoicePending ? "true" : "false"
    );
    put(
      "billiards_shop_mods",
      JSON.stringify(CardState.shopMods) || "[]"
    );
    put(
      "billiards_shop_next",
      RuleState.isShopNext.toString()
    );
    put(
      "billiards_shop_active",
      RuleState.isShopActive.toString()
    );
    put(
      "billiards_lost_spare",
      RuleState.hasLostSpareThisRun.toString()
    );
    put("billiards_saved_state_exists", "true");

    put(
      "billiards_run_hazards",
      JSON.stringify(RuleState.runHazards)
    );
    put(
      "billiards_banned_hazards",
      JSON.stringify(RuleState.bannedHazards)
    );
    put("billiards_table_hazards", JSON.stringify(getRolledHazards())); // (see loadTableHazards)
    put("billiards_preview_hazards", JSON.stringify(RuleState.previewedNextHazards || null));
    put("billiards_hazard_shuffle", JSON.stringify(RuleState.hazardShuffle || null));
    put(
      "billiards_preview_hazard",
      RuleState.previewedNextHazard || ""
    );
    put(
      "billiards_eight_ball_table",
      RuleState.eightBallTableForTier === null
        ? ""
        : RuleState.eightBallTableForTier.toString()
    );

    put(
      "billiards_crystal_growing",
      RuleState.isCrystalGrowing.toString()
    );
    put(
      "billiards_crystal_value",
      RuleState.crystalValue.toString()
    );
    put(
      "billiards_crystal_size",
      RuleState.crystalSize.toString()
    );
    put(
      "billiards_ban_money_val",
      RuleState.banForMoneyGlobalValue.toString()
    );
    put(
      "billiards_color_tax",
      RuleState.colorTaxHazardColor || ""
    );

    put(
      "billiards_red_is_cue_consumed",
      RuleState.redIsCueConsumed.toString()
    );

    put(
      "billiards_last_hazard",
      RuleState.lastActiveHazardId || ""
    );
    put("billiards_last_hazards", JSON.stringify(RuleState.lastActiveHazardIds || []));

    put(
      "billiards_final_score",
      RuleState.finalScore.toString()
    );

    put(
      "billiards_called_pocket",
      JSON.stringify(RuleState.calledPocket)
    );
    put(
      "billiards_call_shot_consumed",
      RuleState.callShotConsumedThisStage.toString()
    );
    put(
      "billiards_current_trivia",
      JSON.stringify(RuleState.currentTrivia) || "null"
    );

    put(
      "billiards_scorch_nodes",
      JSON.stringify(UIState.scorchNodes) || "[]"
    );
    put(
      "billiards_carried_scorch",
      JSON.stringify(RuleState.carriedScorchNodes) || "[]"
    );

    const ballData = createTableSnapshot(PhysicsState.balls);

    if (!UIState.isTransitioning || RuleState.winType === null) {
      put("billiards_table_state", JSON.stringify(ballData));
    }

    put(
      "billiards_initial_table_state",
      JSON.stringify(PhysicsState.initialTableSnapshot)
    );
    put(
      "billiards_start_deal",
      JSON.stringify({
        stage: RuleState.startDealStage,
        deal: RuleState.startDeal || null,
        scorch: RuleState.startScorchNodes || []
      })
    );
    put(
      "billiards_pockets_state",
      JSON.stringify(PhysicsState.activePockets)
    );
    SaveStore.writeAll(out);
    UIState.lastSaveShownAt = performance.now(); // (the save icon: see drawSaveIndicator)
    // Saved with no shot in flight: the last shot's outcome is in this save, so it no longer needs charging on a
    // reload (cleared only once the save has gone through)
    if (!PhysicsState.shotInFlight) clearShotInProgress();
  } catch (e) {
    console.error("Failed to save progress", e);
  }
}

function renderUI() {
  const newModSlot = document.getElementById("new-mod-slot");
  const holdSlot = document.getElementById("hold-slot");
  const backRow = document.getElementById("hand-back-row");
  const frontRow = document.getElementById("hand-front-row");

  if (newModSlot) newModSlot.innerHTML = "";
  if (holdSlot) holdSlot.innerHTML = "";
  if (backRow) backRow.innerHTML = "";
  if (frontRow) frontRow.innerHTML = "";

  const isNullifierActive = DerivedState.isNullifierActive();
  const currentBanCost = DerivedState.getBanCost();
  const freezeActive = DerivedState.isFreezeActive();

  renderHandRows(backRow, frontRow, freezeActive);

  // 3. Action Buttons & Logic
  const lockBtn = document.getElementById("lock-btn");
  const banBtn = document.getElementById("ban-btn");
  const shuffleBtn = document.getElementById("shuffle-btn");

  const totalLocked =
    CardState.activeCards.filter((m) => !m.queuedForRemoval).length +
    CardState.pendingCards.length;

  // "HAND (x/5)" label: same count the Take / Use buttons check (hand cards plus
  // a stash card waiting to join), out of BaseConfig.HAND_SIZE
  const handLabel = document.getElementById("hand-label");
  if (handLabel) handLabel.textContent = `HAND (${totalLocked}/${getHandSize()})`;
  renderHandStrip(totalLocked); // (the minimized hand: see THE MINIMIZED HAND)

  renderShuffleButton(shuffleBtn);

  renderBonusSlot(holdSlot);

  renderNewCardAndButtons(newModSlot, lockBtn, banBtn, totalLocked, isNullifierActive, currentBanCost);
}

// The hand: its cards dealt into the back and front rows, then every hand slot outlined (see renderUI)
function renderHandRows(backRow, frontRow, freezeActive) {
  // 1. Gather & Sort Hand Cards (Only Active cards now; Pending is handled in the Hold slot)
  let handCards = [];

  [...CardState.activeCards].reverse().forEach((mod) => {
    handCards.push({ mod: mod, status: "active" });
  });

  // 2. Distribute Cards to the Hand Rows (3 in back, up to 2 in front: 3 with a 6th slot)
  handCards.forEach((item, index) => {
    const mod = item.mod;
    const isLocked = freezeActive && mod.id !== "freeze_mods";

    let cardEl = createCardDOM(mod, item.status);

    if (isLocked) {
      let titleEl = cardEl.querySelector(".mod-card-title");
      if (titleEl) titleEl.innerText = "🔒 " + titleEl.innerText;
    }

    if (UIState.poppingModId === mod.id) {
      cardEl.classList.add("mod-pop");
    }

    if (item.status === "active" && !mod.queuedForRemoval && !mod.isPaused) {
      if (mod.ttl === 0) {
        cardEl.style.filter = "brightness(0.5) grayscale(0.8)";
      } else if (mod.ttl === 1) {
        let ttlEl = cardEl.querySelector(".mod-ttl");
        if (ttlEl) ttlEl.classList.add("mod-wiggle");
      }
    }

    if (index < 3) {
      if (backRow) backRow.appendChild(cardEl);
    } else {
      if (frontRow) frontRow.appendChild(cardEl);
    }
  });

  // 2b. Empty hand slots: all the hand's slots are always outlined (5, or 6 in an Endless run with a 6th: see
  // getHandSlotCount), so the player can see how many there can be. Unlocked ones are a dashed outline; ones not
  // unlocked yet (picked up at tier starts) are greyed with a lock.
  if (frontRow) frontRow.classList.toggle("is-three", getHandSlotCount() > 5);
  for (let index = handCards.length; index < getHandSlotCount(); index++) {
    let slotEl = document.createElement("div");
    let isLocked = index >= getHandSize();
    slotEl.className = "hand-slot" + (isLocked ? " hand-slot-locked" : "");
    if (isLocked) slotEl.innerHTML = LOCK_ICON_HTML;
    slotEl.title = isLocked
      ? getLapOf(RuleState.currentStage) > 0
        ? "Locked: a lap perk can add a hand slot"
        : "Locked: unlock more hand slots at the start of a tier"
      : "Empty hand slot";
    if (index < 3) {
      if (backRow) backRow.appendChild(slotEl);
    } else {
      if (frontRow) frontRow.appendChild(slotEl);
    }
  }

}

// ---- THE ACTION BUTTONS' LABELS: each button carries two, and CSS shows one: the full label ("← Take this ($3)"),
// and for the minimized hand's narrow buttons a short one on two lines, the arrow and any price over one word ("← $3"
// over "TAKE"; see THE MINIMIZED HAND). Every label the Take, Ban and Shuffle buttons show is set here.
const SHUFFLE_BUTTON_ICON =
  '<svg class="ab-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M0.5 3H2.6L7.2 9H8.6M0.5 9H2.6L7.2 3H8.6" ' +
  'fill="none" stroke="currentColor" stroke-width="1.5"></path><path d="M8.4 0.9 11.8 3 8.4 5.1ZM8.4 6.9 11.8 9 ' +
  '8.4 11.1Z" fill="currentColor"></path></svg>';
function setActionButtonLabel(btn, full, shortTop, shortWord) {
  if (!btn) return;
  btn.innerHTML =
    `<span class="ab-full">${full}</span>` +
    `<span class="ab-short" aria-hidden="true"><span class="ab-top">${shortTop}</span>` +
    `<span class="ab-word">${shortWord}</span></span>`;
  btn.setAttribute("aria-label", full.replace(/^← /, ""));
}
function setTakeButtonLabel(btn, keepCost) {
  // (keepCost: the price under "The Take button costs cash", or null)
  setActionButtonLabel(btn, `← Take this${keepCost !== null ? ` ($${keepCost})` : ""}`, keepCost !== null ? `← $${keepCost}` : "←", "Take");
}
function setBanButtonLabel(btn, banCost) {
  setActionButtonLabel(btn, `← Ban this ($${banCost})`, `← $${banCost}`, "Ban");
}

// The Shuffle button (see renderUI)
function renderShuffleButton(shuffleBtn) {
  if (shuffleBtn) {
    const reshuffleActive =
      getCardsInPlay().some(
        (m) =>
          m.id === "table_reshuffle" &&
          !m.queuedForRemoval &&
          !isEffectivelyPaused(m)
      ) ||
      (CardState.proposedCard &&
        CardState.proposedCard.id === "table_reshuffle" &&
        !CardState.proposedCard.isBanned &&
        !isEffectivelyPaused(CardState.proposedCard));

    if (reshuffleActive && !RuleState.isShopActive) {
      shuffleBtn.style.display = "block";
      setActionButtonLabel(
        shuffleBtn,
        `Shuffle (${RuleState.shufflesRemaining})`,
        `${SHUFFLE_BUTTON_ICON}${RuleState.shufflesRemaining}`,
        "Shuffle"
      );
      shuffleBtn.disabled =
        RuleState.shufflesRemaining <= 0 ||
        RuleState.hasTakenFirstShotThisStage ||
        RuleState.runEnded;
    } else {
      shuffleBtn.style.display = "none";
    }
  }
}

// The bonus slot: its label (its ability), the lock while it's locked, and its card (see renderUI)
function renderBonusSlot(holdSlot) {
  // 4. Held Mod & Hold Button Logic
  // The slot's label and tip say what its ability does (see STASH ABILITIES)
  // (the label always says BONUS: the ability's name is on the slot's sleeve, below, which explains it when tapped)
  const stashLabel = document.getElementById("stash-label");
  const slotTip = RuleState.bonusSlotDisabled
    ? "The bonus slot is disabled for the rest of the run (a lap's drawback)"
    : isStashSlotLocked()
      ? "The bonus slot: choose its ability at the start of Tier 3 to unlock it"
      : STASH_ABILITY_DEFS[getStashAbility()].rule;
  if (stashLabel) {
    stashLabel.textContent = "BONUS";
    stashLabel.title = slotTip;
  }
  if (holdSlot) holdSlot.title = slotTip;
  // (locked before Tier 3, and The Sponge's slot once it's used up for the tier, see isSpongeSpent. The sleeve says when
  // it unlocks.)
  const spongeSpent = isSpongeSpent();
  const slotClosed = isStashSlotLocked() || spongeSpent;
  if (holdSlot) {
    holdSlot.classList.toggle("is-locked", slotClosed);
    if (spongeSpent) holdSlot.title = `${STASH_ABILITY_DEFS.sponge.name} is used up for now. ${getSpongeLockText()}.`;
  }
  if (holdSlot && slotClosed && !CardState.heldCard) {
    let lockedEl = document.createElement("div");
    lockedEl.className = "stash-slot-locked";
    lockedEl.innerHTML = LOCK_ICON_HTML;
    holdSlot.appendChild(lockedEl);
  }

  if (CardState.heldCard) {
    let cardEl = createCardDOM(CardState.heldCard, "held");
    if (isEffectivelyPaused(CardState.heldCard)) {
      // (recharging in the stash: it gains duration each table, see getScrappableCards)
      let banner = document.createElement("div");
      banner.className = "mod-status-banner banner-recharging";
      banner.innerText = "RECHARGING";
      cardEl.appendChild(banner);
    }
    if (holdSlot) holdSlot.appendChild(cardEl);
  } else if (CardState.pendingCards.length > 0) {
    // Render the used stash card in the hold slot with a TAKEN banner
    let pendingMod = CardState.pendingCards[0];
    let cardEl = createCardDOM(pendingMod, "active");

    cardEl.style.boxShadow = "4px 4px 0 " + THEME.ink;

    let banner = document.createElement("div");
    banner.className = "mod-status-banner banner-kept";
    banner.innerText = "TAKEN";
    cardEl.appendChild(banner);

    if (holdSlot) holdSlot.appendChild(cardEl);
  }

  // The slot's sleeve, the pocket the slot card peeks out of: its ability's icon and name (or when it unlocks). Tapping
  // it explains the ability (see showBonusSlotInfo).
  if (holdSlot) {
    let sleeve = document.createElement("button");
    sleeve.type = "button";
    sleeve.className = "bonus-sleeve" + (slotClosed ? " is-locked" : "");
    sleeve.setAttribute("aria-label", "Bonus slot: what it does");
    if (isStashSlotLocked()) {
      sleeve.innerHTML = `<span class="bonus-sleeve-note">Bonus slot unlocks at Tier 3</span>`;
    } else {
      sleeve.innerHTML =
        stashAbilityIcon(getStashAbility()) +
        `<span class="bonus-sleeve-name">${STASH_ABILITY_DEFS[getStashAbility()].name}</span>` +
        (spongeSpent ? `<span class="bonus-sleeve-note">${getSpongeLockText()}</span>` : "");
    }
    holdSlot.appendChild(sleeve);
  }
}

// The New Card slot, and the Take and Ban buttons that act on it (see renderUI)
function renderNewCardAndButtons(newModSlot, lockBtn, banBtn, totalLocked, isNullifierActive, currentBanCost) {
  // 5. Proposed Mod & Lock/Ban Button Logic
  if (CardState.proposedCard && newModSlot) {
    let cardEl = createCardDOM(CardState.proposedCard, "proposed");
    if (isNewCardFaceDown()) applyFaceDownCardLook(cardEl);

    // Inject visual flair if the user has already chosen an action
    if (CardState.proposedCard.isKept) {
      cardEl.style.boxShadow = "4px 4px 0 " + THEME.ink;

      let banner = document.createElement("div");
      banner.className = "mod-status-banner banner-kept";
      banner.innerText = "TAKEN";
      cardEl.appendChild(banner);
    } else if (CardState.proposedCard.isBanned) {
      cardEl.style.boxShadow = "4px 4px 0 " + THEME.red;
      cardEl.style.filter = "brightness(0.5)";

      let banner = document.createElement("div");
      banner.className = "mod-status-banner banner-banned";
      banner.innerText = "BANNED";
      cardEl.appendChild(banner);
    } else if (isNullifierActive) {
      cardEl.style.filter = "brightness(0.5) grayscale(1)";
    }

    if (UIState.poppingModId === CardState.proposedCard.id) {
      cardEl.classList.add("mod-pop");
    }

    newModSlot.appendChild(cardEl);

    const currentKeepCost = DerivedState.getKeepCost();
    const isPaidKeeps = DerivedState.isHazardActive("paid_keeps");

    if (CardState.proposedCard.isKept) {
      if (lockBtn) {
        setActionButtonLabel(lockBtn, "Taking...", "", "Taking");
        lockBtn.disabled = true;
      }
      if (banBtn) {
        setBanButtonLabel(banBtn, currentBanCost);
        banBtn.disabled = true;
      }
    } else {
      const blocked = getTakeBanBlocked();
      if (lockBtn) {
        if (!UIState.isShufflingTtl) {
          setTakeButtonLabel(lockBtn, isPaidKeeps ? currentKeepCost : null);
        }
        lockBtn.disabled = blocked.take;
      }

      if (banBtn) {
        if (CardState.proposedCard.isBanned) {
          setActionButtonLabel(banBtn, "Banned", "", "Banned");
          banBtn.disabled = true;
        } else {
          setBanButtonLabel(banBtn, currentBanCost);
          banBtn.disabled = blocked.ban;
        }
      }
    }
  } else {
    // Render the Empty Card Placeholder
    if (newModSlot) {
      let emptyCard = document.createElement("div");
      emptyCard.className = "mod-card empty-slot";
      emptyCard.innerText = "Empty";
      newModSlot.appendChild(emptyCard);
    }

    if (lockBtn) {
      setTakeButtonLabel(lockBtn, null);
      lockBtn.disabled = true;
    }
    if (banBtn) {
      setBanButtonLabel(banBtn, currentBanCost);
      banBtn.disabled = true;
    }
  }
}

// ---- TAKE AND BAN: whether each is blocked right now, for the New Card. The one place these rules live: the buttons'
// look (renderUI), their taps (the Take and Ban buttons' handlers check again here as they act), and whether a won table
// asks "Skip this card?" (DerivedState.canInteractWithProposed) all read this. (They used to be worked out separately
// in each of those, and had drifted apart.) keepButtonsInStep (from the drawing loop) checks the buttons against it
// twice a second and redraws them if they've fallen out of step: some moments that change it (a reset table being
// ready, say) used to leave Take and Ban disabled until something else happened to redraw them, which looked like the
// game had stuck until a tap.
function getTakeBanBlocked() {
  const pc = CardState.proposedCard;
  if (!pc || pc.isKept || pc.isBanned || !CardLibrary.some((m) => m.id === pc.id)) return { take: true, ban: true };
  const totalLocked = CardState.activeCards.filter((m) => !m.queuedForRemoval).length + CardState.pendingCards.length;
  const isPaidKeeps = DerivedState.isHazardActive("paid_keeps");
  const busy =
    RuleState.runEnded ||
    RuleState.shotsRemaining < 0 || // (out of spare shots: the run is ending)
    RuleState.isShopActive ||
    UIState.isShufflingTtl ||
    UIState.isRipPausing || // (moving on: a card is ripping, see advanceStageAfterRips)
    !isTableResting() ||
    PhysicsState.shotInFlight;
  return {
    take:
      busy ||
      totalLocked >= getHandSize() ||
      (isPaidKeeps && RuleState.blueCurrency < DerivedState.getKeepCost()),
    ban:
      busy ||
      RuleState.blueCurrency < DerivedState.getBanCost() ||
      RuleState.bannedCards.length >= getMaxBans()
  };
}
let lastButtonsCheck = 0;
function keepButtonsInStep() {
  const now = performance.now();
  if (now - lastButtonsCheck < 500) return;
  lastButtonsCheck = now;
  const pc = CardState.proposedCard;
  if (!pc || pc.isKept || pc.isBanned || UIState.isMainMenu || UIState.isTransitioning) return;
  const lockBtn = document.getElementById("lock-btn");
  const banBtn = document.getElementById("ban-btn");
  if (!lockBtn || !banBtn) return;
  const blocked = getTakeBanBlocked();
  if (lockBtn.disabled !== blocked.take || banBtn.disabled !== blocked.ban) renderUI();
}

function startTtlShuffleAnimation() {
  if (!CardState.proposedCard) {
    UIState.isShufflingTtl = false;
    return;
  }

  const isMaxNewModsActive = DerivedState.isMaxNewModsActive();

  if (UIState.shuffleIntervalId) {
    clearInterval(UIState.shuffleIntervalId);
  }

  if (isMaxNewModsActive) {
    UIState.isShufflingTtl = false;
    return;
  }

  UIState.isShufflingTtl = true;
  const targetEl = document.getElementById("action-new-mod-ttl");
  const lockBtn = document.getElementById("lock-btn");
  const banBtn = document.getElementById("ban-btn");

  if (lockBtn) lockBtn.disabled = true;
  if (banBtn) banBtn.disabled = true;

  let shuffleCount = 0;
  let currentMaxTtl = getCurrentMaxTtl();
  let finalTtl = CardState.proposedCard.ttl;


  const currentKeepCost = DerivedState.getKeepCost();
  const isPaidKeeps = DerivedState.isHazardActive("paid_keeps");

  UIState.shuffleIntervalId = setInterval(() => {
    shuffleCount++;
    const randomVal = Math.floor(Math.random() * (currentMaxTtl - 2 + 1)) + 2;

    if (targetEl) {
      targetEl.innerText = randomVal;
    }

    if (lockBtn) setTakeButtonLabel(lockBtn, isPaidKeeps ? currentKeepCost : null);

    if (shuffleCount >= 20) {
      clearInterval(UIState.shuffleIntervalId);
      UIState.shuffleIntervalId = null;
      UIState.isShufflingTtl = false;

      if (targetEl) {
        targetEl.innerText = finalTtl;
      }

      renderUI();
    }
  }, 50);
}

// ---- WIN RINGS ("Flood"): when a table is won, broad bands of colour ripple out across the felt from the pocket the
// winning ball went into, and are squeezed to nothing as they reach the edge of their spread. They're part of the felt:
// drawn straight onto it (see drawFelt), under everything else on the table: the table text, pockets, cushions and
// balls all sit on top of them. Flat colour with ink edges, never see-through. A trick shot floods further, in more
// colours. A colour that matches the table's felt (yellow on Tier 1) is swapped out so no band vanishes into it. Timed on
// the real clock, like the explosion shockwaves. (They replaced the confetti, which didn't suit the flat Bauhaus look.)
const WIN_RINGS = {
  normal: { colors: [THEME.yellow, THEME.red], reach: 0.6, gap: 150, duration: 950 },
  trick: { colors: [THEME.yellow, THEME.red, THEME.blue, THEME.white], reach: 0.95, gap: 110, duration: 1250 },
  edge: 2.5 // (the ink line along each band's edges: as thick as a ball's outline)
};
// pos: where they start (a pocket's centre, or a spot on the table when the win had no pocket). startRadius: the size
// of what they come out of, so the first band leaves its rim; left out, it's the pocket's at pos (or a ball's).
// reach: how far the bands spread, as a share of the table's height. gap: ms between one band's front and the next.
function spawnWinRings(pos, isTrick = false, startRadius = null) {
  if (!pos) return;
  const spec = isTrick ? WIN_RINGS.trick : WIN_RINGS.normal;
  let r0 = startRadius;
  if (r0 === null) {
    const pocket = PhysicsState.activePockets.find((p) => Math.abs(p.x - pos.x) < 1 && Math.abs(p.y - pos.y) < 1);
    r0 = pocket ? getPocketRadius(pocket) : getDynamicProperties().ballRadius;
  }
  const alt = spec.colors.includes(THEME.blue) ? THEME.ink : THEME.blue;
  UIState.winRings.push({
    x: pos.x,
    y: pos.y,
    r0: r0,
    maxR: HEIGHT * spec.reach,
    colors: spec.colors.map((c) => (c === PhysicsState.tableColor ? alt : c)),
    gap: spec.gap,
    duration: spec.duration,
    start: performance.now()
  });
}
// The rings that come with a won table: from the winning pocket, or (all blue balls destroyed, so no pocket) from under
// the cue ball
function spawnWinRingsForShot(winningPocket, altWinAchieved, isTrick) {
  if (winningPocket) {
    spawnWinRings(winningPocket, isTrick);
  } else if (altWinAchieved) {
    let cueBall = PhysicsState.balls.find((b) => RuleState.playerRoles.includes(b.label));
    if (cueBall) spawnWinRings(cueBall.position, isTrick, cueBall.customRadius);
  }
}
// Each band's outer edge is a front sweeping out from the pocket, and its inner edge is the next band's front (after the
// last band: the felt coming back). The fronts start a gap apart and all slow to a stop at the same reach, so each band
// widens, then narrows to nothing there.
function drawWinRings() {
  if (!UIState.winRings || UIState.winRings.length === 0) return;
  const now = performance.now();
  UIState.winRings = UIState.winRings.filter((w) => now - w.start < w.colors.length * w.gap + w.duration);
  ctx.save();
  ctx.lineWidth = WIN_RINGS.edge;
  ctx.strokeStyle = THEME.ink;
  UIState.winRings.forEach((w) => {
    const t = now - w.start;
    const front = (k) => {
      const p = Math.max(0, Math.min(1, (t - k * w.gap) / w.duration));
      return w.r0 + (w.maxR - w.r0) * (1 - Math.pow(1 - p, 3));
    };
    for (let k = w.colors.length - 1; k >= 0; k--) {
      const outer = front(k);
      const inner = front(k + 1);
      if (outer - inner <= 0.2) continue;
      ctx.beginPath();
      ctx.arc(w.x, w.y, outer, 0, Math.PI * 2);
      ctx.arc(w.x, w.y, inner, 0, Math.PI * 2, true);
      ctx.fillStyle = w.colors[k];
      ctx.fill();
      ctx.beginPath();
      ctx.arc(w.x, w.y, outer, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(w.x, w.y, inner, 0, Math.PI * 2);
      ctx.stroke();
    }
  });
  ctx.restore();
}

function createPRNG(seed) {
  return function () {
    var t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// ---- Stable random rolls: NO REROLLING BY RELOADING
// Between winning a table and the next table being saved (the move-on, the setup screen, the deal), the game isn't
// saved, so closing it there moves on from the won table again. Every random roll in that window (the New Card and
// its duration, choose-a-card options, the card-shuffle hazard, the shop's cards, which table gets the 8 ball, the
// layout, the 8 ball's reward choices) uses these instead of Math.random: each roll's generator is seeded from the
// run's seed, the table number and what it's for, so moving on again draws exactly the same things. With plain
// Math.random a player could reload over and over until the New Card was one they liked.
function getStableRandom(purpose) {
  let key = `${RuleState.runSeed}|${RuleState.currentStage}|${purpose}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return createPRNG(h >>> 0);
}
// Runs fn with Math.random swapped for a stable roll (for code that calls Math.random deep inside, like the layout).
// fn must not wait on anything (no await or timers), since Math.random is only swapped while fn itself runs.
function withStableRandom(purpose, fn) {
  const original = Math.random;
  Math.random = getStableRandom(purpose);
  try {
    return fn();
  } finally {
    Math.random = original;
  }
}


function spawnCurrencyFlyer(x, y, amount = 1) {
  UIState.currencyFlyers.push({
    startX: x,
    startY: y,
    startTime: performance.now(),
    duration: 850 + Math.random() * 200,
    amount: amount
  });
}

function spawnDyingBall(b, x, y, deathType, impactAngle = 0) {
  // (a black outline, like every ball: roles are marks inside balls, not colored edges)
  let borderColor = THEME.ink;

  PhysicsState.dyingBalls.push({
    x: x,
    y: y,
    color: b.color,
    radius: b.customRadius,
    isSquare: b.isSquare,
    angle: b.angle || 0,
    alpha: 1.0,
    scale: 1.0,
    borderColor: borderColor,
    deathType: deathType,
    impactAngle: impactAngle,
    timer: 0
  });
}

function spawnBullet(startX, startY, dirX, dirY, strokeId, silent = false) {
  PlayLog.count("bul");
  let bulletRadius = BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE * 0.5;
  let bullet = Bodies.circle(startX, startY, bulletRadius, {
    isBullet: true,
    isSensor: true,
    restitution: 0.8,
    frictionAir: 0,
    friction: 0,
    density: 0.006,
    collisionFilter: { category: 0x0004, mask: 0xffff }
  });
  bullet.label = "bullet";
  bullet.color = THEME.white;
  bullet.customRadius = bulletRadius;
  bullet.isWeaponBullet = true;
  bullet.strokeId = strokeId;
  bullet.hitBodies = new Set();

  let bulletSpeed = 18;
  Body.setVelocity(bullet, {
    x: dirX * bulletSpeed,
    y: dirY * bulletSpeed
  });

  PhysicsState.balls.push(bullet);
  Composite.add(engine.world, bullet);
  if (!silent) AudioSys.pew();
  return bullet;
}

// ---- Split walls and bullets: with "Walls split balls into babies", a bullet that bounces off a wall comes off it as
// two bullets of the same size (bullets never shrink, unlike balls), angled a little apart. Both keep the bounces the
// bullet had left, so a bullet with no bounces left stops at the wall without splitting (normally every bullet has one bounce:
// it becomes at most two). With the bullet bounce card a bullet could double eleven times, so splitting stops while
// BaseConfig.MAX_SPLIT_BULLETS or more bullets are on the table (they still bounce).
function splitBulletOffWall(bullet) {
  if (!RuleState.isWallsSplit || bullet.toDestroy) return;
  let bulletsOnTable = PhysicsState.balls.filter((b) => b.isWeaponBullet && !b.toDestroy).length;
  if (bulletsOnTable >= BaseConfig.MAX_SPLIT_BULLETS) return;
  const spread = 0.21; // (radians either side of the bounce: about 12 degrees)
  const turn = (x, y, a) => ({ x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) });
  let vx = bullet.velocity.x;
  let vy = bullet.velocity.y;
  let speed = Math.hypot(vx, vy) || 1;
  Body.setVelocity(bullet, turn(vx, vy, spread));
  let twinDir = turn(vx / speed, vy / speed, -spread);
  let twin = spawnBullet(bullet.position.x, bullet.position.y, twinDir.x, twinDir.y, bullet.strokeId, true);
  Body.setVelocity(twin, { x: twinDir.x * speed, y: twinDir.y * speed });
  twin.bounceCount = bullet.bounceCount || 0;
  twin.hasBounced = true;
  PlayLog.count("bsp");
}

function triggerBlueDeathBullets(x, y, strokeId) {
  if (!PhysicsState.isBlueDeathBullets) return;

  let bulletCount = BaseConfig.BLUE_DEATH_BULLET_COUNT;
  let baseAngle = Math.random() * Math.PI * 2;
  let angleStep = (Math.PI * 2) / bulletCount;

  for (let i = 0; i < bulletCount; i++) {
    let angle = baseAngle + i * angleStep;
    let dirX = Math.cos(angle);
    let dirY = Math.sin(angle);
    spawnBullet(x, y, dirX, dirY, strokeId);
  }
}

// kind: what the color block down the notification's left edge says. "money" (green) for cash gained, "bad" (red) for
// something lost or reset (a table reset, a lost spare shot, a card burned or removed, cash lost), and anything else
// yellow (information).
const NOTIFICATION_KIND_COLORS = { money: THEME.green, bad: THEME.red };
// ---- RUN TIME: the time actually played, counted frame by frame (see countPlayTime): it stops when the game is hidden,
// closed or the device sleeps (no frames then), and after RUN_IDLE_MS without a touch while the table is still, so a
// game left open on screen doesn't keep counting. Saved with the run (billiards_play_time).
const RUN_IDLE_MS = 2 * 60 * 1000;
function countPlayTime(frameMs) {
  if (RuleState.runEnded || document.hidden || UIState.isMainMenu) return;
  let idle = performance.now() - (UIState.lastInputTime || 0) > RUN_IDLE_MS;
  if (idle && isTableResting()) return;
  RuleState.runPlayMs = (RuleState.runPlayMs || 0) + Math.min(frameMs, 250);
}
function getRunPlayMs() {
  return RuleState.runPlayMs || 0;
}
document.addEventListener("pointerdown", () => (UIState.lastInputTime = performance.now()), true);
document.addEventListener("keydown", () => (UIState.lastInputTime = performance.now()), true);

function addNotification(text, kind = "info") {
  if (UIState.notifications.some((n) => n.text === text && !n.exiting)) return;

  UIState.notifications.push({
    id: Date.now() + Math.random(),
    text: text,
    kind: kind,
    y: -60,
    life: 300,
    exiting: false
  });
}

function registerActiveCard(
  modId,
  ttl,
  banValueOverride = undefined,
  insertIndex = -1
) {
  let newMod = {
    id: modId,
    ttl: ttl,
    newlyLockedThisStage: true,
    isPaused: false
  };

  if (modId === "investment_mod") {
    newMod.investmentValue = BaseConfig.INVESTMENT_BASE_VALUE * 2;
  }
  if (modId === "ban_for_money") {
    newMod.banValue =
      banValueOverride !== undefined
        ? banValueOverride
        : RuleState.banForMoneyGlobalValue;
  }

  if (insertIndex >= 0 && insertIndex <= CardState.activeCards.length) {
    CardState.activeCards.splice(insertIndex, 0, newMod);
  } else {
    CardState.activeCards.push(newMod);
  }

  RuleState.modUsageTracker[modId] =
    (RuleState.modUsageTracker[modId] || 0) + 1;
  GlobalStats.globalModPicks[modId] =
    (GlobalStats.globalModPicks[modId] || 0) + 1;
  saveGlobalStats();

  return newMod;
}

function triggerScreenShake(durationMs = 300) {
  UIState.shakeEndTime = performance.now() + durationMs;
}

function triggerMontyHall(pTarget, events, props) {
  RuleState.montyHallTriggered = true;

  let pPrize = PhysicsState.activePockets.find((p) => p.isPrize);

  let openPockets = new Set([pTarget]);
  if (pPrize && pPrize !== pTarget) {
    openPockets.add(pPrize);
  }

  let nonShopPockets = PhysicsState.activePockets.filter((p) => !p.isHole).filter(
    (p) => !p.type.startsWith("shop")
  );

  if (openPockets.size === 1) {
    let available = nonShopPockets.filter((p) => p !== pTarget);
    if (available.length > 0) {
      openPockets.add(available[Math.floor(Math.random() * available.length)]);
    }
  }

  nonShopPockets.forEach((p) => {
    if (!openPockets.has(p)) p.isMontyClosed = true;
  });

  engine.timing.timeScale = 0;
  UIState.isTableFrozen = true;
  PhysicsState.cachedMontyEvents = events;

  openActionMenu("monty_hall", (choseKeep) => {
    if (choseKeep) {
      engine.timing.timeScale = 1;
      UIState.isTableFrozen = false;
      processPocketingAndWinLoss(props, PhysicsState.cachedMontyEvents);
    } else {
      engine.timing.timeScale = 1;
      UIState.isTableFrozen = false;

      pTarget.isMontyTested = true;

      refundSparesLostThisTable();
      RuleState.currentStageShots = 0;
      RuleState.bankedCurrency = 0;
      RuleState.stageBluesDestroyed = 0;
      RuleState.banBountyClaimedThisStage = false;
      RuleState.redIsCueConsumed = false;

      if (checkCardActive("red_is_cue")) {
        RuleState.playerRoles = ["red"];
      }

      // The table starts again, so locked pockets lock again, as on any reset (see resetStage): they open once its first
      // shot is over (or the red touches a white). Monty's own closed pockets stay closed whatever happens.
      PhysicsState.isTargetUnlocked = false;

      buildTableGeometry();
      instantiateTable(PhysicsState.initialTableSnapshot, true);

      PhysicsState.cachedMontyEvents = null;
      PhysicsState.shotInFlight = false;

      addNotification("Table Reset!", "bad");
      renderUI();
    }
  });
}

// ---- A New Card was skipped (see advanceStageCards). "Ban this to gain $X; each time you skip it, it doubles" doubles
// here and only here: not when it's dealt, taken or banned, and not when it's merely offered in a menu.
function onNewCardSkipped(card) {
  if (card.id === "ban_for_money") {
    let shown = card.banValue || RuleState.banForMoneyGlobalValue;
    // (it stops at the cash cap: it pays through addCash, so more could never be received)
    RuleState.banForMoneyGlobalValue = Math.min(getCashCap(), shown * 2);
  }
}
// ---- (Older saves only) The New Card used to have its own Stash button, which marked it (isStashed) to move into the
// slot when its table ended. That button is gone (cards only move on the table setup screen, see STASH ABILITIES); a
// run saved with a New Card marked that way has the move finished when it loads (see tidyLoadedCards).
function moveStashedNewCardToStash() {
  let card = CardState.proposedCard;
  delete card.isStashed;
  card.isRevealed = true; // (a face-down card was flipped when it was stashed)
  CardState.heldCard = card;
}
// ---- CARD POOLS: every place that offers cards (the New Card, the shop, the card picker, the slot machine, "replace
// your hand", a mutating card) starts from these two rules, then adds its own
// A card still in this run: not banned, not deleted ("Skipped cards are destroyed")
function isCardInRun(id) {
  return (
    !RuleState.bannedCards.includes(id) &&
    !RuleState.deletedMods.includes(id) &&
    !getRunRules().excludedCards().includes(id) // (a mode can leave some out: see RUN RULES)
  );
}
// A card you already have: in your hand, waiting to be added, or in your bonus slot
function isCardOwned(id) {
  return (
    CardState.activeCards.some((m) => m.id === id) ||
    CardState.pendingCards.some((m) => m.id === id) ||
    !!(CardState.heldCard && CardState.heldCard.id === id)
  );
}

function advanceStageCards(onComplete) {
  CardState.activeCards.forEach((mod) => {
    mod.newlyLockedThisStage = false;
  });

  if (CardState.proposedCard) {
    if (CardState.proposedCard.isKept) {
      registerActiveCard(
        CardState.proposedCard.id,
        CardState.proposedCard.ttl,
        CardState.proposedCard.banValue
      );
    } else if (!CardState.proposedCard.isBanned) {
      // Skipped: the New Card was left undecided at the end of the table (the only thing "skipped" ever means)
      onNewCardSkipped(CardState.proposedCard);
      if (getLastHazards().includes("delete_skipped")) {
        // (destroyed: it rips in half where it was, with no removal effects, see DESTROYED CARDS)
        destroyCard(CardState.proposedCard, document.querySelector("#new-mod-slot .mod-card"));
        addNotification("Skipped card destroyed!", "bad");
      } else {
        handleCardRemoval(CardState.proposedCard, false, true);
      }
    }
  }

  const lastProposedId = CardState.proposedCard
    ? CardState.proposedCard.id
    : null;

  let outgoingProposed = CardState.proposedCard;
  CardState.proposedCard = null;

  let availableCards = CardLibrary.filter(
    (modDef) =>
      isCardInRun(modDef.id) && !isCardOwned(modDef.id) && modDef.id !== RuleState.lastRemovedModId
  );

  if (lastProposedId && availableCards.length > 1) {
    availableCards = availableCards.filter(
      (m) => m.id !== lastProposedId
    );
  }

  availableCards = filterCardsByCategory(
    availableCards,
    outgoingProposed,
    CardState.lingeringCategoryFilter
  );
  CardState.lingeringCategoryFilter = null;

  // "The next card will be a new color" only shapes the New Card slot (this
  // random pick, or the choose-the-next-card menu that fills the same slot).
  // Shop, 8 ball, stash and every other way of getting a card ignore it.
  const isNewColorFilterActive = isNewColorFilterOn(
    outgoingProposed,
    CardState.lingeringNewColorFilter
  );
  CardState.lingeringNewColorFilter = false;
  if (isNewColorFilterActive) {
    availableCards = filterCardsByNewColor(availableCards);
  }
  availableCards = filterCardsByMagnet(availableCards); // (after the new color, which wins: see filterCardsByMagnet)

  const isMaxNewModsActive =
    DerivedState.isMaxNewModsActive() ||
    CardState.lingeringMaxNewMods ||
    (outgoingProposed &&
      outgoingProposed.id === "max_new_mods" &&
      !outgoingProposed.isBanned);
  CardState.lingeringMaxNewMods = false;

  let currentMaxTtl = getCurrentMaxTtl();

  let nextModChoices = 0;

  let emptySlotActive =
    checkCardActive("empty_slot_choices") ||
    CardState.lingeringEmptySlotChoices ||
    (outgoingProposed &&
      outgoingProposed.id === "empty_slot_choices" &&
      !outgoingProposed.isBanned &&
      !DerivedState.isNullifierActive());
  CardState.lingeringEmptySlotChoices = false;

  if (emptySlotActive) {
    let totalLocked =
      CardState.activeCards.filter((m) => !m.queuedForRemoval).length +
      CardState.pendingCards.length;
    nextModChoices += Math.max(0, getHandSize() - totalLocked);
  }

  if (CardState.comboChoicePending) {
    nextModChoices += BaseConfig.COMBO_MOD_CHOICES;
  }

  CardState.comboChoicePending = false;

  if (nextModChoices > 1 && availableCards.length > 0) {
    let actualChoices = Math.min(nextModChoices, availableCards.length);
    renderUI();
    openCardMenu(
      "choose_next_mod",
      onComplete,
      outgoingProposed,
      actualChoices,
      isNewColorFilterActive
    );
  } else {
    if (availableCards.length > 0) {
      // (see getStableRandom: reloading before this table is saved draws the same card again)
      let newCardRandom = getStableRandom("newCard");
      const randomModIndex = Math.floor(
        newCardRandom() * availableCards.length
      );
      let proposedTtl = Math.floor(newCardRandom() * (currentMaxTtl - 2 + 1)) + 2;

      if (isMaxNewModsActive) {
        proposedTtl = currentMaxTtl;
      }

      CardState.proposedCard = {
        id: availableCards[randomModIndex].id,
        ttl: proposedTtl,
        isKept: false,
        isBanned: false,
        investmentValue:
          availableCards[randomModIndex].id === "investment_mod"
            ? BaseConfig.INVESTMENT_BASE_VALUE
            : undefined,
        banValue:
          availableCards[randomModIndex].id === "ban_for_money"
            ? RuleState.banForMoneyGlobalValue
            : undefined
      };
    } else {
      CardState.proposedCard = null;
    }

    if (onComplete) onComplete();
  }
}

function filterCardsByCategory(
  pool,
  outgoingProposedMod = null,
  lingeringCategory = null
) {
  const isNullifierActive = getCardsInPlay().some(
    (m) => m.id === "nullifier" && !isEffectivelyPaused(m)
  );
  if (isNullifierActive) return pool;

  let filterMod = getCardsInPlay().find(
    (m) =>
      m.id === "category_filter" &&
      !m.queuedForRemoval &&
      !isEffectivelyPaused(m)
  );

  let targetCat = lingeringCategory;

  if (filterMod) {
    targetCat = filterMod.targetCategory;
  }

  if (
    outgoingProposedMod &&
    outgoingProposedMod.id === "category_filter" &&
    !outgoingProposedMod.queuedForRemoval &&
    !isEffectivelyPaused(outgoingProposedMod)
  ) {
    targetCat = outgoingProposedMod.targetCategory;
  }

  if (!targetCat || targetCat === "random") {
    return pool;
  }

  let filtered = pool.filter((m) => m.category === targetCat);

  if (filtered.length === 0) {
    return pool;
  }

  return filtered;
}

// Colors (card categories) in the player's hand, counting any card on its way
// into it
function getHeldCardCategories() {
  const held = new Set();
  [...CardState.activeCards, ...CardState.pendingCards].forEach(
    (mod) => {
      const def = CardLibrary.find((m) => m.id === mod.id);
      if (def) held.add(def.category);
    }
  );
  return held;
}

// Did a "new color" card shape this table? Same rules as the other next-card
// filters: it's in the hand and running, it was running this table (even if
// it has just expired), or it was this table's new card and wasn't banned.
// Like the category filter, a Nullifier in the hand switches it off.
function isNewColorFilterOn(outgoingProposedMod = null, lingering = false) {
  if (DerivedState.isNullifierActive()) return false;
  if (lingering) return true;
  if (checkCardActive("new_color_filter", { checkProposed: false })) return true;
  return !!(
    outgoingProposedMod &&
    outgoingProposedMod.id === "new_color_filter" &&
    !outgoingProposedMod.isBanned &&
    !isEffectivelyPaused(outgoingProposedMod)
  );
}

function filterCardsByNewColor(pool) {
  const held = getHeldCardCategories();
  const newColorPool = pool.filter((m) => !held.has(m.category));
  // Every color already held (or none of the missing colors are available):
  // fall back to the normal random pool
  return newColorPool.length > 0 ? newColorPool : pool;
}

// ---- A blue wall square's turn ("Blue balls become walls"): a stable roll for each ball, by its id (see getStableRandom),
// so the same ball on the same table always lies at the same angle: through the deal's pop-in, a reload during the deal,
// and a ban's re-deal. (A square's angle changes how balls bounce off it, so it mustn't be rerolled by reloading.)
function squareAngleFor(configId) {
  return getStableRandom("squareAngle:" + (configId || "square"))() * Math.PI * 2;
}

// squareAngle: the angle a blue wall square is made at (see squareAngleFor); left out, a random one (only for squares
// made in the middle of play, which are saved once the table rests)
function createEntity(x, y, label, color, sizeClass = 2, squareAngle = undefined) {
  const isSquare = PhysicsState.isBlueWalls && label === "blue";
  const isMega = sizeClass > 2;

  let actualRadius = getRadiusForClass(sizeClass);

  let maskBits = 0x0001;

  // FIXED: Now checks label instead of color === THEME.white
  if (label === "white" && RuleState.isWhiteIgnore) {
    maskBits |= 0x0002;
  }
  if (label === "blue" && RuleState.isBlueIgnore) {
    maskBits |= 0x0002;
  }

  if (!(RuleState.isTurretWhite && label === "white")) {
    maskBits |= 0x0004;
  }


  if (RuleState.ghostRoles.includes(label)) {
    maskBits = 0x0000;
  }

  const borderPadding = BALL_BORDER_PADDING;

  let appliedDensity = 0.001;
  if (!RuleState.playerRoles.includes(label)) {
    appliedDensity *= PhysicsState.ballDensityMultiplier;
  }

  let isActuallyStatic = false;
  if (RuleState.isTurretWhite && label === "white") {
    isActuallyStatic = true;
  } else if (label === "mine") {
    isActuallyStatic = true;
  }

  let body;
  if (isSquare) {
    let randAngle = squareAngle !== undefined ? squareAngle : Math.random() * Math.PI * 2;
    body = Bodies.rectangle(
      x,
      y,
      actualRadius * 2.2 + borderPadding * 2,
      actualRadius * 2.2 + borderPadding * 2,
      {
        isStatic: true,
        restitution: 0.98,
        friction: 0,
        collisionFilter: { category: 0x0001, mask: maskBits },
        angle: randAngle
      }
    );
  } else {
    body = Bodies.polygon(x, y, BALL_POLYGON_SIDES, actualRadius + borderPadding, {
      isStatic: isActuallyStatic,
      isBullet: true,
      restitution: PhysicsState.ballRestitution,
      frictionAir: PhysicsState.ballFrictionAir,
      friction: 0,
      frictionStatic: 0,
      density: appliedDensity,
      collisionFilter: { category: 0x0001, mask: maskBits }
    });
    // Balls never spin. Pool balls here have no friction, so any spin would
    // only come from the polygon edges and would steal energy and bend shots.
    Body.setInertia(body, Infinity);
  }

  body.label = label;
  body.color = color;
  body.isSquare = isSquare;
  body.isMega = isMega;
  body.sizeClass = sizeClass;
  body.customRadius = actualRadius;
  return body;
}

// ---- CUSHIONS AND POCKET JAWS: each cushion is a straight run along one rail, between two pockets (or a pocket and the
// end of the rail). Where it meets a pocket it ends the way a real table's cushion does: a NOSE on its playing face,
// then a JAW (the facing) running back to the rail at the regulation angle. Measured inside the cushion, between its
// playing face and its jaw, that angle is 142 degrees at a corner pocket and about 103.5 at a side pocket, so a corner
// jaw cuts back at 38 degrees to the rail and a side jaw is nearly square (76.5), and every mouth is wider than its
// throat.
// Where the nose goes depends on the pocket's own size (so it works for every pocket size, table size and layout):
// just outside the pocket's circle, but close enough that the jaw reaches the rail INSIDE the circle, so no sliver of
// felt is ever left between a jaw, the rail and the pocket. Pockets close together can leave a cushion so short that
// its two jaws meet before its playing face: it's then a small triangle.
// The cushions are physics walls, drawn from their own outlines (see drawBumpers), so what you see is what balls hit.

// The jaw a pocket gives the cushions beside it: how far along the rail from the pocket's centre the nose sits, and
// how far the jaw moves along the rail per unit of depth (cot of its angle)
function getPocketJaw(pocket, cushionDepth) {
  const isCorner =
    (Math.abs(pocket.x) < 1 || Math.abs(pocket.x - WIDTH) < 1) &&
    (Math.abs(pocket.y) < 1 || Math.abs(pocket.y - HEIGHT) < 1);
  const angle = isCorner ? BaseConfig.JAW_ANGLE_CORNER : BaseConfig.JAW_ANGLE_SIDE;
  const reach = isCorner ? BaseConfig.JAW_NOSE_CORNER : BaseConfig.JAW_NOSE_SIDE;
  const cot = 1 / Math.tan((angle * Math.PI) / 180);
  const R = getPocketRadius(pocket);
  // (between just outside the circle at the playing face, and as far as the jaw can go and still reach the rail inside
  // it: JAW_NOSE_CORNER / JAW_NOSE_SIDE of the way. 0 = no visible jaw, the cushion stops at the pocket; 1 = the longest)
  const nearest = Math.sqrt(Math.max(0, R * R - cushionDepth * cushionDepth));
  const farthest = R + cushionDepth * cot;
  return { nose: nearest + (farthest - nearest) * reach, cot };
}

// One cushion along a rail. u runs along the rail; depth v is 0 on the rail line (the table's edge), cushionDepth on
// the playing face, and -wt at the back (outside the table). startJaw / endJaw: the pocket at each end ({ pos, nose,
// cot }), or null for a plain square end (at uStart / uEnd).
function createCushion(rail, uStart, uEnd, startJaw, endJaw, cushionDepth, wt) {
  const d = cushionDepth;
  let faceA = startJaw ? startJaw.pos + startJaw.nose : uStart;
  let faceB = endJaw ? endJaw.pos - endJaw.nose : uEnd;
  let cotA = startJaw ? startJaw.cot : 0;
  let cotB = endJaw ? endJaw.cot : 0;
  // (each jaw runs from its nose toward its pocket as it goes back from the playing face)
  let backA = faceA - (d + wt) * cotA;
  let backB = faceB + (d + wt) * cotB;
  if (backB <= backA) return null;
  let local;
  if (faceB > faceA) {
    local = [
      { u: backA, v: -wt },
      { u: backB, v: -wt },
      { u: faceB, v: d },
      { u: faceA, v: d }
    ];
  } else {
    // (a short cushion: its two jaws meet before the playing face, leaving a triangle)
    let back = (faceA - faceB) / (cotA + cotB);
    let v = d - back;
    if (v <= -wt) return null;
    local = [
      { u: backA, v: -wt },
      { u: backB, v: -wt },
      { u: faceA - back * cotA, v: v }
    ];
  }
  const toTable = ({ u, v }) =>
    rail === "top"
      ? { x: u, y: v }
      : rail === "bottom"
        ? { x: u, y: HEIGHT - v }
        : rail === "left"
          ? { x: v, y: u }
          : { x: WIDTH - v, y: u };
  let verts = local.map(toTable);
  // (placed exactly: the body is centred on the outline's own centre of mass, so its vertices land where they're
  // worked out above)
  let centre = Matter.Vertices.centre(verts);
  return Bodies.fromVertices(centre.x, centre.y, [verts], {
    isStatic: true,
    restitution: 0.8,
    friction: 0,
    frictionStatic: 0,
    collisionFilter: { category: 0x0001, mask: 0xffff }
  });
}
function buildTableGeometry() {
  if (PhysicsState.walls.length > 0) {
    Composite.remove(engine.world, PhysicsState.walls);
  }
  if (PhysicsState.closedPocketWalls && PhysicsState.closedPocketWalls.length > 0) {
    Composite.remove(engine.world, PhysicsState.closedPocketWalls); // (also in walls: removed above too)
  }

  PhysicsState.walls = [];
  PhysicsState.closedPocketWalls = [];

  const props = getDynamicProperties();
  const wt = props.wallThickness;
  const bumperDepth = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;

  const cornerCut = 50 * BaseConfig.CHUNK_SCALE;

  const hasPocket = (x, y) => {
    return PhysicsState.activePockets.some(
      (p) => Math.abs(p.x - x) < 1 && Math.abs(p.y - y) < 1
    );
  };

  const hasTL = hasPocket(0, 0);
  const hasTR = hasPocket(WIDTH, 0);
  const hasBL = hasPocket(0, HEIGHT);
  const hasBR = hasPocket(WIDTH, HEIGHT);

  // (each rail's cushions run between its pockets: see CUSHIONS AND POCKET JAWS)
  const buildEdge = (isX, constantPos, spanStart, spanEnd) => {
    const rail = isX ? (constantPos === 0 ? "top" : "bottom") : constantPos === 0 ? "left" : "right";
    let edgePockets = PhysicsState.activePockets.filter((p) => {
      if (p.type.startsWith("shop") || p.isHole) return false;
      if (isX) return Math.abs(p.y - constantPos) < 1;
      else return Math.abs(p.x - constantPos) < 1;
    });
    edgePockets.sort((a, b) => (isX ? a.x - b.x : a.y - b.y));
    const addCushion = (startJaw, endJaw) => {
      let body = createCushion(rail, spanStart - wt, spanEnd + wt, startJaw, endJaw, bumperDepth, wt);
      if (body) PhysicsState.walls.push(body);
    };
    let previous = null;
    edgePockets.forEach((p) => {
      let jaw = { pos: isX ? p.x : p.y, ...getPocketJaw(p, bumperDepth) };
      addCushion(previous, jaw);
      previous = jaw;
    });
    addCushion(previous, null);
  };
  let topStartX = hasTL ? 0 : cornerCut;
  let topEndX = hasTR ? WIDTH : WIDTH - cornerCut;
  let bottomStartX = hasBL ? 0 : cornerCut;
  let bottomEndX = hasBR ? WIDTH : WIDTH - cornerCut;

  let leftStartY = hasTL ? 0 : cornerCut;
  let leftEndY = hasBL ? HEIGHT : HEIGHT - cornerCut;
  let rightStartY = hasTR ? 0 : cornerCut;
  let rightEndY = hasBR ? HEIGHT : HEIGHT - cornerCut;

  buildEdge(true, 0, topStartX, topEndX);
  buildEdge(true, HEIGHT, bottomStartX, bottomEndX);
  buildEdge(false, 0, leftStartY, leftEndY);
  buildEdge(false, WIDTH, rightStartY, rightEndY);

  const addDiagonalBumper = (corner) => {
    let verts;
    if (corner === "TL") {
      verts = [
        { x: cornerCut, y: bumperDepth },
        { x: bumperDepth, y: cornerCut },
        { x: -wt, y: cornerCut },
        { x: -wt, y: -wt },
        { x: cornerCut, y: -wt }
      ];
    } else if (corner === "TR") {
      verts = [
        { x: WIDTH - cornerCut, y: bumperDepth },
        { x: WIDTH - bumperDepth, y: cornerCut },
        { x: WIDTH + wt, y: cornerCut },
        { x: WIDTH + wt, y: -wt },
        { x: WIDTH - cornerCut, y: -wt }
      ];
    } else if (corner === "BL") {
      verts = [
        { x: bumperDepth, y: HEIGHT - cornerCut },
        { x: cornerCut, y: HEIGHT - bumperDepth },
        { x: cornerCut, y: HEIGHT + wt },
        { x: -wt, y: HEIGHT + wt },
        { x: -wt, y: HEIGHT - cornerCut }
      ];
    } else if (corner === "BR") {
      verts = [
        { x: WIDTH - bumperDepth, y: HEIGHT - cornerCut },
        { x: WIDTH - cornerCut, y: HEIGHT - bumperDepth },
        { x: WIDTH - cornerCut, y: HEIGHT + wt },
        { x: WIDTH + wt, y: HEIGHT + wt },
        { x: WIDTH + wt, y: HEIGHT - cornerCut }
      ];
    }

    let body = Bodies.fromVertices(0, 0, [verts], {
      isStatic: true,
      restitution: 0.8,
      friction: 0,
      frictionStatic: 0,
      collisionFilter: { category: 0x0001, mask: 0xffff }
    });

    let minX = Math.min(...verts.map((v) => v.x));
    let minY = Math.min(...verts.map((v) => v.y));
    let boundsMinX = body.bounds.min.x;
    let boundsMinY = body.bounds.min.y;

    Body.setPosition(body, {
      x: body.position.x + (minX - boundsMinX),
      y: body.position.y + (minY - boundsMinY)
    });

    PhysicsState.walls.push(body);
  };

  if (!hasTL) addDiagonalBumper("TL");
  if (!hasTR) addDiagonalBumper("TR");
  if (!hasBL) addDiagonalBumper("BL");
  if (!hasBR) addDiagonalBumper("BR");

  // "White ball / Blue balls can't be pocketed": a barrier across every edge pocket's mouth that only those balls hit
  // (collision category 0x0002: only a ball whose mask has it, see createEntity). See CLOSED POCKETS: BARRIERS. (These
  // used to be walls along the whole length of every rail, a little in front of the cushions and bouncier than them.)
  if (RuleState.isWhiteIgnore || RuleState.isBlueIgnore) {
    PhysicsState.activePockets.forEach((p) => {
      if (!isEdgePocket(p)) return;
      createPocketMouthWalls(p, { collisionFilter: { category: 0x0002, mask: 0xffff } }).forEach((w) =>
        PhysicsState.walls.push(w)
      );
    });
  }
  // (balls already on the table follow a change of those cards too, e.g. one gained mid-table: createEntity only sets
  // this when a ball is made. A ball with no collisions at all, a ghost or one being destroyed, is left alone.)
  PhysicsState.balls.forEach((b) => {
    if (!b.collisionFilter || !b.collisionFilter.mask) return;
    let keptOut = (b.label === "white" && RuleState.isWhiteIgnore) || (b.label === "blue" && RuleState.isBlueIgnore);
    b.collisionFilter.mask = keptOut ? b.collisionFilter.mask | 0x0002 : b.collisionFilter.mask & ~0x0002;
  });

  // (pockets closed to every ball get their barriers after this: see refreshClosedPocketWalls)

  if (PhysicsState.isWallsFire) {
    PhysicsState.walls.forEach((w) => {
      w.isOnFire = true;
    });
  }

  Composite.add(engine.world, PhysicsState.walls);
  refreshClosedPocketWalls();
}

// (The barrier walls across pockets' mouths count as walls: wall cards, fire, sticky walls... To the balls they're
// simply the cushion carrying on. See createPocketMouthWalls and CLOSED POCKETS: BARRIERS.)

// ---- BLUE HOLES ("Blue balls become holes")
// When a table is dealt (or re-dealt after a ban) with the card in play, every blue ball becomes a hole where it
// stood, BLUE_HOLE_SIZE times its size. A hole works like a pocket: a ball falls in when its CENTER rolls over the hole (no speed
// check), as long as the ball isn't bigger than the hole. Target balls win, the cue ball scratches, and a hole can be
// "bad" under "Half the pockets are bad" (its own seeded roll). The holes stay for the rest of the table, resets
// included, and are saved with it. Blue balls added later ("Every miss adds a blue ball") stay balls.
// - Holes go into the pocket list after the pocket roles and missile zones are set (applyCardEffects), so trivia
//   answers, Monty Hall and pocket missiles stay on the bumper pockets. Pocket lightning, pocket spray, the black
//   hole, the earthquake and the red's aiming lines do use holes.
// - With "Blue balls become walls" holes are square; with "Blue balls are ghosts" they're ghost holes: drawn faintly,
//   and they don't work at all (isHoleInactive). A closed hole doesn't work either (see CLOSED POCKETS: BARRIERS).
// - A hole that would swallow a ball before the game starts is moved aside (shiftHolesClear), and everything that
//   places a ball (putting one back on the table, ball in hand, a miss's blue ball, split babies) avoids holes.
// - "Pockets are larger" grows them with the pockets (Monty Hall's larger pockets don't: see holeRadius).
// - Every deal makes them afresh (convertBluesToHoles), or clears them when the card is gone, so no hole outlives its
//   table. "Can also win by destroying all blue balls" can't be won on a table with
//   holes (there are no blue balls to destroy), the same as it can't really be won with ghost blue balls.
function convertBluesToHoles() {
  RuleState.tableHoles = [];
  if (!PhysicsState.isBlueHoles || RuleState.isShopActive) {
    // (no holes this table: clear any the pocket list still has. applyCardEffects adds the saved holes to it before
    // the deal, and those are the last table's: without this they'd stay after the card is gone)
    addHolesToPockets();
    return;
  }
  let blues = PhysicsState.balls.filter(
    (b) =>
      b.label === "blue" &&
      !b.isWeaponBullet &&
      !(typeof b.configId === "string" && b.configId.startsWith("blue_miss_"))
  );
  blues.forEach((b) => {
    RuleState.tableHoles.push({
      x: b.position.x,
      y: b.position.y,
      radius: b.customRadius * BaseConfig.BLUE_HOLE_SIZE,
      isSquare: !!b.isSquare
    });
    Composite.remove(engine.world, b);
  });
  PhysicsState.balls = PhysicsState.balls.filter((b) => !blues.includes(b));
  shiftHolesClear();
  addHolesToPockets();
  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
}
// Holes in the pocket list (see applyCardEffects): replaces any hole entries already there
function addHolesToPockets() {
  PhysicsState.activePockets = PhysicsState.activePockets.filter((p) => !p.isHole);
  if (RuleState.isShopActive || !RuleState.tableHoles || RuleState.tableHoles.length === 0) return;
  let badRandom = createPRNG(RuleState.runSeed + RuleState.currentStage * 4999);
  RuleState.tableHoles.forEach((h) => {
    let bad = PhysicsState.isHungryPockets && badRandom() < 0.5;
    PhysicsState.activePockets.push({
      x: h.x,
      y: h.y,
      type: "hole",
      isHole: true,
      radius: h.radius,
      isSquare: !!h.isSquare,
      isSafe: !bad,
      isGood: false,
      isPrize: false
    });
  });
}
// Is (x, y) on a hole (or within extra of one)? Ghost and closed holes count too: they may start working later.
function isSpotInHole(x, y, extra = 0) {
  return (RuleState.tableHoles || []).some((h) =>
    h.isSquare
      ? Math.abs(x - h.x) < holeRadius(h) + extra && Math.abs(y - h.y) < holeRadius(h) + extra
      : Math.hypot(x - h.x, y - h.y) < holeRadius(h) + extra
  );
}
// Moves any hole that would swallow a ball before the game starts (or overlaps another hole or a bumper pocket) to
// the nearest clear spot, searching outward in a fixed pattern (so it lands in the same place every time)
function shiftHolesClear() {
  const props = getDynamicProperties();
  const margin = props.ballRadius * 2.5;
  const bumperPockets = PhysicsState.activePockets.filter((p) => !p.isHole && !p.type.startsWith("shop"));
  const clearOf = (h, x, y, index) =>
    x > margin + h.radius &&
    x < WIDTH - margin - h.radius &&
    y > margin + h.radius &&
    y < HEIGHT - margin - h.radius &&
    PhysicsState.balls.every(
      (b) => b.isWeaponBullet || Math.hypot(b.position.x - x, b.position.y - y) >= h.radius + (b.customRadius || props.ballRadius) + 3
    ) &&
    bumperPockets.every((p) => Math.hypot(p.x - x, p.y - y) >= getPocketRadius(p) + h.radius + 6) &&
    RuleState.tableHoles.every((o, j) => j >= index || Math.hypot(o.x - x, o.y - y) >= holeRadius(o) + holeRadius(h) + 4);
  RuleState.tableHoles.forEach((h, index) => {
    if (clearOf(h, h.x, h.y, index)) return;
    for (let ring = 1; ring <= 30; ring++) {
      let dist = ring * 10;
      for (let k = 0; k < 16; k++) {
        let a = (k / 16) * Math.PI * 2;
        let x = h.x + Math.cos(a) * dist;
        let y = h.y + Math.sin(a) * dist;
        if (clearOf(h, x, y, index)) {
          h.x = x;
          h.y = y;
          return;
        }
      }
    }
  });
}
function isHoleInactive(p) {
  return !!(p && p.isHole && RuleState.ghostRoles.includes("blue")); // (ghost holes: see BLUE HOLES)
}
// ---- A closed pocket's barrier line (see CLOSED POCKETS: BARRIERS): a straight line across the pocket's mouth, from
// one cushion's nose to the other's (see CUSHIONS AND POCKET JAWS). At a side pocket it runs along the cushions' playing
// face, so the cushion simply carries on; at a corner pocket it cuts straight across the corner, from the nose on one
// rail to the nose on the other, like the cut corners of a table without corner pockets.
// getPocketMouthLine(p, d) gives the line's two ends at any depth v (d = the playing face, where balls bounce; less =
// further back toward the rail, the ends sliding back along the jaws), so stacked barrier lines fit between the jaws.
// null for a pocket not in the table's edge.
function getPocketMouthLine(p, d) {
  if (!isEdgePocket(p)) return null;
  const jaw = getPocketJaw(p, d);
  const halfAt = (v) => jaw.nose - (d - v) * jaw.cot;
  // the rails it's on: u runs along the rail, v is depth from the rail line (0) to the face (d), as in createCushion;
  // s: which way along the rail the table's inside is (for a corner pocket)
  const rails = [];
  if (Math.abs(p.y) < 1) rails.push({ rail: "top", u0: p.x, s: p.x < 1 ? 1 : -1 });
  if (Math.abs(p.y - HEIGHT) < 1) rails.push({ rail: "bottom", u0: p.x, s: p.x < 1 ? 1 : -1 });
  if (Math.abs(p.x) < 1) rails.push({ rail: "left", u0: p.y, s: p.y < 1 ? 1 : -1 });
  if (Math.abs(p.x - WIDTH) < 1) rails.push({ rail: "right", u0: p.y, s: p.y < 1 ? 1 : -1 });
  if (!rails.length) return null;
  const toTable = (rail, u, v) =>
    rail === "top"
      ? { x: u, y: v }
      : rail === "bottom"
        ? { x: u, y: HEIGHT - v }
        : rail === "left"
          ? { x: v, y: u }
          : { x: WIDTH - v, y: u };
  const isCorner = rails.length >= 2;
  const ends = isCorner
    ? (v) => [
        toTable(rails[0].rail, rails[0].u0 + rails[0].s * halfAt(v), v),
        toTable(rails[1].rail, rails[1].u0 + rails[1].s * halfAt(v), v)
      ]
    : (v) => [toTable(rails[0].rail, rails[0].u0 - halfAt(v), v), toTable(rails[0].rail, rails[0].u0 + halfAt(v), v)];
  // how much depth makes one unit of distance straight back from the line (more than 1 across a corner)
  const depthPerUnit = isCorner ? Math.SQRT2 / (jaw.cot + 1) : 1;
  return { isCorner, ends, depthPerUnit, rails };
}
// The walls that make a pocket's barrier, their face on its barrier line at the playing face (see getPocketMouthLine),
// bouncing like the cushions (see createCushion). A side pocket's is a straight wall along the face, tucked a little
// way into the cushion past each nose so no gap is left there; a corner pocket's fills the corner behind its diagonal
// line. They're never drawn as cushion (see drawBumpers): the barrier lines are drawn instead (see
// drawPocketBarriers). extra: options for these walls (e.g. a collision filter).
function createPocketMouthWalls(p, extra) {
  const wt = getDynamicProperties().wallThickness;
  const d = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;
  const line = getPocketMouthLine(p, d);
  if (!line) return [];
  let options = Object.assign(
    { isStatic: true, restitution: 0.8, friction: 0, frictionStatic: 0, render: { visible: false } },
    extra || {}
  );
  let made = [];
  if (line.isCorner) {
    // (the face A-B across the corner, back along both jaws to the rail lines, then out behind the corner)
    let [A, B] = line.ends(d);
    let [A0, B0] = line.ends(0);
    let sx = p.x < 1 ? 1 : -1;
    let sy = p.y < 1 ? 1 : -1;
    let verts = [A, B, B0, { x: p.x - sx * wt, y: p.y - sy * wt }, A0];
    let centre = Matter.Vertices.centre(verts);
    made.push(Bodies.fromVertices(centre.x, centre.y, [verts], options));
  } else {
    let span = (getPocketJaw(p, d).nose + d) * 2;
    let r = line.rails[0].rail;
    if (r === "top") made.push(Bodies.rectangle(p.x, d - wt / 2, span, wt, options));
    if (r === "bottom") made.push(Bodies.rectangle(p.x, HEIGHT - d + wt / 2, span, wt, options));
    if (r === "left") made.push(Bodies.rectangle(d - wt / 2, p.y, wt, span, options));
    if (r === "right") made.push(Bodies.rectangle(WIDTH - d + wt / 2, p.y, wt, span, options));
  }
  made.forEach((w) => {
    w.pocketRef = p;
    if (PhysicsState.isWallsFire) w.isOnFire = true;
  });
  return made;
}
// An edge pocket: one in the table's edge (not a hole in the middle, not a shop pocket)
function isEdgePocket(p) {
  return !p.isHole && !p.type.startsWith("shop");
}
// The barriers closing pockets to every ball (see CLOSED POCKETS: BARRIERS), kept in step with isPocketLocked every
// physics step: added when a pocket closes, removed when it opens.
function refreshClosedPocketWalls() {
  if (!PhysicsState.closedPocketWalls) PhysicsState.closedPocketWalls = [];
  // remove the walls of pockets that are open now (or gone)
  for (let i = PhysicsState.closedPocketWalls.length - 1; i >= 0; i--) {
    let w = PhysicsState.closedPocketWalls[i];
    if (PhysicsState.activePockets.includes(w.pocketRef) && isPocketLocked(w.pocketRef)) continue;
    Composite.remove(engine.world, w);
    PhysicsState.closedPocketWalls.splice(i, 1);
    let k = PhysicsState.walls.indexOf(w);
    if (k >= 0) PhysicsState.walls.splice(k, 1);
  }
  // add walls for closed edge pockets that don't have them yet
  PhysicsState.activePockets.forEach((p) => {
    if (!isEdgePocket(p) || !isPocketLocked(p)) return;
    if (PhysicsState.closedPocketWalls.some((w) => w.pocketRef === p)) return;
    let made = createPocketMouthWalls(p);
    made.forEach((w) => {
      PhysicsState.closedPocketWalls.push(w);
      PhysicsState.walls.push(w);
    });
    if (made.length) Composite.add(engine.world, made);
  });
}

function getRandomPosition() {
  const props = getDynamicProperties();

  const maxSafeRadius = props.ballRadius * 2.0;

  return {
    x: maxSafeRadius * 2.5 + Math.random() * (WIDTH - maxSafeRadius * 5),
    y: maxSafeRadius * 2.5 + Math.random() * (HEIGHT - maxSafeRadius * 5)
  };
}

function isConfigOverlapping(x, y, configList, label) {
  const props = getDynamicProperties();
  const maxSafeRadius = props.ballRadius * 2.0;
  let minSafeDistance = maxSafeRadius * 2 + props.ballRadius * 0.5;

  let pocketPadding = maxSafeRadius * 1.5;
  if (PhysicsState.isBlackHole) {
    pocketPadding = Math.max(
      pocketPadding,
      props.pocketRadius * 2.5 + props.ballRadius
    );
  }

  if (getPocketAt(x, y, pocketPadding)) return true;

  const repulseRadius = props.ballRadius * 7;

  for (let c of configList) {
    let dist = Math.hypot(x - c.x, y - c.y);
    let requiredDist = minSafeDistance;

    if (PhysicsState.isRepulsive) {
      // ("Cue ball repels other balls": keep room around whichever ball is the cue, by role, not just the white)
      if (RuleState.playerRoles.includes(label) || RuleState.playerRoles.includes(c.label)) {
        requiredDist = Math.max(requiredDist, repulseRadius + props.ballRadius);
      }
    }

    if (dist < requiredDist) {
      return true;
    }
  }

  return false;
}

function generateBaseBallConfig() {
  // Caps each placement search so a crowded table can never hang the game
  const MAX_PLACEMENT_ATTEMPTS = 500;
  let baseConfig = [];
  let cuePos;

  if (RuleState.isWhiteCenter) {
    cuePos = { x: WIDTH / 2, y: HEIGHT / 2 };
  } else {
    let cueAttempts = 0;
    do {
      cuePos = getRandomPosition();
      cueAttempts++;
    } while (
      (isConfigOverlapping(cuePos.x, cuePos.y, baseConfig, "white") ||
        (RuleState.lastCuePos &&
          Math.hypot(
            cuePos.x - RuleState.lastCuePos.x,
            cuePos.y - RuleState.lastCuePos.y
          ) < 100)) &&
      cueAttempts < MAX_PLACEMENT_ATTEMPTS
    );
  }
  RuleState.lastCuePos = { x: cuePos.x, y: cuePos.y };
  baseConfig.push({
    id: "cue",
    x: cuePos.x,
    y: cuePos.y,
    label: "white",
    color: THEME.white
  });

  let redPos;
  let redAttempts = 0;
  do {
    redPos = getRandomPosition();
    redAttempts++;
  } while (
    (isConfigOverlapping(redPos.x, redPos.y, baseConfig, "red") ||
      (RuleState.lastRedPos &&
        Math.hypot(
          redPos.x - RuleState.lastRedPos.x,
          redPos.y - RuleState.lastRedPos.y
        ) < 100)) &&
    redAttempts < MAX_PLACEMENT_ATTEMPTS
  );
  RuleState.lastRedPos = { x: redPos.x, y: redPos.y };
  baseConfig.push({
    id: "red",
    x: redPos.x,
    y: redPos.y,
    label: "red",
    color: THEME.red
  });

  let currentTableInTier = getTableInTier(RuleState.currentStage);
  // One table per tier (sometimes) also deals an 8 ball: an ordinary extra target ball (label "black") whose pot
  // wins the table like the red's, plus a reward afterwards. See "THE 8 BALL" above offerEightBallRewardIfWon.
  if (currentTableInTier === RuleState.eightBallTableForTier) {
    let ebPos;
    let ebAttempts = 0;
    do {
      ebPos = getRandomPosition();
      ebAttempts++;
    } while (
      isConfigOverlapping(ebPos.x, ebPos.y, baseConfig, "black") &&
      ebAttempts < MAX_PLACEMENT_ATTEMPTS
    );
    baseConfig.push({
      id: "eight_ball",
      x: ebPos.x,
      y: ebPos.y,
      label: "black",
      color: THEME.ink,
      configId: "eight_ball"
    });
    if (!RuleState.targetRoles.includes("black")) {
      RuleState.targetRoles.push("black");
    }
  }

  let tier = getTierOf(RuleState.currentStage);
  let currentBlueCap = getBlueCap(tier); // (Vault Mode's differ: see VAULT MODE'S TIERS)
  let rawNumBlues =
    Math.floor(
      Math.random() * (currentBlueCap - BaseConfig.MIN_BLUE_BALLS + 1)
    ) + BaseConfig.MIN_BLUE_BALLS;
  for (let i = 0; i < rawNumBlues; i++) {
    let pos;
    let blueAttempts = 0;
    do {
      pos = getRandomPosition();
      blueAttempts++;
    } while (
      isConfigOverlapping(pos.x, pos.y, baseConfig, "blue") &&
      blueAttempts < MAX_PLACEMENT_ATTEMPTS
    );
    baseConfig.push({
      id: `blue_${i}`,
      x: pos.x,
      y: pos.y,
      label: "blue",
      color: THEME.blue
    });
  }

  if (RuleState.isTableMines) {
    let numMines = CardState.activeCards.filter(
      (m) => m.isKept === undefined
    ).length;
    for (let i = 0; i < numMines; i++) {
      let pos;
      let mineAttempts = 0;
      do {
        pos = getRandomPosition();
        mineAttempts++;
      } while (
        isConfigOverlapping(pos.x, pos.y, baseConfig, "mine") &&
        mineAttempts < MAX_PLACEMENT_ATTEMPTS
      );
      baseConfig.push({
        id: `mine_${i}`,
        x: pos.x,
        y: pos.y,
        label: "mine",
        color: THEME.ink,
        sizeClass: 1
      });
    }
  }

  return baseConfig;
}

function generateStage() {
  UIState.isPostWinPlayout = false;
  UIState.isFastForwarding = false;
  UIState.lightningScorches = [];
  UIState.winRings = []; // (a new table starts without the last one's win rings)
  // This table was won but the game closed before moving on: keep the win and move straight on (checked before any
  // restore, since a won table's save no longer has its target ball and would otherwise be rebuilt and replayed)
  if (resumePendingWin()) return;
  // The shop was left but the game closed before the next table was set up: leave it again (see LEAVING THE SHOP)
  if (resumeShopExit()) return;
  UIState.scorchNodes = []; // a new table starts clean (leftover fire is put back once the table is built)
  // ...and locked pockets start locked, unless this is the table being reopened after its first shot (see the hazard)
  PhysicsState.isTargetUnlocked = CardState.isRestored ? !!RuleState.pocketsUnlocked : false;
  RuleState.startDealStage = null; // this table's deal is stored once it's dealt (setupStagePhase2)
  RuleState.currentTip = null;
  if (!RuleState.isShopNext && !CardState.isRestored) {
    prepareNextTableHazards();
  }

  RuleState.trickShotRewardedThisStage = false;
  RuleState.trickShotReasons = [];
  RuleState.winType = null;
  RuleState.bankedCurrency = 0;
  RuleState.stageBluesDestroyed = 0;
  RuleState.scrapUsedThisStage = false;
  RuleState.replaceUsedThisStage = false;
  RuleState.modsScrappedThisStage = [];
  RuleState.pauseUsedThisStage = false;
  RuleState.banBountyClaimedThisStage = false;
  RuleState.hazardShuffledAnnouncedThisStage = false;
  if (!CardState.isRestored) {
    RuleState.sparesLostThisTable = 0; // (see refundSparesLostThisTable)
    RuleState.freeShotUsedThisStage = false;
    RuleState.shufflesRemaining = 2;
    RuleState.hasTakenFirstShotThisStage = false;
    RuleState.cueBallPlacedThisStage = false;
    RuleState.banBulletsFired = false;
  }
  RuleState.redIsCueConsumed = false;

  if (!CardState.isRestored) {
    RuleState.calledPocket = null;
    RuleState.callShotConsumedThisStage = false;
  }
  UIState.isCallingShot = false;
  RuleState.slotTaxAppliedThisStage = false;
  RuleState.pendingMissBlues = 0;
  UIState.ballInHandSpots = null;

  if (RuleState.isShopNext) {
    setUpShop();
  }
  // A new lap of Endless: the hand, the New Card and the bonus slot are emptied before anything else touches them (a
  // slot machine spin, a watering can's drip...), and the lap screen comes before the table (see startTable, below)
  if (!CardState.isRestored && !RuleState.isShopActive && isLapStart(RuleState.currentStage)) startNewLap();

  if (!CardState.isRestored) {
    RuleState.currentTrivia = null;
  }

  UIState.hasStarted = false;
  UIState.isTableFrozen = true;
  engine.timing.timeScale = 0;

  if (CardState.pendingCards.length > 0 && !CardState.isRestored) {
    addPendingCardsToHand();
  }

  if (CardState.isRestored) {
    CardState.isRestored = false;
    setupStagePhase1(true);
  } else {
    spinSlotMachine(); // (a Slot machine slot card changes at the start of each table)
    dripFaucet(); // (and a Watering Can drips into the hand)
    const startTable = () => {
      if (RuleState.isShopActive) {
        setupStagePhase1(false);
      } else if (isLapStart(RuleState.currentStage)) {
        // A new lap of Endless: the lap screen (its options, which give Tier 1 its hazards; Endless's start screen at a
        // run's start) instead of Tier 1's screen, then a card for the empty hand (see openLapCardPick), then the New
        // Card
        openLapScreen(() => openLapCardPick(() => advanceStageCards(() => setupStagePhase1(false))));
      } else if (isTierStart(RuleState.currentStage)) {
        // The first table of a tier: the tier screen first (its news, hazard and pick), then the New Card
        openTierScreen(() => advanceStageCards(() => setupStagePhase1(false)));
      } else {
        advanceStageCards(() => setupStagePhase1(false));
      }
    };
    // (an Hourglass that ran out as the last table ended gives its prize first)
    if (!offerHourglassPrize(startTable)) startTable();
  }
}

// ---- VAULT MODE'S HAZARD PICKS (see VAULT MODE'S TIERS): from Tier 2 on, the tier screen offers new hazards (never
// one the run has had, or a banned one) and the player picks the tier's: 1 of 2 in Tier 2, 2 of 3 in Tier 3. The offers
// are rolled from the run's seed, so reloading offers the same ones; the preview card can roll them early (it shows
// them, and they're kept for the tier: see previewVaultHazards).
function getVaultHazardOffers(tier) {
  const notUsable = (h) => !h || RuleState.runHazards.includes(h) || RuleState.bannedHazards.includes(h);
  if (Array.isArray(RuleState.previewedNextHazards)) return RuleState.previewedNextHazards.filter((h) => !notUsable(h));
  let available = HazardLibrary.map((h) => h.id).filter((h) => !notUsable(h));
  let localRandom = createPRNG(RuleState.runSeed + tier * 1234);
  return shuffledWith(localRandom, available).slice(0, vaultTierValue(VAULT_MODE_TIERS.hazardOffers, tier));
}
function getVaultHazardPicks(tier, offerCount) {
  return Math.min(vaultTierValue(VAULT_MODE_TIERS.hazardPicks, tier), offerCount);
}
// The offers in words: "A or B (your pick)", or "pick 2 of A, B & C" (or just the names, if every one will be used)
function describeVaultHazardOffers(offers, tier) {
  let names = offers.filter(Boolean).map(hazardTitleWithBan);
  if (!names.length) return "None";
  let picks = getVaultHazardPicks(tier, names.length);
  let list = (joiner) => (names.length > 1 ? names.slice(0, -1).join(", ") + joiner + names[names.length - 1] : names[0]);
  if (picks >= names.length) return list(" & ");
  return picks === 1 ? `${list(" or ")} (your pick)` : `pick ${picks} of ${list(" & ")}`;
}
// The preview card in Vault Mode (see the hazard_preview card): what it shows. Before a tier with hazard picks, that
// tier's offers (rolled now and kept for it); during the final tier, its hazards, which don't change.
function previewVaultHazards(currentTier, targetTier) {
  if (currentTier >= getFinalTierIndex() && !RuleState.isShopActive) {
    if (RuleState.currentStage >= getFinalStage()) return "No more hazards";
    let names = getRolledHazards().filter(Boolean).map(hazardTitleWithBan);
    return names.length ? names.join(" & ") : "None";
  }
  if (!Array.isArray(RuleState.previewedNextHazards)) {
    RuleState.previewedNextHazards = getVaultHazardOffers(targetTier);
    RuleState.previewedNextHazard = null;
  }
  return describeVaultHazardOffers(RuleState.previewedNextHazards, targetTier);
}

// The coming table's hazards: at a tier's first table its hazards are rolled; every table, this one's are picked
// from them (see generateStage)
function prepareNextTableHazards() {
  let tier = getTierOf(RuleState.currentStage);

  if (isTierStart(RuleState.currentStage)) {
    RuleState.tierExtraHazards = []; // (a new tier draws its own below: see EXTRA HAZARDS)
    let pre = RuleState.previewedNextHazard;
    if (pre === "Assorted" || pre === "None") {
      RuleState.previewedNextHazard = null;
    }

    let eightBallRandom = getStableRandom("eightBallTable"); // (see getStableRandom: no rerolling by reloading)
    if (eightBallRandom() < 0.5) {
      RuleState.eightBallTableForTier = Math.floor(eightBallRandom() * 9) + 1;
    } else {
      RuleState.eightBallTableForTier = null;
    }
  }

  if (tier === 0) {
    clearTableHazards();
  } else if (isVaultModeRun()) {
    // Vault Mode, Tier 2 on: the tier's hazards are picked on the tier screen (which comes next) from these offers, and
    // stay for the tier; a banned one stays off. See VAULT MODE'S HAZARD PICKS.
    if (isTierStart(RuleState.currentStage)) {
      RuleState.bannedHazardSlots = [];
      RuleState.vaultHazardOffers = getVaultHazardOffers(tier);
      RuleState.previewedNextHazards = null;
      RuleState.previewedNextHazard = null;
      clearTableHazards();
    }
  } else if (tier >= 1 && tier < getFinalTierIndex()) {
    setTableHazardSlot(1, null); // (one hazard per tier until the final tier)
    if (isTierStart(RuleState.currentStage)) {
      RuleState.bannedHazardSlots = [];
      if (RuleState.previewedNextHazard) {
        setTableHazardSlot(0, RuleState.previewedNextHazard);
        RuleState.previewedNextHazard = null;
      } else {
        let rolled = rollTierHazard(tier);
        if (rolled) {
          if (!RuleState.runHazards.includes(rolled.id)) RuleState.runHazards.push(rolled.id);
          noteRolledHazard(rolled.id);
          setTableHazardSlot(0, rolled.id);
        } else {
          setTableHazardSlot(0, null);
        }
      }
    }
  } else if (tier >= getFinalTierIndex()) {
    // The final tier: every table draws two of the run's three hazard slots (a banned hazard leaves an empty slot).
    // A preview of this table's hazards (from the preview card) is used as shown; any preview is done with now.
    let previewed = RuleState.previewedNextHazards;
    RuleState.previewedNextHazards = null;
    RuleState.previewedNextHazard = null;
    let pair = Array.isArray(previewed)
      ? previewed.map((h) => (h && RuleState.runHazards.includes(h) ? h : null))
      : pickAssortedHazards(RuleState.currentStage);
    if (!pair[0] && pair[1]) pair = [pair[1], null];
    setTableHazards([pair[0] || null, pair[1] || null]);
    // (this table's slots whose hazard is banned: shown as "(banned)")
    RuleState.bannedHazardSlots = pickAssortedHazardSlots(RuleState.currentStage).filter(
      (h) => h && RuleState.bannedHazards.includes(h)
    );
  }
  // (Endless: a tier's extra hazards, drawn at its start once its own are rolled, so they're never the same ones. A
  // lap's Tier 1 with options gets them from the option picked instead: see EXTRA HAZARDS.)
  if (isTierStart(RuleState.currentStage) && !isLapStartWithOptions()) {
    RuleState.tierExtraHazards = drawExtraHazards(getExtraHazardCount(), getStableRandom("tierExtraHazards"));
  }
  applyExtraTableHazards();
}
// ---- A tier's hazard, rolled (Classic's Tiers 2-4, and the same tiers of each Endless lap): one the run hasn't had and
// isn't banned, seeded by the run, the tier and the lap, so the preview card's early roll (see handleCardRemoval) and
// the tier's own come out the same. A long Endless run can have every hazard: then it's one from an earlier lap (never
// one already in this lap). (Classic's rolls are what they always were: its lap is 0.)
function rollTierHazard(tier) {
  let notBanned = (h) => !RuleState.bannedHazards.includes(h.id);
  let pool = HazardLibrary.filter((h) => notBanned(h) && !RuleState.runHazards.includes(h.id));
  if (pool.length === 0 && isEndlessRun()) {
    let thisLap = getRolledHazardList();
    pool = HazardLibrary.filter((h) => notBanned(h) && !thisLap.includes(h.id));
  }
  if (pool.length === 0) return null;
  let localRandom = createPRNG(RuleState.runSeed + tier * 1234 + getLapOf(RuleState.currentStage) * 99991);
  return pool[Math.floor(localRandom() * pool.length)];
}
// ---- EXTRA HAZARDS: each Endless lap after the first adds one hazard to every tier (see ENDLESS'S CLIMB): Lap 2's
// tiers have 1, 2, 2, 2 and 2 + 1 (the final tier's two assorted, then the extra), Lap 3's 2, 3, 3, 3 and 2 + 2... A
// tier's extra hazards are drawn at its start and are on every table of it, after the table's own hazards: they never
// shuffle with the final tier's assorted pair. They're hazards that aren't this lap's own (the tier rolls), the
// table's, or banned, seeded by the tier's first table (reloading draws the same ones). A lap's Tier 1 (no hazards of
// its own) gets them from its lap screen: with options, each option has a set of them, and the one picked is the tier's
// (see applyLapOption); without, they're drawn at random like any tier's. They aren't the run's hazards: the tier rolls
// and the final tier's pairs never use them, and the preview card doesn't show them. (v39-v49: they came from the "An
// extra hazard each tier" drawback, picked out of offers at each tier's start; before v39 drawn for every table.)
function getExtraHazardCount() {
  return isEndlessRun() ? getLapOf(RuleState.currentStage) * LAP_HAZARD_STEP : 0;
}
// A lap's Tier 1 whose lap screen has options (its hazards come from the one picked: see getLapOffers)
function isLapStartWithOptions() {
  let lap = getLapOf(RuleState.currentStage);
  return isEndlessRun() && lap >= 1 && lap <= LAP_CHOICE_LAPS && isLapStart(RuleState.currentStage);
}
// count hazards drawn for the tier (fewer if not enough are left): not this lap's own, the table's, banned, or in
// exclude
function drawExtraHazards(count, random, exclude = []) {
  if (count <= 0) return [];
  let used = new Set([...getRolledHazards(), ...getRolledHazardList(), ...exclude]);
  let pool = HazardLibrary.map((h) => h.id).filter((h) => !used.has(h) && !RuleState.bannedHazards.includes(h));
  return shuffledWith(random, pool).slice(0, count);
}
// The table's hazards: its own (the first TABLE_HAZARD_SLOTS slots), then the tier's extra hazards (running this
// again for the same table replaces them, it never piles them up)
function applyExtraTableHazards() {
  let slots = getRolledHazards();
  let own = slots.slice(0, TABLE_HAZARD_SLOTS);
  let extras = isEndlessRun()
    ? (RuleState.tierExtraHazards || []).filter((h) => !own.includes(h) && !RuleState.bannedHazards.includes(h))
    : [];
  if (extras.length === 0) {
    if (slots.length > TABLE_HAZARD_SLOTS) setTableHazards(own);
    return;
  }
  setTableHazards([...own, ...extras]);
}

// The shop: its cards for sale, its prices and its pockets (see generateStage)
function setUpShop() {
  RuleState.isShopActive = true;
  RuleState.isShopNext = false;

  let availableShopMods = CardLibrary.filter(
    (modDef) =>
      isCardInRun(modDef.id) &&
      !isCardOwned(modDef.id) &&
      !(CardState.proposedCard && CardState.proposedCard.isKept && CardState.proposedCard.id === modDef.id) &&
      modDef.category !== "ban_me"
  );

  let shopRandom = getStableRandom("shop"); // (see getStableRandom: no rerolling by reloading)
  for (let i = availableShopMods.length - 1; i > 0; i--) {
    let j = Math.floor(shopRandom() * (i + 1));
    [availableShopMods[i], availableShopMods[j]] = [
      availableShopMods[j],
      availableShopMods[i]
    ];
  }

  // One card of each color, in SHOP_CARD_CATEGORIES order (a color with nothing left to sell shows "Sold out")
  let pickedShopMods = SHOP_CARD_CATEGORIES.map((cat) => availableShopMods.find((m) => m.category === cat) || null);

  let currentMaxTtl = getCurrentMaxTtl();
  CardState.shopMods = pickedShopMods.map((modDef) =>
    modDef
      ? {
          id: modDef.id,
          ttl: currentMaxTtl,
          newlyLockedThisStage: true,
          isPaused: false,
          investmentValue: modDef.id === "investment_mod" ? BaseConfig.INVESTMENT_BASE_VALUE * 2 : undefined
        }
      : null
  );

  if (
    CardState.proposedCard &&
    !CardState.proposedCard.isKept
  ) {
    if (!CardState.proposedCard.isBanned) {
      // Skipped (see advanceStageCards)
      onNewCardSkipped(CardState.proposedCard);
      if (getLastHazards().includes("delete_skipped")) {
        // (destroyed: it rips in half where it was, with no removal effects, see DESTROYED CARDS)
        destroyCard(CardState.proposedCard, document.querySelector("#new-mod-slot .mod-card"));
        addNotification("Skipped card destroyed!", "bad");
      } else {
        handleCardRemoval(CardState.proposedCard, false, true);
      }
    }
  }

  CardState.activeCards = CardState.activeCards.filter(
    (mod) => {
      if (mod.queuedForRemoval) {
        handleCardRemoval(mod);
        return false;
      }
      return true;
    }
  );

  if (
    CardState.proposedCard &&
    CardState.proposedCard.isKept
  ) {
    registerActiveCard(
      CardState.proposedCard.id,
      CardState.proposedCard.ttl,
      CardState.proposedCard.banValue
    );
  }
  CardState.proposedCard = null;
}

// Cards waiting to join the hand join it now, set up like a card taken with the Take button (see generateStage)
function addPendingCardsToHand() {
  // Used stash cards go through registerActiveCard so they're tracked and
  // set up exactly like a card taken with the Take button
  CardState.pendingCards.forEach((pendingMod) => {
    let activatedMod = registerActiveCard(
      pendingMod.id,
      pendingMod.ttl,
      pendingMod.banValue
    );
    if (pendingMod.targetCategory !== undefined) {
      activatedMod.targetCategory = pendingMod.targetCategory;
    }
  });
  CardState.pendingCards = [];
}

// Dealing the table: the layout, the hand's cards popping in one by one, the saved deal, and the table set going
// (see generateStage, setupStagePhase1)
async function setupStagePhase2(isRestoring) {
  UIState.isTransitioning = true;
  UIState.isTableFrozen = true;

  const realActive = [...CardState.activeCards];
  const realProposed = CardState.proposedCard
    ? { ...CardState.proposedCard }
    : null;

  if (isRestoring) {
    let savedTable = safeParse("billiards_table_state", null);
    let isValidSave = false;

    if (savedTable && savedTable.length > 0) {
      let hasCue = savedTable.some(
        (b) => RuleState.playerRoles.includes(b.label) || b.label === "white"
      );
      let hasTarget = savedTable.some(
        (b) =>
          RuleState.targetRoles.includes(b.label) ||
          (RuleState.isAltWinBlue && b.label === "blue")
      );

      if (RuleState.isShopActive || (hasCue && hasTarget)) {
        isValidSave = true;
      }
    }

    if (isValidSave) {
      CardState.activeCards = realActive;
      CardState.proposedCard = realProposed;
      applyCardEffects();

      let savedPockets = safeParse("billiards_pockets_state", null);
      if (savedPockets) {
        PhysicsState.activePockets = savedPockets;
      }

      buildTableGeometry();
      instantiateTable(savedTable, true);
      UIState.ballInHandSpots = null;

      let savedDeal = safeParse("billiards_start_deal", null);
      if (savedDeal && savedDeal.deal && savedDeal.stage === RuleState.currentStage) {
        RuleState.startDeal = savedDeal.deal;
        RuleState.startDealStage = savedDeal.stage;
        RuleState.startScorchNodes = savedDeal.scorch || [];
      }
      let savedInitial = safeParse("billiards_initial_table_state", null);
      if (savedInitial && savedInitial.length > 0) {
        PhysicsState.initialTableSnapshot = savedInitial;
      } else {
        PhysicsState.initialTableSnapshot = JSON.parse(
          JSON.stringify(savedTable)
        );
      }

      let savedScorch = safeParse("billiards_scorch_nodes", []);
      if (savedScorch && savedScorch.length > 0) {
        UIState.scorchNodes = savedScorch;
      }

      UIState.isTransitioning = false;
      if (
        DerivedState.isHazardActive("call_your_shot") &&
        !RuleState.callShotConsumedThisStage &&
        !RuleState.calledPocket &&
        !RuleState.isShopActive
      ) {
        UIState.isCallingShot = true;
        UIState.isTableFrozen = true;
        engine.timing.timeScale = 0;
      }

      chargeInterruptedShot(); // (after the table is rebuilt: a miss can add a blue ball to it)
      AudioSys.playProceduralStageMusic();
      return;
    } else {
      isRestoring = false;
    }
  }

  const isNullifierActive = realActive.some(
    (m) => m.id === "nullifier" && !isEffectivelyPaused(m)
  );
  let allSequenceMods = [];
  realActive.forEach((mod) => {
    if (isEffectivelyPaused(mod)) return;
    allSequenceMods.push(mod);
  });

  if (realProposed && !isNullifierActive) {
    if (!isEffectivelyPaused(realProposed)) {
      allSequenceMods.push(realProposed);
    }
  }

  if (!isRestoring) {
    CardState.activeCards = [...allSequenceMods];
    CardState.proposedCard = null;
  }

  applyCardEffects();
  buildTableGeometry();

  let baseConfig = [];

  if (RuleState.isShopActive) {
    baseConfig.push({
      id: "cue",
      x: shopUnit(SHOP_LAYOUT.cue.x), // (see THE SHOP's layout)
      y: shopUnit(SHOP_LAYOUT.cue.y),
      label: "white",
      color: THEME.white
    });
  } else {
    // (stable rolls, see getStableRandom: reopening the game before this table is saved deals the same layout)
    baseConfig = withStableRandom("layout", () => generateBaseBallConfig());
  }

  if (!isRestoring && allSequenceMods.length > 0 && !RuleState.isShopActive) {
    UIState.isAnimatingMods = true;

    CardState.activeCards = [];
    applyCardEffects();
    buildTableGeometry();
    instantiateTable(baseConfig);

    await new Promise((r) => setTimeout(r, BaseConfig.POP_INTERVAL));

    let currentSequence = [];
    for (let i = 0; i < allSequenceMods.length; i++) {
      let modToAdd = allSequenceMods[i];

      if (
        realProposed &&
        modToAdd.id === realProposed.id &&
        i === allSequenceMods.length - 1
      ) {
        CardState.proposedCard = realProposed;
      } else {
        currentSequence.push(modToAdd);
        CardState.activeCards = currentSequence;
      }

      UIState.poppingModId = modToAdd.id;

      applyCardEffects();
      buildTableGeometry();

      let stepConfig = [...baseConfig];
      if (PhysicsState.isHalfBlues) {
        const result = withStableRandom("halfBlues", () => applyHalfBlues(stepConfig));
        stepConfig = result.finalConfig;
      }

      instantiateTable(stepConfig);
      AudioSys.playSFX("pop", 0.4, 1.0 + i * 0.15);

      if (i < allSequenceMods.length - 1) {
        await new Promise((r) => setTimeout(r, BaseConfig.POP_INTERVAL));
      }
    }

    UIState.isAnimatingMods = false;
  }

  UIState.poppingModId = null;
  CardState.activeCards = realActive;
  CardState.proposedCard = realProposed;

  applyCardEffects();
  buildTableGeometry();

  if (!isRestoring) {
    // (every card in play this table, a Vault or Extra Seat card included: see getCardsInPlay)
    getCardsInPlay().forEach((m) => {
      if (!isEffectivelyPaused(m)) {
        RuleState.currentRunModTicks[m.id] =
          (RuleState.currentRunModTicks[m.id] || 0) + 1;
      }
    });
  }

  let finalConfig = [...baseConfig];
  let removedBluesCount = 0;

  if (PhysicsState.isHalfBlues && !RuleState.isShopActive) {
    const result = withStableRandom("halfBlues", () => applyHalfBlues(baseConfig));
    finalConfig = result.finalConfig;
    removedBluesCount = result.removedBluesCount;
  }

  instantiateTable(finalConfig);
  convertBluesToHoles(); // (see BLUE HOLES)
  withStableRandom("bountyMark", () => markBountyBlue());
  UIState.ballInHandSpots = null;
  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
  if (!RuleState.isShopActive) {
    // Remember this table's deal (before Half Blues, and after it), so a ban can re-deal it with the cards still held
    // (and where the doubled blues' clones went, see DOUBLED BLUES)
    RuleState.startDeal = {
      base: JSON.parse(JSON.stringify(baseConfig)),
      afterHalf: JSON.parse(JSON.stringify(finalConfig)),
      clones: getBlueClonePlaces(),
      w: WIDTH,
      h: HEIGHT
    };
    RuleState.startDealStage = RuleState.currentStage;
  }
  if (removedBluesCount > 0 && !isRestoring) {
    // (just a note: removed blues aren't destroyed, so they pay nothing. See applyHalfBlues)
    setTimeout(() => {
      addNotification(
        `${removedBluesCount} blue ball${removedBluesCount > 1 ? "s" : ""} removed by card`
      );
    }, 500);
  }

  if (RuleState.isBlueMega && !RuleState.isShopActive && !isRestoring) {
    let rawNumBlues = baseConfig.filter((c) => c.label === "blue").length;
    let finalBlueCount = rawNumBlues - removedBluesCount;
    if (finalBlueCount > 1) {
      setTimeout(() => {
        let sizeStr = finalBlueCount > 4 ? "huge" : "large";
        let countStr = RuleState.isDoubleBlues ? "2" : "1";
        let pluralStr = RuleState.isDoubleBlues ? "balls" : "ball";
        addNotification(
          `${finalBlueCount} blue balls combined into ${countStr} ${sizeStr} blue ${pluralStr}`
        );
      }, 1000);
    }
  }

  if (
    RuleState.carriedScorchNodes &&
    RuleState.carriedScorchNodes.length > 0
  ) {
    if (!RuleState.isShopActive) {
      UIState.scorchNodes = fitScorchNodesToTable(RuleState.carriedScorchNodes);
      RuleState.carriedScorchNodes = [];
    }
    // (in the shop, the carried fire waits for the next table: see captureCarriedFire)
  }
  RuleState.startScorchNodes = fitScorchNodesToTable(UIState.scorchNodes); // the leftover fire this table started with
  PlayLog.noteDeal(); // (an entry started before the deal gets the dealt table's first line)
  noteEndlessTableReached(); // (Endless: its best, and the lap's last table, see ENDLESS)

  UIState.isTransitioning = false;

  if (
    DerivedState.isHazardActive("call_your_shot") &&
    !RuleState.callShotConsumedThisStage &&
    !RuleState.calledPocket &&
    !RuleState.isShopActive
  ) {
    UIState.isCallingShot = true;
    UIState.isTableFrozen = true;
    engine.timing.timeScale = 0;
  }

  saveProgress();
  clearPendingWin(); // the new table is saved, so the last table's win is fully behind us
  clearPendingShopExit(); // ...and so is the shop, if this table came after it
  AudioSys.playProceduralStageMusic();
}

// Before the deal: the setup screen (or straight on, restoring or in the shop), then setupStagePhase2 (see
// generateStage)
function setupStagePhase1(isRestoring = false) {
  if (!isRestoring) {
    const isNullifierActive = getCardsInPlay().some(
      (m) => m.id === "nullifier" && !isEffectivelyPaused(m)
    );
    let allSequenceMods = [];
    // (a Vault or Extra Seat card counts too: it's in play, see getCardsInPlay)
    getCardsInPlay().forEach((mod) => {
      if (isEffectivelyPaused(mod)) return;
      allSequenceMods.push(mod);
    });
    if (CardState.proposedCard && !isNullifierActive) {
      if (!isEffectivelyPaused(CardState.proposedCard)) {
        allSequenceMods.push(CardState.proposedCard);
      }
    }

    const hasShuffler = allSequenceMods.some(
      (m) => m.id === "hazard_shuffler"
    );
    // (worked out the same way as during play: with the shuffle card, each hazard is separately ignored or shuffled)
    let tableHazards = (hasShuffler ? getHazardShuffle() : getRolledHazards()).filter(Boolean);
    const hasMutator = tableHazards.includes("randomize_mod");
    const isFrozen = allSequenceMods.some((m) => m.id === "freeze_mods");

    if (hasMutator && !RuleState.isShopActive && !isFrozen) {
      let validTargets = CardState.activeCards;
      if (validTargets.length > 0) {
        // (stable rolls, see getStableRandom: reopening the game shuffles the same card into the same card)
        let shuffleRandom = getStableRandom("cardShuffleHazard");
        let targetMod =
          validTargets[Math.floor(shuffleRandom() * validTargets.length)];

        // What a hand card can be shuffled into. Never:
        // - a banned card, or one removed by the "skipped cards" hazard: those are gone from the run (deletedMods)
        // - a Ban Me card: the shuffled card lands in your hand, where a Ban Me card does nothing at all
        // - a card you already hold, in your hand, joining it, as the New Card, or in the stash (no duplicates:
        //   cards are tracked by name, so two copies would be scrapped, banned and checked as one)
        let availableForMutation = CardLibrary.filter(
          (modDef) =>
            isCardInRun(modDef.id) &&
            !isCardOwned(modDef.id) &&
            modDef.category !== "ban_me" &&
            modDef.id !== targetMod.id &&
            (CardState.proposedCard ? modDef.id !== CardState.proposedCard.id : true)
        );

        if (availableForMutation.length > 0) {
          CardState.pendingMutation = {
            targetMod: targetMod,
            pool: availableForMutation,
            // what it becomes is decided now; the setup screen's animation only shows it
            finalDef:
              availableForMutation[Math.floor(shuffleRandom() * availableForMutation.length)],
            oldDesc:
              CardLibrary.find((m) => m.id === targetMod.id)
                ?.title || ""
          };
        }
      }
    }
  }

  applyCardEffects();
  buildTableGeometry();
  if (!RuleState.isShopActive && !isRestoring) {
    openActionMenu("pre_game", () => setupStagePhase2(false));
  } else {
    setupStagePhase2(isRestoring);
  }
}

function resetStage(opts = {}) {
  // fromBan: a ban on a table still in play puts it back to its starting point (see redealAfterBan)
  const fromBan = !!opts.fromBan;
  clearPendingWin();
  // Cash banked on the table is lost with it, including any banked during a penalty's pause (the balls keep moving),
  // so it goes before the play log writes the attempt's last line: that line's cash is what's actually left (it used to
  // count the lost cash too, and could show more than the $99 the bank can hold)
  RuleState.bankedCurrency = 0;
  RuleState.stageBluesDestroyed = 0;
  if (fromBan) PlayLog.noteBanReset();
  PlayLog.onReset();
  // ---- A RESET ENDS THE SHOT: whatever shot was still going on the old table is over, and the reset table starts with
  // none (a penalty that resets the table has already charged for its shot: see resolvePenaltyShot). A penalty's reset
  // comes 2.5s after the pot, and if anything was still moving then (a hard shot, a burning blue, a missile on its way),
  // the shot used to stay "in flight" on the reset table: the table was frozen with Take and Ban disabled, and the next
  // tap, unfreezing it, judged that old shot over again and charged a second spare shot for it (often ending the run).
  // The save below also clears the shot-in-progress mark now, so a reload doesn't charge it again either.
  PhysicsState.shotInFlight = false;
  UIState.wasTableMoving = false;
  PhysicsState.shotFrames = 0;
  PhysicsState.movingReshotsUsed = 0;
  PhysicsState.earthquakeTriggeredThisShot = false;
  // the fire this table started with comes back, not fire lit since (see FIRE CARRIES OVER)
  RuleState.carriedScorchNodes = (RuleState.startScorchNodes || []).map((n) => ({ ...n }));
  UIState.scorchNodes = []; // the reset table starts clean (its starting fire is put back below)
  PhysicsState.isTargetUnlocked = false; // ...and locked pockets lock again
  UIState.lightningScorches = [];

  RuleState.banBulletsFired = false; // (the reset table sets the ban bullets loose again: see spawnBanBullets)
  RuleState.currentNoScratchStreak = 0;
  RuleState.currentHoleInOneStreak = 0;
  RuleState.scrapUsedThisStage = false;
  RuleState.replaceUsedThisStage = false;
  RuleState.pauseUsedThisStage = false;
  RuleState.montyHallTriggered = false;
  RuleState.montyHallSwitched = false;
  RuleState.banBountyClaimedThisStage = false;
  RuleState.redIsCueConsumed = false;

  if (!fromBan) {
    // (a ban keeps the called pocket: it was chosen as part of the table's start)
    RuleState.calledPocket = null;
    RuleState.callShotConsumedThisStage = true;
    UIState.isCallingShot = false;
  }
  CardState.activeCards.forEach((mod) => {
    mod.newlyLockedThisStage = false;
  });

  RuleState.trickShotRewardedThisStage = false;
  RuleState.trickShotReasons = [];

  applyCardEffects();
  buildTableGeometry();
  if (fromBan && RuleState.startDeal && RuleState.startDealStage === RuleState.currentStage) {
    redealAfterBan();
  } else {
    instantiateTable(PhysicsState.initialTableSnapshot, true);
  }
  if (fromBan && UIState.isCallingShot) {
    UIState.isTableFrozen = true;
    engine.timing.timeScale = 0;
  }
  if (RuleState.carriedScorchNodes && RuleState.carriedScorchNodes.length > 0) {
    if (!RuleState.isShopActive) {
      UIState.scorchNodes = fitScorchNodesToTable(RuleState.carriedScorchNodes);
    }
    RuleState.carriedScorchNodes = [];
  }

  saveProgress();
  AudioSys.playProceduralStageMusic();
}

// Ends the run (the end screen's "Main menu", or "Hold to reset run") and goes to the main menu: the next run starts from there
// (see THE MAIN MENU)
function resetGameRun() {
  clearRunState();
  openMainMenu();
}
// Wipes the saved run and puts every run value back to a fresh run's (lifetime stats and the play log are kept). Nothing
// is saved: a run is only saved once one is started (see startRun).
function clearRunState() {
  // Only clear this game's keys; localStorage is shared by everything on the origin
  let billiardsKeys = [];
  for (let i = 0; i < localStorage.length; i++) {
    let key = localStorage.key(i);
    if (key && key.startsWith("billiards_") && key !== PLAYLOG_KEY && key !== SETTINGS_KEY) billiardsKeys.push(key);
  }
  billiardsKeys.forEach((key) => localStorage.removeItem(key));
  SaveStore.clear(); // (the saved run was one of those entries)
  try {
    localStorage.setItem("billiards_save_version", String(SAVE_VERSION)); // keep the version stamp the reset just removed
  } catch (err) {}
  PlayLog.closeOpenRun("reset");
  saveGlobalStats();

  RuleState.currentTip = null;
  RuleState.currentStage = 1;
  RuleState.shots = 0;
  RuleState.shotsRemaining = BaseConfig.STARTING_SHOTS;
  RuleState.runEnded = false;
  RuleState.runWon = false;
  RuleState.runPlayMs = 0;
  RuleState.runSeed = Math.floor(Math.random() * 9999999); // (rolled again, and saved, when a run starts: see startRun)
  RuleState.runMode = "classic";
  RuleState.vaultModeCard = null;
  RuleState.lapPerks = []; // (Endless: see ENDLESS)
  RuleState.bonusSlotDisabled = false;
  RuleState.lapHazardStart = 0;
  RuleState.lapStartedAt = 0;
  RuleState.endlessBestAtStart = 0;
  RuleState.lastSpareLoss = null;
  RuleState.pendingSpareCause = null;
  RuleState.endlessFromClassic = false;
  RuleState.keepGoingPlayMs = 0;
  RuleState.tierExtraHazards = [];
  RuleState.pocketsUnlocked = false;
  RuleState.winType = null;
  RuleState.modUsageTracker = {};
  RuleState.currentRunModTicks = {};
  RuleState.tierRatioHistory = [];
  RuleState.totalBluesSunk = 0;
  RuleState.blueCurrency = BaseConfig.STARTING_CURRENCY;
  RuleState.currencyEarnedThisRun = 0;
  RuleState.currentNoScratchStreak = 0;
  RuleState.longestNoScratchStreak = 0;
  RuleState.currentHoleInOneStreak = 0;
  RuleState.longestHoleInOneStreak = 0;
  RuleState.triviaCorrectTotal = 0;
  RuleState.triviaWrongTotal = 0;
  RuleState.bannedCards = [];
  RuleState.deletedMods = [];
  RuleState.bankedCurrency = 0;
  RuleState.stageBluesDestroyed = 0;
  RuleState.currentStageShots = 0;
  RuleState.sparesLostThisTable = 0;
  RuleState.isShopNext = false;
  RuleState.isShopActive = false;
  RuleState.hasLostSpareThisRun = false;
  RuleState.scrapUsedThisStage = false;
  RuleState.freeShotUsedThisStage = false;
  RuleState.pauseUsedThisStage = false;
  RuleState.montyHallTriggered = false;
  RuleState.montyHallSwitched = false;
  RuleState.modsScrappedThisStage = [];
  RuleState.runHazards = [];
  RuleState.bannedHazards = [];
  RuleState.rolledHazards = [];
  RuleState.bannedHazardSlots = [];
  RuleState.tableHoles = [];
  RuleState.progression = "picks";
  RuleState.handSize = BaseConfig.START_HAND_SIZE;
  RuleState.durationCap = BaseConfig.START_DURATION_CAP;
  RuleState.stashAbility = "none"; // (locked until the Tier 3 pick)
  RuleState.tierOfferBag = null; // (a fresh round of tier rewards)
  RuleState.spongeClaim = null;
  clearTableHazards();
  RuleState.previewedNextHazards = null;
  RuleState.hazardShuffle = null;
  RuleState.previewedNextHazard = null;
  RuleState.eightBallTableForTier = null;
  RuleState.shufflesRemaining = 2;
  RuleState.hasTakenFirstShotThisStage = false;
  RuleState.cueBallPlacedThisStage = false;
  RuleState.banBulletsFired = false;
  RuleState.redIsCueConsumed = false;

  RuleState.calledPocket = null;
  RuleState.callShotConsumedThisStage = false;
  UIState.isCallingShot = false;
  RuleState.slotTaxAppliedThisStage = false;

  RuleState.isCrystalGrowing = false;
  RuleState.crystalValue = 0;
  RuleState.crystalSize = BaseConfig.CRYSTAL_MIN_SIZE;

  RuleState.banForMoneyGlobalValue = BaseConfig.BAN_FOR_MONEY_BASE_VALUE;
  RuleState.bannedCardValues = {};
  RuleState.extraBanSlots = 0;
  RuleState.pendingMissBlues = 0;

  RuleState.startDeal = null;
  RuleState.startDealStage = null;
  RuleState.startScorchNodes = [];
  RuleState.colorTaxHazardColor = rollColorTaxColor(RuleState.runSeed); // (see COLOR_TAX_COLORS)

  RuleState.lastActiveHazardId = null;
  RuleState.lastActiveHazardIds = [];
  RuleState.finalScore = 0;

  RuleState.currentTrivia = null;

  RuleState.carriedScorchNodes = [];
  UIState.scorchNodes = [];
  UIState.endScreenShownAt = 0; // (the next run's end screen gets its own tap delay)
  UIState.endScreenButtons = null;
  UIState.isPenaltyPending = false;
  UIState.isEightBallRewardOpen = false;
  UIState.cardsChangedAfterWin = false;

  CardState.activeCards = [];
  CardState.pendingCards = [];
  CardState.proposedCard = null;
  CardState.heldCard = null;
  CardState.shopMods = [];
  CardState.isRestored = false;
  CardState.comboChoicePending = false;

  CardState.lingeringCategoryFilter = null;
  CardState.lingeringMaxNewMods = false;
  CardState.lingeringEmptySlotChoices = false;
  CardState.lingeringNewColorFilter = false;
  CardState.pendingMutation = null;
  UIState.isTransitioning = false;
  UIState.isPostWinPlayout = false;
  UIState.pendingProgressionCallback = null;
  PhysicsState.shotInFlight = false;
}

function reshuffleTable() {
  if (
    RuleState.shufflesRemaining <= 0 ||
    RuleState.hasTakenFirstShotThisStage ||
    RuleState.runEnded ||
    RuleState.isShopActive
  )
    return;

  RuleState.shufflesRemaining--;
  AudioSys.buttonPress();

  let currentBalls = PhysicsState.balls.map((b) => ({
    label: b.label,
    color: b.color,
    sizeClass: b.sizeClass,
    isSquare: b.isSquare,
    isMega: b.isMega,
    compositionCount: b.compositionCount,
    configId: b.configId,
    isBountyMarked: b.isBountyMarked
  }));

  applyCardEffects();
  buildTableGeometry();

  let newConfig = [];
  const placeBallsOfLabel = (label) => {
    let balls = currentBalls.filter((b) => b.label === label);
    balls.forEach((b) => {
      let pos;
      if (label === "white" && RuleState.isWhiteCenter) {
        pos = { x: WIDTH / 2, y: HEIGHT / 2 };
      } else {
        let attempts = 0;
        do {
          pos = getRandomPosition();
          attempts++;
        } while (
          isConfigOverlapping(pos.x, pos.y, newConfig, label) &&
          attempts < 100
        );
      }

      if (label === "white") RuleState.lastCuePos = { x: pos.x, y: pos.y };
      if (label === "red") RuleState.lastRedPos = { x: pos.x, y: pos.y };

      newConfig.push({
        id: b.configId,
        x: pos.x,
        y: pos.y,
        label: b.label,
        color: b.color,
        sizeClass: b.sizeClass,
        isSquare: b.isSquare,
        isMega: b.isMega,
        compositionCount: b.compositionCount,
        isBountyMarked: b.isBountyMarked,
        vx: 0,
        vy: 0
        // (no angle: a blue wall square keeps its own, see squareAngleFor; balls never turn)
      });
    });
  };

  placeBallsOfLabel("white");
  placeBallsOfLabel("red");
  placeBallsOfLabel("black");
  placeBallsOfLabel("blue");
  placeBallsOfLabel("mine");

  instantiateTable(newConfig, true);
  if (RuleState.tableHoles && RuleState.tableHoles.length) {
    shiftHolesClear(); // (the holes stay; any a ball now sits on moves aside: see BLUE HOLES)
    addHolesToPockets();
  }
  UIState.ballInHandSpots = null;

  if (
    DerivedState.isHazardActive("call_your_shot") &&
    !RuleState.callShotConsumedThisStage
  ) {
    RuleState.calledPocket = null;
    UIState.isCallingShot = true;
    UIState.isTableFrozen = true;
    engine.timing.timeScale = 0;
  }

  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
  syncStartDealToTable(); // the reshuffled layout is this table's starting point now
  // (saved straight away, like a placed cue ball: otherwise reopening the game brought back the layout from before
  // with the shuffle unused, so shuffles could be rerolled without end)
  saveProgress();

  addNotification(`Table reshuffled! ${RuleState.shufflesRemaining} left`);
  renderUI();
}

// ---- DOUBLED BLUES ("Blue balls doubled"): each blue ball in the deal gets a clone at a free spot. The spots come
// from a stable roll (see getStableRandom), so every placing of the same deal puts the clones in the same places: each
// step of the deal's pop-in, a reload before the new table is saved, and a ban's re-deal. Once a table is dealt, its
// clones' spots are kept with the deal (startDeal.clones: see setupStagePhase2, kept up to date by syncStartDealToTable
// when a reshuffle moves them), and a ban's re-deal puts each clone back on its spot (clonePlaces, see redealAfterBan),
// unless something now sits there, when it gets a fresh one.
function placeBlueClones(config, clonePlaces = null) {
  return withStableRandom("doubleBlues", () => {
    let clones = [];
    config.forEach((c) => {
      if (c.label !== "blue") return;
      let id = c.id ? c.id + "_clone" : "blue_clone";
      let occupied = config.concat(clones);
      let pos = clonePlaces && clonePlaces[id];
      if (!pos || isConfigOverlapping(pos.x, pos.y, occupied, "blue")) {
        let attempts = 0;
        do {
          pos = getRandomPosition();
          attempts++;
        } while (isConfigOverlapping(pos.x, pos.y, occupied, "blue") && attempts < 50);
      }
      clones.push({ ...c, id: id, x: pos.x, y: pos.y });
    });
    return clones;
  });
}
// The spots of the clones on the table now (by id), in the deal's units: see DOUBLED BLUES
function getBlueClonePlaces() {
  let places = {};
  PhysicsState.balls.forEach((b) => {
    if (typeof b.configId === "string" && b.configId.endsWith("_clone")) {
      places[b.configId] = { x: b.position.x, y: b.position.y };
    }
  });
  return places;
}

// opts.clonePlaces: where a re-deal puts the doubled blues' clones (see DOUBLED BLUES)
function instantiateTable(config, isExactRestore = false, opts = {}) {
  PhysicsState.tableSizeOffset = RuleState.globalSizeClassOffset;
  if (PhysicsState.constraints.length > 0) {
    Composite.remove(engine.world, PhysicsState.constraints);
    PhysicsState.constraints = [];
  }
  Composite.remove(engine.world, PhysicsState.balls);

  PhysicsState.balls = [];

  let actualConfig = [...config];

  if (isExactRestore) {
    let currentTableInTier = getTableInTier(RuleState.currentStage);
    actualConfig = actualConfig.filter((c) => {
      if (c.label === "mine" && !RuleState.isTableMines) return false;
      if (
        (c.label === "black" || c.configId === "eight_ball") &&
        currentTableInTier !== RuleState.eightBallTableForTier
      )
        return false;
      if (
        c.configId &&
        c.configId.includes("_clone") &&
        !RuleState.isDoubleBlues
      )
        return false;
      return true;
    });
  }

  let baseClass = Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset));

  if (!isExactRestore && RuleState.isBlueMega) {
    let blueConfigs = actualConfig.filter((c) => c.label === "blue");
    if (blueConfigs.length > 1) {
      actualConfig = actualConfig.filter((c) => c.label !== "blue");
      let firstBlue = blueConfigs[0];

      let rawNumBlues = blueConfigs.length;
      let megaClassIncrease = rawNumBlues > 4 ? 2 : 1;
      let megaClass = Math.min(4, baseClass + megaClassIncrease);
      let currentMegaRadius = getRadiusForClass(megaClass);

      let safeX = Math.max(
        currentMegaRadius * 1.5,
        Math.min(WIDTH - currentMegaRadius * 1.5, firstBlue.x)
      );
      let safeY = Math.max(
        currentMegaRadius * 1.5,
        Math.min(HEIGHT - currentMegaRadius * 1.5, firstBlue.y)
      );

      actualConfig.push({
        id: "blue_mega",
        x: safeX,
        y: safeY,
        label: "blue",
        color: THEME.blue,
        sizeClass: megaClass,
        compositionCount: rawNumBlues
      });
    }
  }

  if (!isExactRestore && RuleState.isDoubleBlues) {
    actualConfig.push(...placeBlueClones(actualConfig, opts.clonePlaces)); // (see DOUBLED BLUES)
  }

  for (let c of actualConfig) {
    if (isExactRestore) {
      if (!PhysicsState.isBlueWalls) c.isSquare = false;
      if (!RuleState.isBlueMega) c.isMega = false;
    }

    let sClass = c.sizeClass !== undefined ? c.sizeClass : baseClass;

    if (isExactRestore) {
      let restoreComposition = c.compositionCount || 1;
      if (c.splitSizeOffset !== undefined && c.splitSizeOffset !== null) {
        // Split babies keep their size relative to the base ball size
        sClass = Math.max(1, Math.min(4, baseClass + c.splitSizeOffset));
      } else if (
        restoreComposition > 1 &&
        (c.label === "white" || (c.label === "blue" && RuleState.isBlueMega))
      ) {
        // Merged mega blues and blue-absorbing whites keep their grown size
        sClass = Math.min(4, baseClass + (restoreComposition > 4 ? 2 : 1));
      } else if (
        c.configId &&
        (c.configId === "cue" ||
          c.configId === "red" ||
          c.configId === "eight_ball" ||
          c.configId.startsWith("blue") ||
          c.configId.startsWith("mine"))
      ) {
        sClass = c.label === "mine" ? 1 : baseClass;
      }
    }

    if (!isExactRestore) sClass = Math.max(1, Math.min(4, sClass));

    // (a blue wall square's angle is a stable roll by its id, see squareAngleFor; an exact restore puts back its own below)
    let b = createEntity(c.x, c.y, c.label, c.color, sClass, squareAngleFor(c.id || c.configId));
    b.configId = c.id || c.configId;
    b.compositionCount = c.compositionCount || 1;
    if (c.splitSizeOffset !== undefined && c.splitSizeOffset !== null) {
      b.splitSizeOffset = c.splitSizeOffset;
    }
    if (c.isBountyMarked) b.isBountyMarked = true;

    if (isExactRestore) {
      b.isSquare = c.isSquare || false;
      b.isMega = c.isMega || false;
      if (c.vx !== undefined && c.vy !== undefined) {
        Body.setVelocity(b, { x: c.vx, y: c.vy });
      }
      if (c.angle !== undefined) {
        Body.setAngle(b, c.angle);
      }
    }

    if (
      (PhysicsState.isFireWhite && b.label === "white") ||
      (PhysicsState.isWallsFire && b.isSquare) ||
      (c.isOnFire && config !== PhysicsState.initialTableSnapshot)
    ) {
      b.isOnFire = true;
      b.ignitionTime = simNow();
    } else {
      b.isOnFire = false;
      b.ignitionTime = null;
    }

    PhysicsState.balls.push(b);
  }
  Composite.add(engine.world, PhysicsState.balls);

  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
}

function triggerComboPopups(amount) {
  const modElements = document.querySelectorAll("#bottom-hand-area .mod-card");

  modElements.forEach((el) => {
    const plusText = document.createElement("span");
    plusText.className = "combo-popup";
    plusText.innerText = `+${amount}`;
    plusText.style.position = "absolute";
    plusText.style.top = "-10px";
    plusText.style.right = "10px";
    plusText.style.zIndex = "20";
    el.appendChild(plusText);

    setTimeout(() => {
      if (plusText.parentNode) plusText.parentNode.removeChild(plusText);
    }, 2000);
  });
}

function triggerPenaltyPopups() {
  const modElements = document.querySelectorAll(
    "#bottom-hand-area .mod-card"
  );

  modElements.forEach((el) => {
    const minusText = document.createElement("span");
    minusText.className = "combo-popup";
    minusText.innerText = "-1";
    minusText.style.color = THEME.red;
    minusText.style.position = "absolute";
    minusText.style.top = "-10px";
    minusText.style.right = "10px";
    minusText.style.zIndex = "20";
    el.appendChild(minusText);

    setTimeout(() => {
      if (minusText.parentNode) minusText.parentNode.removeChild(minusText);
    }, 2000);
  });
}

function logBlueDestruction() {
  PhysicsState.impactLog.push({
    id: Date.now() + Math.random(),
    bodyA: null,
    bodyB: null,
    isAWall: false,
    isBWall: false,
    type: "blue_x",
    isRelevant: false,
    alpha: 0
  });
}

// ---- TRUE BALL COLLISIONS: the physics engine's balls are 64-sided polygons, and it resolves a hit along a polygon face's
// normal, found only after the balls have moved into each other. Both bend a hit away from the true line between the
// balls' centers: by up to ~2 degrees from the faces, and by up to ~7 on fast shots, which overlap deeper before the hit
// is noticed. The aim lines (the ghost ball, and getCuePathAfterImpact's path after the hit) assume ideal round balls,
// so a clean hit between two balls gets the ideal result instead: the two are rewound to the moment they first touched,
// and their speeds along the line between their centers change as two round balls of their masses would (with the
// pair's restitution), their sideways speeds untouched. (Tested in the same engine with the same settings: cut shots
// come out within 0.1 degree of the prediction, at any speed, heavy balls included.)
// Only clean hits are corrected: two plain round balls (no bullets, squares, mines, turret or sensor pairs), neither
// touching anything else that step, and no game effect having changed either ball's speed as the hit began (a sticky
// cue, the impact brake...). Anything else is left to the engine.
// An explosive cue ball's hit (see processExplosion) is corrected too, and its blast on the ball it hit waits for it
// (h.blast): that ball is pushed along the line the hit was corrected to, the one the aim lines show, its speed along
// it at least the blast's. (v49: the blast pushed it along the line between the centers once the balls had overlapped,
// a few degrees off on a cut, and, faster than the cue ball, it left the cue ball rolling straight on instead of
// glancing off as the enhanced aim line shows.) A hit that isn't corrected gets its blast along that overlapped line.
const pendingBallHits = [];
// (the hit's record, if it has one: an explosive cue ball's blast can wait for it)
function findPendingBallHit(x, y) {
  return pendingBallHits.find((h) => (h.a === x && h.b === y) || (h.a === y && h.b === x)) || null;
}
function isPlainRoundBall(b) {
  return (
    !!b && !b.isStatic && !b.isSensor && !b.isSquare && !b.isWeaponBullet && b.customRadius > 0 && PhysicsState.balls.includes(b)
  );
}
// (registered before the game's own collisionStart handler: the speeds the balls had going into the hit)
function noteBallHitsBefore(event) {
  event.pairs.forEach((pair) => {
    const { bodyA, bodyB } = pair;
    if (pair.isSensor || !isPlainRoundBall(bodyA) || !isPlainRoundBall(bodyB)) return;
    pendingBallHits.push({
      pair,
      a: bodyA,
      b: bodyB,
      va: { x: bodyA.velocity.x, y: bodyA.velocity.y },
      vb: { x: bodyB.velocity.x, y: bodyB.velocity.y },
      pa: { x: bodyA.position.x, y: bodyA.position.y },
      pb: { x: bodyB.position.x, y: bodyB.position.y }
    });
  });
}
// (registered after it: a hit whose balls' speeds the game changed is left alone)
function noteBallHitsAfter() {
  pendingBallHits.forEach((h) => {
    if (h.a.velocity.x !== h.va.x || h.a.velocity.y !== h.va.y || h.b.velocity.x !== h.vb.x || h.b.velocity.y !== h.vb.y) {
      h.skip = true;
    }
  });
}
// (after the engine has resolved the step)
function correctBallHits() {
  if (pendingBallHits.length === 0) return;
  let contacts = new Map(); // (how many things each body is touching this step)
  engine.pairs.list.forEach((p) => {
    if (!p.isActive || p.isSensor) return;
    contacts.set(p.bodyA, (contacts.get(p.bodyA) || 0) + 1);
    contacts.set(p.bodyB, (contacts.get(p.bodyB) || 0) + 1);
  });
  const isCue = (b) => RuleState.playerRoles.includes(b.label);
  pendingBallHits.forEach((h) => {
    let n = correctBallHit(h, contacts, isCue);
    if (h.blast) addHitBlast(h, n);
  });
  pendingBallHits.length = 0;
}
// One hit corrected (see TRUE BALL COLLISIONS): the line it was corrected along (from a toward b), or null if it wasn't
function correctBallHit(h, contacts, isCue) {
  const { a, b, va, vb, pa, pb } = h;
  if (h.skip || contacts.get(a) !== 1 || contacts.get(b) !== 1) return null;
  if ((PhysicsState.isSticky || PhysicsState.isImpactBrake) && (isCue(a) || isCue(b))) return null;
  // Rewind to first touch: where along this step's travel the centers were exactly the two radii apart
  let dx = pb.x - pa.x, dy = pb.y - pa.y;
  let wx = vb.x - va.x, wy = vb.y - va.y;
  let reach = a.customRadius + b.customRadius + 2 * BALL_BORDER_PADDING;
  let ww = wx * wx + wy * wy;
  let dw = dx * wx + dy * wy;
  let disc = dw * dw - ww * (dx * dx + dy * dy - reach * reach);
  let t = ww > 1e-9 && disc >= 0 ? (-dw - Math.sqrt(disc)) / ww : 0;
  t = Math.max(-1.5, Math.min(0, t));
  let nx = dx + t * wx, ny = dy + t * wy;
  let len = Math.hypot(nx, ny);
  if (len < 1e-6) return null;
  nx /= len;
  ny /= len;
  let van = va.x * nx + va.y * ny;
  let vbn = vb.x * nx + vb.y * ny;
  if (van - vbn <= 0) return null; // (not closing in along that line: nothing to correct)
  let e = h.pair.restitution;
  let ma = a.mass, mb = b.mass;
  let vanAfter = (ma * van + mb * vbn - mb * e * (van - vbn)) / (ma + mb);
  let vbnAfter = (ma * van + mb * vbn + ma * e * (van - vbn)) / (ma + mb);
  Body.setVelocity(a, { x: va.x + (vanAfter - van) * nx, y: va.y + (vanAfter - van) * ny });
  Body.setVelocity(b, { x: vb.x + (vbnAfter - vbn) * nx, y: vb.y + (vbnAfter - vbn) * ny });
  return { x: nx, y: ny };
}
// An explosive cue ball's blast on the ball it hit, after the hit (see TRUE BALL COLLISIONS): along the corrected line
// (n, from a toward b), or, if the hit wasn't corrected, along the line between the centers as the hit was noticed.
// Its speed along that line becomes at least the blast's (a hit already faster keeps its speed).
function addHitBlast(h, n) {
  const body = h.blast.body;
  if (!PhysicsState.balls.includes(body) || body.toDestroy || body.isStatic) return;
  let dir;
  if (n) {
    dir = body === h.b ? n : { x: -n.x, y: -n.y };
  } else {
    let from = body === h.b ? h.pa : h.pb;
    let to = body === h.b ? h.pb : h.pa;
    let len = Math.hypot(to.x - from.x, to.y - from.y);
    dir = len > 1e-6 ? { x: (to.x - from.x) / len, y: (to.y - from.y) / len } : { x: 1, y: 0 };
  }
  let along = body.velocity.x * dir.x + body.velocity.y * dir.y;
  let add = Math.max(0, h.blast.speed - along);
  Body.setVelocity(body, { x: body.velocity.x + dir.x * add, y: body.velocity.y + dir.y * add });
}
Events.on(engine, "collisionStart", noteBallHitsBefore);
Events.on(engine, "afterUpdate", correctBallHits);

Events.on(engine, "collisionActive", (event) => {
  const isPocketMissilesActive = DerivedState.isPocketMissilesActive();
  if (!isPocketMissilesActive) return;

  let shouldTrigger = false;

  for (let i = 0; i < event.pairs.length; i++) {
    const pair = event.pairs[i];
    const { bodyA, bodyB } = pair;
    // (bullets never affect the white ball: see BULLETS NEVER AFFECT THE WHITE BALL)
    if ((bodyA.isWeaponBullet && bodyB.label === "white") || (bodyB.isWeaponBullet && bodyA.label === "white")) continue;

    let isACue =
      RuleState.playerRoles.includes(bodyA.label) || bodyA.isWeaponBullet;
    let isBCue =
      RuleState.playerRoles.includes(bodyB.label) || bodyB.isWeaponBullet;
    let isATarget = RuleState.targetRoles.includes(bodyA.label);
    let isBTarget = RuleState.targetRoles.includes(bodyB.label);

    if ((isACue && isBTarget) || (isBCue && isATarget)) {
      shouldTrigger = true;
      break;
    }
  }

  if (shouldTrigger) tryStartPocketMissileWave();
});

Events.on(engine, "collisionStart", (event) => {
  const props = getDynamicProperties();

  const isLightningActive = DerivedState.isLightningActive();
  const isPocketMissilesActive = DerivedState.isPocketMissilesActive();

  event.pairs.forEach((pair) => {
    const { bodyA, bodyB, collision } = pair;

    const isAMine = bodyA.label === "mine";
    const isBMine = bodyB.label === "mine";
    const isABullet = bodyA.isWeaponBullet;
    const isBBullet = bodyB.isWeaponBullet;
    // BULLETS NEVER AFFECT THE WHITE BALL: a bullet passes straight through the white ball (the ball labelled white,
    // whatever its role: as the cue ball, a turret, or a target), and nothing about the contact counts: no push, no
    // explosion, no braking, no trigger, no trick-shot log. Checked first, before anything reacts to the pair.
    if ((isABullet && bodyB.label === "white") || (isBBullet && bodyA.label === "white")) return;

    const isAWhite = bodyA.label === "white" || isABullet;
    const isBWhite = bodyB.label === "white" || isBBullet;
    const isARed = bodyA.label === "red";
    const isBRed = bodyB.label === "red";
    const isABlue = bodyA.label === "blue";
    const isBBlue = bodyB.label === "blue";

    const isACue = RuleState.playerRoles.includes(bodyA.label) || isABullet;
    const isBCue = RuleState.playerRoles.includes(bodyB.label) || isBBullet;
    const isATarget = RuleState.targetRoles.includes(bodyA.label);
    const isBTarget = RuleState.targetRoles.includes(bodyB.label);

    const isAWall = PhysicsState.walls.includes(bodyA) || bodyA.isSquare;
    const isBWall = PhysicsState.walls.includes(bodyB) || bodyB.isSquare;

    handleMineTriggers(bodyA, bodyB, isAMine, isBMine);
    handleUnlocksAndBounties(bodyA, bodyB, isAWhite, isBWhite, isARed, isBRed);
    handleLightningAndMissiles(
      bodyA,
      bodyB,
      isAWhite,
      isBWhite,
      isARed,
      isBRed,
      isACue,
      isBCue,
      isATarget,
      isBTarget,
      isLightningActive,
      isPocketMissilesActive
    );

    handleWallInteractions(bodyA, bodyB, isAWall, isBWall, collision);

    const playerBody = isACue ? bodyA : isBCue ? bodyB : null;
    handleExplosiveAndBrake(bodyA, bodyB, isAWall, isBWall, playerBody, props);

    if (
      handleBulletImpacts(
        bodyA,
        bodyB,
        isABullet,
        isBBullet,
        isAWall,
        isBWall,
        collision,
        props
      )
    )
      return;

    const strictAWhite = bodyA.label === "white";
    const strictBWhite = bodyB.label === "white";
    const strictACue = RuleState.playerRoles.includes(bodyA.label);
    const strictBCue = RuleState.playerRoles.includes(bodyB.label);

    handleBlueAbsorption(
      bodyA,
      bodyB,
      strictAWhite,
      strictBWhite,
      isABlue,
      isBBlue,
      pair
    );
    handleCollisionNormalization(bodyA, bodyB, collision);
    handleFireSpread(bodyA, bodyB, isABullet, isBBullet);

    handleSplitting(bodyA, bodyB, isAWall, isBWall, strictACue, strictBCue);

    const speed = Math.max(bodyA.speed, bodyB.speed);
    handleTelemetryAndAudio(
      bodyA,
      bodyB,
      isAWall,
      isBWall,
      speed,
      props,
      strictACue,
      strictBCue,
      isATarget,
      isBTarget
    );

    if (PhysicsState.isSticky) {
      processStickyCollision(bodyA, bodyB, isAWall, isBWall);
    }

    if (PhysicsState.isStickyWalls) {
      const isAAlive =
        PhysicsState.balls.includes(bodyA) ||
        PhysicsState.walls.includes(bodyA);
      const isBAlive =
        PhysicsState.balls.includes(bodyB) ||
        PhysicsState.walls.includes(bodyB);

      if (isAAlive && isBAlive) {
        if (isAWall && !isBWall) {
          Body.setVelocity(bodyB, { x: 0, y: 0 });
          Body.setAngularVelocity(bodyB, 0);
        } else if (isBWall && !isAWall) {
          Body.setVelocity(bodyA, { x: 0, y: 0 });
          Body.setAngularVelocity(bodyA, 0);
        }
      }
    }
  });
});

Events.on(engine, "collisionStart", noteBallHitsAfter); // (after the game's collisionStart handler: see TRUE BALL COLLISIONS)

Events.on(engine, "beforeUpdate", () => {
  let readyExplosions = [];
  PhysicsState.balls.forEach((b) => {
    if (b.label === "mine" && b.isTriggered && !b.toDestroy) {
      if (b.explosionTimer > 0) {
        b.explosionTimer--;
      }
      if (b.explosionTimer <= 0) {
        readyExplosions.push(b);
        b.toDestroy = true;
      }
    }
  });

  if (readyExplosions.length > 0) {
    const props = getDynamicProperties();
    readyExplosions.forEach((mine) => processExplosion(mine, props));
  }

  updateFireMechanics();
  refreshClosedPocketWalls(); // (closed pockets' barriers: see CLOSED POCKETS: BARRIERS)

  if (UIState.isTableFrozen) return;

  // After winning a table the physics keep playing out (see advanceWhenTableSettles); only the shop still slows
  // everything to a stop when you leave it
  if (UIState.isTransitioning && RuleState.winType !== null && RuleState.isShopActive) {
    PhysicsState.balls.forEach((b) => {
      if (!b.isSquare && !b.isStatic) {
        Body.setVelocity(b, {
          x: b.velocity.x * 0.97,
          y: b.velocity.y * 0.97
        });
        Body.setAngularVelocity(b, b.angularVelocity * 0.97);
      }
    });
  }

  const props = getDynamicProperties();

  updateClotheslineMechanics();
  processBallDestructionAndSplits();
  updateChainLightning();
  bounceBulletsOffPockets();
  leaveBulletFireTrails(); // (Fire trails card)

  if (UIState.hasStarted) {
    if (PhysicsState.isSticky) updateStickyBalls();
    if (UIState.isPointerDown) {
      updateHoldStops();
      if (PhysicsState.isHoldStopAll) PlayLog.flag("hs");
    }
    if (PhysicsState.isBlackHole) updateBlackHoles();
    if (PhysicsState.isRepulsive) updateRepulsions(props);
    if (PhysicsState.isImpactBrake) updateImpactBraking();

    updateVisualMissiles(props);
  }

  if (
    PhysicsState.pocketMissileQueue &&
    PhysicsState.pocketMissileQueue.length > 0
  ) {
    PhysicsState.pocketMissileTick++;
    if (PhysicsState.pocketMissileTick >= 15) {
      PhysicsState.pocketMissileTick = 0;
      let nextShot = PhysicsState.pocketMissileQueue.shift();

      AudioSys.pew();

      PhysicsState.missiles.push({
        originPos: nextShot.origin,
        targetBall: nextShot.targetBall,
        zoneRef: nextShot.zoneRef,
        state: "traveling",
        timer: 0
      });
    }
  }

  if (
    PhysicsState.pocketMissileZones &&
    PhysicsState.pocketMissileZones.length > 0
  ) {
    PhysicsState.pocketMissileZones.forEach((z) => {
      if (z.flashState > 0 && !z.hasTarget) {
        z.flashState = Math.max(0, z.flashState - 0.03);
      }

      if (z.warmup > 0) {
        z.warmup--;
        if (z.warmup === 0 && !z.hasFired) {
          // The target picked when the zone armed may be gone by now (destroyed, pocketed): aim at another blue
          // (or mine) inside this zone instead, so the missile still fires
          let picked = z.preSelectedTarget;
          if (!picked || !PhysicsState.balls.includes(picked) || picked.toDestroy) {
            if (picked) picked.isTargeted = false;
            z.preSelectedTarget =
              PhysicsState.balls.find(
                (b) =>
                  (b.label === "blue" || b.label === "mine") &&
                  !RuleState.ghostRoles.includes(b.label) &&
                  !b.isTargeted &&
                  !b.toDestroy &&
                  Math.hypot(b.position.x - z.x, b.position.y - z.y) <= z.radius
              ) || null;
            if (z.preSelectedTarget) z.preSelectedTarget.isTargeted = true;
          }
          if (
            z.preSelectedTarget &&
            PhysicsState.balls.includes(z.preSelectedTarget)
          ) {
            z.hasTarget = true;
            z.hasFired = true;
            z.flashState = 1.0;
            PhysicsState.pocketMissileQueue.push({
              origin: z.origin,
              targetBall: z.preSelectedTarget,
              zoneCenter: { x: z.x, y: z.y },
              zoneRef: z
            });
          } else if (z.preSelectedTarget) {
            z.preSelectedTarget.isTargeted = false;
          }
        }
      }
    });
  }
  releaseUnclaimedMissileTargets();

  const events = collectPocketingEvents(props);

  // (the main menu has no game to judge: its pockets acted above, and a shot there just ends when the ball stops)
  if (UIState.isMainMenu) {
    if (!isTableResting()) UIState.wasTableMoving = true;
    else if (UIState.wasTableMoving) {
      UIState.wasTableMoving = false;
      PhysicsState.shotInFlight = false;
    }
    return;
  }

  // (The 8 ball needs nothing special here: it's an ordinary target ball, judged with every other pot below. Its
  // reward is offered only once its pot has won the table, see offerEightBallRewardIfWon.)

  // Monty Hall intercepts a target ball's pot (any target ball, the 8 ball included) before it counts
  if (
    RuleState.isMontyHallActive &&
    !RuleState.montyHallTriggered &&
    !UIState.isTransitioning
  ) {
    let targetEvent = events.find(
      (e) => e.body && RuleState.targetRoles.includes(e.body.label) && e.pocket
    );
    if (targetEvent) {
      triggerMontyHall(targetEvent.pocket, events, props);
      return;
    }
  }

  processPocketingAndWinLoss(props, events);
  evaluateShotCompletion();
});

function handleMineTriggers(bodyA, bodyB, isAMine, isBMine) {
  if (isAMine || isBMine) {
    let mine = isAMine ? bodyA : bodyB;
    let other = isAMine ? bodyB : bodyA;

    if (
      other.speed > 0.1 &&
      !other.isSquare &&
      !PhysicsState.walls.includes(other) &&
      other.label !== "mine"
    ) {
      if (!mine.isTriggered) {
        mine.isTriggered = true;
        mine.explosionTimer = 20;
        mine.strokeId = other.strokeId;
        if (AudioSys.ctx.state !== "suspended") {
          AudioSys.playTone(1760, "sine", 0.05, 0.1);
        }
      }
    }
  }
}

// Locked pockets hazard: the red touching a white ball unlocks the pockets (bullets count as white balls here)
function unlockLockedPockets() {
  PhysicsState.isTargetUnlocked = true;
  refreshClosedPocketWalls(); // (the X comes off, and so do the walls across those pockets' mouths)
  // a quick rising two-note chime
  AudioSys.playTone(660, "triangle", 0.09, 0.18);
  setTimeout(() => AudioSys.playTone(990, "triangle", 0.14, 0.18), 90);
}

function handleUnlocksAndBounties(
  bodyA,
  bodyB,
  isAWhite,
  isBWhite,
  isARed,
  isBRed
) {
  if ((isAWhite && isBRed) || (isBWhite && isARed)) {
    if (
      !PhysicsState.isTargetUnlocked &&
      DerivedState.isHazardActive("locked_pockets")
    ) {
      unlockLockedPockets();
    } else {
      PhysicsState.isTargetUnlocked = true;
    }

    if (
      RuleState.isBanBountyActive &&
      !RuleState.banBountyClaimedThisStage &&
      RuleState.bannedCards.length > 0
    ) {
      RuleState.banBountyClaimedThisStage = true;
      let mult = DerivedState.getIncomeMultiplier();
      let bountyAmount = RuleState.bannedCards.length * mult;
      RuleState.bankedCurrency = (RuleState.bankedCurrency || 0) + bountyAmount;

      let midX = (bodyA.position.x + bodyB.position.x) / 2;
      let midY = (bodyA.position.y + bodyB.position.y) / 2;
      spawnCurrencyFlyer(midX, midY, bountyAmount);
    }
  }
}

function handleLightningAndMissiles(
  bodyA,
  bodyB,
  isAWhite,
  isBWhite,
  isARed,
  isBRed,
  isACue,
  isBCue,
  isATarget,
  isBTarget,
  isLightningActive,
  isPocketMissilesActive
) {
  // (by role, as the card says: the cue ball (or one of its bullets) hitting any target ball, whatever their colours)
  let triggerLightning =
    isLightningActive && ((isACue && isBTarget) || (isBCue && isATarget));
  let triggerMissiles =
    isPocketMissilesActive && ((isACue && isBTarget) || (isBCue && isATarget));

  if (triggerLightning || triggerMissiles) {
    if (triggerLightning) {
      let now = simNow();
      if (now - PhysicsState.lastLightningTime > 400) {
        PhysicsState.lastLightningTime = now;
        AudioSys.playNoise(0.1, 0.5);
        AudioSys.playSFX("shoot", 0.5, 1.8);
        triggerScreenShake(250);
        UIState.flashAlpha = 1.0;

        let lightningPockets = PhysicsState.activePockets.filter(
          (p) =>
            !p.type.startsWith("shop") && !p.isMontyClosed && !p.isMontyTested
        );

        const getPerimeterDist = (p) => {
          if (p.y < 1) return p.x;
          if (p.x > WIDTH - 1) return WIDTH + p.y;
          if (p.y > HEIGHT - 1) return WIDTH + HEIGHT + (WIDTH - p.x);
          if (p.x < 1) return WIDTH * 2 + HEIGHT + (HEIGHT - p.y);
          return 0;
        };
        lightningPockets.sort(
          (a, b) => getPerimeterDist(a) - getPerimeterDist(b)
        );

        let n = lightningPockets.length;
        let pocketPairs = [];
        if (n >= 2) {
          if (n === 4) {
            if (Math.random() < 0.5) {
              pocketPairs.push([lightningPockets[0], lightningPockets[2]]);
              pocketPairs.push([lightningPockets[1], lightningPockets[3]]);
            } else {
              for (let k = 0; k < 4; k++) {
                pocketPairs.push([
                  lightningPockets[k],
                  lightningPockets[(k + 1) % 4]
                ]);
              }
            }
          } else if (n % 2 === 0) {
            let roll = Math.random();
            if (roll < 0.3333) {
              for (let k = 0; k < n / 2; k++) {
                pocketPairs.push([
                  lightningPockets[k],
                  lightningPockets[k + n / 2]
                ]);
              }
            } else {
              let S = 0;
              if (roll < 0.6666) {
                let trIndex = 0;
                let minDist = Infinity;
                for (let i = 0; i < n; i++) {
                  let dx = lightningPockets[i].x - WIDTH;
                  let dy = lightningPockets[i].y - 0;
                  let d = dx * dx + dy * dy;
                  if (d < minDist) {
                    minDist = d;
                    trIndex = i;
                  }
                }
                S = trIndex;
              }

              let p0 = lightningPockets[S % n];
              let pMid = lightningPockets[(S + n / 2) % n];
              pocketPairs.push([p0, pMid]);

              for (let k = 1; k < n / 2; k++) {
                let p1 = lightningPockets[(S + k) % n];
                let p2 = lightningPockets[(S + n - k) % n];
                pocketPairs.push([p1, p2]);
              }
            }
          } else {
            for (let k = 0; k < n; k++) {
              pocketPairs.push([
                lightningPockets[k],
                lightningPockets[(k + 1) % n]
              ]);
            }
          }
        }

        let newFlashes = [];
        let struckBallsThisFlash = new Set();

        pocketPairs.forEach((pPair) => {
          let p1 = pPair[0];
          let p2 = pPair[1];
          let dx = p2.x - p1.x;
          let dy = p2.y - p1.y;
          let dist = Math.hypot(dx, dy);
          let segments = Math.max(3, Math.floor(dist / 25));
          let points = [{ x: p1.x, y: p1.y }];

          for (let idx = 1; idx < segments; idx++) {
            let t = idx / segments;
            let nx = -dy / dist;
            let ny = dx / dist;
            let offset = (Math.random() - 0.5) * 25;
            points.push({
              x: p1.x + dx * t + nx * offset,
              y: p1.y + dy * t + ny * offset
            });
          }
          points.push({ x: p2.x, y: p2.y });

          let forks = [];

          for (let s = 0; s < points.length - 1; s++) {
            let s1 = points[s];
            let s2 = points[s + 1];

            PhysicsState.balls.forEach((b) => {
              if (
                RuleState.ghostRoles.includes(b.label) ||
                struckBallsThisFlash.has(b)
              )
                return;

              let px = b.position.x;
              let py = b.position.y;
              let l2 =
                (s2.x - s1.x) * (s2.x - s1.x) + (s2.y - s1.y) * (s2.y - s1.y);
              let t =
                l2 === 0
                  ? 0
                  : ((px - s1.x) * (s2.x - s1.x) +
                      (py - s1.y) * (s2.y - s1.y)) /
                    l2;
              t = Math.max(0, Math.min(1, t));
              let projX = s1.x + t * (s2.x - s1.x);
              let projY = s1.y + t * (s2.y - s1.y);

              let distSq =
                (px - projX) * (px - projX) + (py - projY) * (py - projY);
              let threshold = BaseConfig.LIGHTNING_FORK_DISTANCE;

              if (distSq <= threshold * threshold) {
                if (b.label === "mine") {
                  if (!b.isTriggered) {
                    b.isTriggered = true;
                    b.explosionTimer = 20;
                    if (AudioSys.ctx.state !== "suspended") {
                      AudioSys.playTone(1760, "sine", 0.05, 0.1);
                    }
                  }
                } else {
                  if (!b.isOnFire) {
                    b.isOnFire = true;
                    b.ignitionTime = simNow();
                  }
                }

                struckBallsThisFlash.add(b);

                let fDx = px - projX;
                let fDy = py - projY;
                let fDist = Math.sqrt(distSq);
                let fSegments = Math.max(2, Math.floor(fDist / 15));
                let fPoints = [{ x: projX, y: projY }];

                if (fDist > 0) {
                  for (let fIdx = 1; fIdx < fSegments; fIdx++) {
                    let ft = fIdx / fSegments;
                    let fnx = -fDy / fDist;
                    let fny = fDx / fDist;
                    let fOffset = (Math.random() - 0.5) * 8;
                    fPoints.push({
                      x: projX + fDx * ft + fnx * fOffset,
                      y: projY + fDy * ft + fny * fOffset
                    });
                  }
                }
                fPoints.push({ x: px, y: py });
                forks.push(fPoints);
              }
            });

            if (
              PhysicsState.isRedClothesline &&
              PhysicsState.clotheslineAnchor
            ) {
              let ax = PhysicsState.clotheslineAnchor.x;
              let ay = PhysicsState.clotheslineAnchor.y;
              PhysicsState.balls.forEach((b) => {
                if (
                  b.label === "red" &&
                  !RuleState.ghostRoles.includes("red")
                ) {
                  if (
                    doSegmentsIntersect(
                      s1.x,
                      s1.y,
                      s2.x,
                      s2.y,
                      ax,
                      ay,
                      b.position.x,
                      b.position.y
                    )
                  ) {
                    if (!b.isOnFire) {
                      b.isOnFire = true;
                      b.ignitionTime = simNow();
                    }
                  }
                }
              });
            }
          }
          newFlashes.push({
            points: points,
            forks: forks,
            alpha: 1.0,
            timer: 0
          });
        });

        UIState.lightningFlashes.push(...newFlashes);

        newFlashes.forEach((f) => leaveLightningFootprint(f.points, f.forks));
      }
    }

    if (triggerMissiles) tryStartPocketMissileWave();
  }
}

function handleBlueAbsorption(
  bodyA,
  bodyB,
  isAWhite,
  isBWhite,
  isABlue,
  isBBlue,
  pair
) {
  if (
    PhysicsState.isAbsorbBlues &&
    ((isAWhite && isBBlue) || (isBWhite && isABlue))
  ) {
    let white = isAWhite ? bodyA : bodyB;
    let blue = isAWhite ? bodyB : bodyA;

    let playerBody = RuleState.playerRoles.includes(white.label) ? white : null;
    let isExplosiveConflict = PhysicsState.isExplosive && playerBody;

    if (
      !isExplosiveConflict &&
      !blue.isAbsorbed &&
      !RuleState.ghostRoles.includes("blue")
    ) {
      blue.isAbsorbed = true;
      blue.destroyByAbsorb = true;
      pair.isActive = false;

      Body.setVelocity(white, {
        x: white.velocity.x * 0.85,
        y: white.velocity.y * 0.85
      });

      white.compositionCount = (white.compositionCount || 1) + 1;
      let baseClass = Math.max(
        1,
        Math.min(4, 2 + RuleState.globalSizeClassOffset)
      );
      let expectedClass = Math.min(
        4,
        baseClass +
          (white.compositionCount > 4 ? 2 : white.compositionCount > 1 ? 1 : 0)
      );

      if (expectedClass > white.sizeClass) {
        let oldRadius = white.customRadius;
        let newRadius = getRadiusForClass(expectedClass);
        let scaleFactor = newRadius / oldRadius;

        Body.scale(white, scaleFactor, scaleFactor);
        // Body.scale recalculates inertia, so turn spin back off
        Body.setInertia(white, Infinity);
        white.customRadius = newRadius;
        white.sizeClass = expectedClass;
        white.isMega = white.sizeClass > 2;

        AudioSys.playSFX("pop", 0.3, 0.6);
      } else {
        AudioSys.crunch();
      }
    }
  }
}

function handleCollisionNormalization(bodyA, bodyB, collision) {
  if (
    bodyA.customRadius &&
    bodyB.customRadius &&
    !bodyA.isSquare &&
    !bodyB.isSquare &&
    !bodyA.isAbsorbed &&
    !bodyB.isAbsorbed
  ) {
    let relPos = {
      x: bodyB.position.x - bodyA.position.x,
      y: bodyB.position.y - bodyA.position.y
    };
    let relVel = {
      x: bodyB.velocity.x - bodyA.velocity.x,
      y: bodyB.velocity.y - bodyA.velocity.y
    };

    let a = relVel.x * relVel.x + relVel.y * relVel.y;
    let b = 2 * (relPos.x * relVel.x + relPos.y * relVel.y);
    // Both bodies are padded balls (bullets and walls return before this runs)
    let Rsum = bodyA.customRadius + bodyB.customRadius + 2 * BALL_BORDER_PADDING;
    let c = relPos.x * relPos.x + relPos.y * relPos.y - Rsum * Rsum;

    if (a > 0.0001) {
      let discriminant = b * b - 4 * a * c;
      if (discriminant > 0) {
        let t = (-b - Math.sqrt(discriminant)) / (2 * a);

        if (t < 0 && t > -2) {
          let truePosA = {
            x: bodyA.position.x + bodyA.velocity.x * t,
            y: bodyA.position.y + bodyA.velocity.y * t
          };
          let truePosB = {
            x: bodyB.position.x + bodyB.velocity.x * t,
            y: bodyB.position.y + bodyB.velocity.y * t
          };

          let dx = truePosB.x - truePosA.x;
          let dy = truePosB.y - truePosA.y;
          let dist = Math.hypot(dx, dy);

          if (dist > 0) {
            let nx = dx / dist;
            let ny = dy / dist;

            if (nx * collision.normal.x + ny * collision.normal.y < 0) {
              nx = -nx;
              ny = -ny;
            }

            collision.normal.x = nx;
            collision.normal.y = ny;
            collision.tangent.x = -ny;
            collision.tangent.y = nx;
          }
        }
      }
    }
  }
}

// Can this body set off a "ball hits a wall" card effect? Normally only the cue ball (plus bullets, for the
// effects that already allowed them). With the "ANY ball can trigger wall hit effects" card every ordinary ball
// can too, but only while a shot is in progress (so balls jostling during table setup never set anything off).
// Bullets, mines, squares, ghosts and balls already being destroyed are still checked by the callers below.
function isWallEffectTrigger(body) {
  if (!body || body.isWeaponBullet) return false; // (bullets never set off wall cards, see WALL CARDS)
  if (RuleState.playerRoles.includes(body.label)) return true;
  return (
    !!PhysicsState.isAnyBallWallTrigger &&
    !!PhysicsState.shotInFlight &&
    !body.isWeaponBullet &&
    ["white", "red", "blue", "black"].includes(body.label)
  );
}

// ---- WALL CARDS: every wall card triggers on EVERY bounce: of the cue ball, and of any ball with the "ANY ball can
// trigger wall hit effects" card, with one exception: the earthquake shakes ONCE per shot, on the first bounce (more
// was too easy to exploit, see earthquakeOnWallBounce). What counts as a bounce: a ball meeting a wall at some speed
// (over 0.5); the same ball against the same wall within WALL_BOUNCE_GAP_MS is the same bounce (a ball pressed into a
// wall jitters, touching it several times in a row), while a different wall is always a new bounce. The earthquake
// only pushes target balls at rest. Bullets never set off wall cards. (With "Walls split balls
// into babies", a bullet bouncing off a wall splits instead: see splitBulletOffWall.)
const WALL_BOUNCE_GAP_MS = 250;
function handleWallInteractions(bodyA, bodyB, isAWall, isBWall, collision = null) {
  let triggerBody = isAWall && !isBWall ? bodyB : isBWall && !isAWall ? bodyA : null;
  let wallBody = isAWall && !isBWall ? bodyA : isBWall && !isAWall ? bodyB : null;
  if (triggerBody && triggerBody.isWeaponBullet) return;
  let isNewBounce = false;
  if (triggerBody && triggerBody.speed > 0.5) {
    let now = simNow();
    isNewBounce =
      triggerBody.lastBounceWall !== wallBody || now >= (triggerBody.nextBounceTime || 0);
    if (isNewBounce) {
      triggerBody.lastBounceWall = wallBody;
      triggerBody.nextBounceTime = now + WALL_BOUNCE_GAP_MS;
      if (RuleState.playerRoles.includes(triggerBody.label)) PlayLog.count("wh");
      else if (isWallEffectTrigger(triggerBody)) PlayLog.count("awh");
    }
  }
  if (isNewBounce) handleWallInteractionsInner(bodyA, bodyB, isAWall, isBWall, collision);
}

// Each wall card does its thing on a wall bounce; the guard on each (which bounces count) stays here, as each card
// has its own (see WALL CARDS)
function handleWallInteractionsInner(bodyA, bodyB, isAWall, isBWall, collision = null) {
  if (PhysicsState.isEarthquakeWalls && (isAWall || isBWall)) {
    earthquakeOnWallBounce(bodyA, bodyB, isAWall);
  }

  if (PhysicsState.isWallMissile && (isAWall || isBWall)) {
    wallMissileOnBounce(bodyA, bodyB, isAWall);
  }

  // Wall bullets card: the cue ball (or any ball, with the ANY ball card) fires bullets whenever it hits a wall
  if (PhysicsState.isWallBullets && (isAWall || isBWall) && !(isAWall && isBWall)) {
    wallBulletsOnBounce(bodyA, bodyB, isAWall, collision);
  }

  // Wall cash card: the cue ball (or any ball, with the ANY ball card) earns cash on every bounce (see WALL CARDS).
  // It's banked like blue-ball cash.
  if (RuleState.isWallCashActive && (isAWall || isBWall) && !(isAWall && isBWall)) {
    wallCashOnBounce(bodyA, bodyB, isAWall);
  }

  // Wall pocket lightning card: every bounce of the cue ball (or any ball, with the ANY ball card) makes every pocket
  // shoot lightning at the balls near it (see WALL CARDS)
  if (PhysicsState.isWallPocketLightning && (isAWall || isBWall) && !(isAWall && isBWall)) {
    wallLightningOnBounce(bodyA, bodyB, isAWall);
  }
}

// Earthquake walls: the shot's first bounce shakes the table, and no other bounce in that shot does (see WALL CARDS;
// earthquakeTriggeredThisShot is cleared as each shot is taken)
function earthquakeOnWallBounce(bodyA, bodyB, isAWall) {
  let triggerBody = isAWall ? bodyB : bodyA;

  if (
    !PhysicsState.earthquakeTriggeredThisShot &&
    triggerBody &&
    isWallEffectTrigger(triggerBody) &&
    !triggerBody.isSquare &&
    !triggerBody.isStatic &&
    !RuleState.ghostRoles.includes(triggerBody.label) &&
    !triggerBody.toDestroy &&
    !triggerBody.isSquished &&
    triggerBody.speed > 0.5
  ) {
    // (the one shake this shot)
    {
      PhysicsState.earthquakeTriggeredThisShot = true;
      triggerScreenShake(300);
      if (AudioSys.ctx.state !== "suspended") {
        AudioSys.playTone(100, "sawtooth", 0.3, 0.3, 50);
      }

      PhysicsState.balls.forEach((b) => {
        if (
          !RuleState.targetRoles.includes(b.label) ||
          b === triggerBody ||
          b.isSquare ||
          b.isStatic ||
          b.toDestroy ||
          b.isSquished ||
          RuleState.ghostRoles.includes(b.label) ||
          b.speed > 0.2
        ) {
          return;
        }

        if (UIState.isPointerDown && PhysicsState.isHoldStopAll) return;

        let skipForSticky = false;
        if (PhysicsState.isSticky && b.stuckTo) {
          if (!RuleState.playerRoles.includes(b.label)) {
            for (let stuckBall of b.stuckTo) {
              if (RuleState.playerRoles.includes(stuckBall.label)) {
                skipForSticky = true;
                break;
              }
            }
          }
        }
        if (skipForSticky) return;

        let nearestPocket = null;
        let targetX = 0;
        let targetY = 0;
        let minDist = Infinity;

        PhysicsState.activePockets.forEach((p) => {
          let tX = p.x;
          let tY = p.y;

          // (a closed pocket isn't a pocket to aim at: see CLOSED POCKETS: BARRIERS)
          if (!p.type.startsWith("shop") && !isPocketLocked(p) && !isHoleInactive(p)) {
            let safeRad = b.customRadius + 1.5;
            let targetPt = getPocketTargetPoint(p, safeRad);
            tX = targetPt.x;
            tY = targetPt.y;
          }

          let dist = Math.hypot(tX - b.position.x, tY - b.position.y);
          if (dist < minDist) {
            minDist = dist;
            nearestPocket = p;
            targetX = tX;
            targetY = tY;
          }
        });

        if (nearestPocket && minDist > 0) {
          let dx = targetX - b.position.x;
          let dy = targetY - b.position.y;
          let dirX = dx / minDist;
          let dirY = dy / minDist;

          let dotVelocity = b.velocity.x * dirX + b.velocity.y * dirY;

          if (dotVelocity < 2) {
            let baseSpeedBoost = BaseConfig.EARTHQUAKE_PULL_PIXELS * 0.012;
            let effectiveBoost =
              baseSpeedBoost / PhysicsState.ballDensityMultiplier;

            Body.setVelocity(b, {
              x: b.velocity.x + dirX * effectiveBoost,
              y: b.velocity.y + dirY * effectiveBoost
            });

            b.affectedBy = b.affectedBy || new Set();
            if (!b.affectedBy.has("earthquake")) {
              b.affectedBy.add("earthquake");
              PhysicsState.impactLog.push({
                id: Date.now() + Math.random(),
                bodyA: null,
                bodyB: b,
                isAWall: false,
                isBWall: false,
                type: "earthquake",
                isRelevant: false,
                alpha: 0
              });
            }

            if (triggerBody.strokeId && !b.strokeId) {
              b.strokeId = triggerBody.strokeId;
            }
          }
        }
      });
    }
  }
}

// Wall missile: a bounce fires a missile at a blue ball (see WALL CARDS)
function wallMissileOnBounce(bodyA, bodyB, isAWall) {
  let triggerBody = isAWall ? bodyB : bodyA;

  if (
    triggerBody &&
    isWallEffectTrigger(triggerBody) &&
    !triggerBody.isSquare &&
    !triggerBody.isStatic &&
    !RuleState.ghostRoles.includes(triggerBody.label) &&
    !triggerBody.toDestroy &&
    !triggerBody.isSquished &&
    triggerBody.speed > 0.5
  ) {
    // Every bounce fires one (see WALL CARDS)
    {

      let activeBlues = PhysicsState.balls.filter(
        (b) =>
          (b.label === "blue" || b.label === "mine") &&
          !RuleState.ghostRoles.includes(b.label) &&
          !b.isTargeted
      );

      if (activeBlues.length > 0) {
        let targetBlue =
          activeBlues[Math.floor(Math.random() * activeBlues.length)];
        targetBlue.isTargeted = true;

        let nearestPocket = null;
        let minDist = Infinity;
        PhysicsState.activePockets.forEach((p) => {
          let dist = Math.hypot(
            p.x - targetBlue.position.x,
            p.y - targetBlue.position.y
          );
          if (dist < minDist) {
            minDist = dist;
            nearestPocket = p;
          }
        });

        if (nearestPocket) {
          AudioSys.pew();
          PhysicsState.missiles.push({
            originPos: { x: nearestPocket.x, y: nearestPocket.y },
            targetBall: targetBlue,
            state: "traveling",
            timer: 0
          });
        }
      }
    }
  }
}

// Wall bullets: a bounce fires bullets (see WALL CARDS)
// The bullets fan out away from the wall, across the table: the direction from the contact point to the ball's center,
// give or take WALL_BULLET_FAN / 2. (They used to go off in any direction, so about half started inside the wall and
// flew straight off the table without touching anything.)
const WALL_BULLET_FAN = Math.PI * 0.8;
function wallBulletsOnBounce(bodyA, bodyB, isAWall, collision = null) {
  let triggerBody = isAWall ? bodyB : bodyA;
  if (
    triggerBody &&
    isWallEffectTrigger(triggerBody) &&
    !triggerBody.isWeaponBullet &&
    !triggerBody.isSquare &&
    !triggerBody.isStatic &&
    !RuleState.ghostRoles.includes(triggerBody.label) &&
    !triggerBody.toDestroy &&
    triggerBody.speed > 0.5
  ) {
    {
      let bulletRadius = BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE * 0.5;
      let offset =
        triggerBody.customRadius + BALL_BORDER_PADDING + bulletRadius + 2;
      let awayX = 0;
      let awayY = 0;
      let contact = collision && collision.supports && collision.supports[0];
      if (contact) {
        awayX = triggerBody.position.x - contact.x;
        awayY = triggerBody.position.y - contact.y;
      }
      if (Math.hypot(awayX, awayY) < 0.001) {
        // (no contact point: toward the middle of the table)
        awayX = WIDTH / 2 - triggerBody.position.x;
        awayY = HEIGHT / 2 - triggerBody.position.y;
      }
      let awayAngle = Math.atan2(awayY, awayX);
      for (let i = 0; i < BaseConfig.WALL_BULLET_COUNT; i++) {
        let angle = awayAngle + (Math.random() - 0.5) * WALL_BULLET_FAN;
        let dirX = Math.cos(angle);
        let dirY = Math.sin(angle);
        spawnBullet(
          triggerBody.position.x + dirX * offset,
          triggerBody.position.y + dirY * offset,
          dirX,
          dirY,
          triggerBody.strokeId
        );
      }
    }
  }
}

// Wall cash: a bounce earns cash, banked like blue-ball cash (see WALL CARDS)
function wallCashOnBounce(bodyA, bodyB, isAWall) {
  let triggerBody = isAWall ? bodyB : bodyA;
  if (
    isWallEffectTrigger(triggerBody) &&
    !triggerBody.isWeaponBullet &&
    !triggerBody.isSquare &&
    !triggerBody.isStatic &&
    !RuleState.ghostRoles.includes(triggerBody.label) &&
    !triggerBody.toDestroy &&
    triggerBody.speed > 0.5
  ) {
    {
      let cash = BaseConfig.WALL_HIT_CASH * DerivedState.getIncomeMultiplier();
      RuleState.bankedCurrency = (RuleState.bankedCurrency || 0) + cash;
      spawnCurrencyFlyer(triggerBody.position.x, triggerBody.position.y, cash);
    }
  }
}

// Wall pocket lightning: a bounce makes every pocket strike the balls near it (see WALL CARDS)
function wallLightningOnBounce(bodyA, bodyB, isAWall) {
  let triggerBody = isAWall ? bodyB : bodyA;
  if (
    isWallEffectTrigger(triggerBody) &&
    !triggerBody.isWeaponBullet &&
    !triggerBody.isSquare &&
    !triggerBody.isStatic &&
    !RuleState.ghostRoles.includes(triggerBody.label) &&
    !triggerBody.toDestroy &&
    triggerBody.speed > 0.5
  ) {
    firePocketLightning(triggerBody.strokeId);
  }
}


function handleFireSpread(bodyA, bodyB, isAMissile, isBMissile) {
  let aFire = bodyA.isOnFire;
  let bFire = bodyB.isOnFire;
  if (
    (PhysicsState.isFireWhite || PhysicsState.isWallsFire || aFire || bFire) &&
    !isAMissile &&
    !isBMissile &&
    bodyA.label !== "mine" &&
    bodyB.label !== "mine" &&
    RuleState.hasTakenFirstShotThisStage
  ) {
    if (aFire !== bFire) {
      if (aFire && !bFire) {
        bodyB.isOnFire = true;
        bodyB.ignitionTime = simNow();
      }
      if (bFire && !aFire) {
        bodyA.isOnFire = true;
        bodyA.ignitionTime = simNow();
      }
    }
  }
}

function handleExplosiveAndBrake(
  bodyA,
  bodyB,
  isAWall,
  isBWall,
  playerBody,
  props
) {
  if (PhysicsState.isExplosive && playerBody) {
    let now = simNow();
    if (!playerBody.nextExplosionTime || now >= playerBody.nextExplosionTime) {
      let other = playerBody === bodyA ? bodyB : bodyA;
      processExplosion(playerBody, props, isAWall || isBWall ? null : other);
    }
  }

  if (PhysicsState.isImpactBrake && playerBody && !playerBody.isWeaponBullet) {
    let otherBody = playerBody === bodyA ? bodyB : bodyA;
    let isOtherWall = playerBody === bodyA ? isBWall : isAWall;
    if (!isOtherWall && !RuleState.ghostRoles.includes(otherBody.label)) {
      if (!playerBody.isImpactBraking) spawnBrakeFlash(playerBody);
      playerBody.isImpactBraking = true;
    }
  }
}

function handleSplitting(bodyA, bodyB, isAWall, isBWall, isACue, isBCue) {
  if (
    RuleState.isSplitCue &&
    !isAWall &&
    !isBWall &&
    bodyA.sizeClass &&
    bodyB.sizeClass
  ) {
    if (
      isACue &&
      !isBCue &&
      bodyB.sizeClass > 1 &&
      !bodyB.isSquare &&
      !bodyB.isSplit &&
      !bodyB.isAbsorbed
    ) {
      bodyB.isSplit = true;
      bodyB.splitBy = bodyA;
      if (RuleState.isDucks) AudioSys.quack(5);
      else AudioSys.clack(5);
    } else if (
      isBCue &&
      !isACue &&
      bodyA.sizeClass > 1 &&
      !bodyA.isSquare &&
      !bodyA.isSplit &&
      !bodyA.isAbsorbed
    ) {
      bodyA.isSplit = true;
      bodyA.splitBy = bodyB;
      if (RuleState.isDucks) AudioSys.quack(5);
      else AudioSys.clack(5);
    }
  }

  if (RuleState.isWallsSplit) {
    if (
      isAWall &&
      !isBWall &&
      bodyB.sizeClass > 1 &&
      !bodyB.isSquare &&
      !bodyB.isSplit &&
      !bodyB.isAbsorbed
    ) {
      bodyB.isSplit = true;
      bodyB.splitBy = bodyA;
      if (RuleState.isDucks) AudioSys.quack(5);
      else AudioSys.clack(5);
    } else if (
      isBWall &&
      !isAWall &&
      bodyA.sizeClass > 1 &&
      !bodyA.isSquare &&
      !bodyA.isSplit &&
      !bodyA.isAbsorbed
    ) {
      bodyA.isSplit = true;
      bodyA.splitBy = bodyB;
      if (RuleState.isDucks) AudioSys.quack(5);
      else AudioSys.clack(5);
    }
  }
}

function handleTelemetryAndAudio(
  bodyA,
  bodyB,
  isAWall,
  isBWall,
  speed,
  props,
  isACue,
  isBCue,
  isATarget,
  isBTarget
) {
  let isSmallNoise =
    !isAWall &&
    !isBWall &&
    bodyA.sizeClass < 2 &&
    bodyB.sizeClass < 2 &&
    bodyA.label === bodyB.label &&
    // ...but a baby joining the shot's chain (one is part of the shot, the other isn't yet) always counts
    !!bodyA.strokeId === !!bodyB.strokeId;

  let forceDirectLog =
    !isAWall &&
    !isBWall &&
    (PhysicsState.isExplosive || PhysicsState.isRepulsive) &&
    ((isACue && isBTarget) || (isBCue && isATarget));

  if (
    !isSmallNoise &&
    (speed > 0.5 || bodyA.isMega || bodyB.isMega || forceDirectLog) &&
    !bodyA.isAbsorbed &&
    !bodyB.isAbsorbed
  ) {
    appendImpactLog(bodyA, bodyB, isAWall, isBWall, props);

    if (!isAWall && !isBWall) {
      if (bodyA.strokeId && !bodyB.strokeId) {
        bodyB.strokeId = bodyA.strokeId;
      } else if (bodyB.strokeId && !bodyA.strokeId) {
        bodyA.strokeId = bodyB.strokeId;
      }
    }

    if (isAWall || isBWall) AudioSys.thump(speed);
    else {
      if (RuleState.isDucks) AudioSys.quack(speed);
      else AudioSys.clack(speed);
    }
  }
}

function handleBulletImpacts(
  bodyA,
  bodyB,
  isABullet,
  isBBullet,
  isAWall,
  isBWall,
  collision,
  props
) {
  if (isABullet || isBBullet) {
    let bullet = isABullet ? bodyA : bodyB;
    let other = isABullet ? bodyB : bodyA;

    if (other.label === "white") return true; // (never reached: see BULLETS NEVER AFFECT THE WHITE BALL)
    if (other.isWeaponBullet) return true;

    let isOtherWall = isABullet ? isBWall : isAWall;

    // ---- BULLETS BREAK BLUE WALLS: a blue wall ("Blue balls become walls") is still a blue ball, so a bullet destroys
    // it like any other blue ball and flies on, rather than bouncing off it. It's logged as a bullet hitting a blue
    // ball, not as a wall hit: a bullet bouncing off a cushion was never logged, so bullets never make bank shots
    // (trick-shot Rule 3 is unchanged). A ghost blue wall has no collisions at all, so never gets here.
    if (other.isSquare && other.label === "blue" && !RuleState.ghostRoles.includes("blue")) {
      if (!bullet.hitBodies) bullet.hitBodies = new Set();
      if (bullet.hitBodies.has(other) || other.destroyByMissile) return true;
      bullet.hitBodies.add(other);
      appendImpactLog(bodyA, bodyB, false, false, props);
      other.destroyByMissile = true;
      other.impactAngle = Math.atan2(bullet.velocity.y, bullet.velocity.x);
      return true;
    }

    if (isOtherWall) {
      // Bullets bounce once, plus extra bounces from the bullet bounce card. A bullet with no bounces left stops where
      // it hits the cushion, in a little puff: it never flies on through it (see stopBulletAtWall).
      // (Pockets never catch bullets: see bounceBulletsOffPockets.)
      let hasBonusBounces = PhysicsState.isBulletBounceBonus;
      // Point the wall's normal toward the bullet (the wall's centre is deep inside the wall). A bullet already
      // moving away from this wall isn't bounced again: two contacts in the same frame (e.g. a rail and the corner
      // piece next to a pocket) would otherwise bounce it twice, undoing the bounce and letting it through the rail.
      let nx = collision.normal.x;
      let ny = collision.normal.y;
      if (
        (bullet.position.x - other.position.x) * nx +
          (bullet.position.y - other.position.y) * ny <
        0
      ) {
        nx = -nx;
        ny = -ny;
      }
      let dot = bullet.velocity.x * nx + bullet.velocity.y * ny;
      if (dot >= 0) return true;
      // How far the bullet got past the cushion's face in this step. Bullets move 18 units a step, so by the time the
      // contact is seen one is often well into the 15-unit cushion (it was out of it a step ago, so never further in
      // than it came along the normal).
      let pastFace = Math.min(Math.max(0, collision.depth || 0), -dot);
      if ((bullet.bounceCount || 0) < getMaxBulletBounces()) {
        bullet.bounceCount = (bullet.bounceCount || 0) + 1;
        bullet.hasBounced = true;

        let newVx = bullet.velocity.x - 2 * dot * nx;
        let newVy = bullet.velocity.y - 2 * dot * ny;

        if (hasBonusBounces) {
          let nudged = nudgeLoopingBullet(bullet, newVx, newVy, nx, ny);
          newVx = nudged.x;
          newVy = nudged.y;
        }

        Body.setVelocity(bullet, {
          x: newVx,
          y: newVy
        });

        // Turned at the cushion's face: put back where it would be had it bounced right there, as far in front of the
        // face as it got past it. (It used to be moved back only half a step, so it was drawn up to 9 units into the
        // cushion on the bounce, as if it had gone through it and bounced off the rail behind.)
        Body.setPosition(bullet, {
          x: bullet.position.x + nx * 2 * pastFace,
          y: bullet.position.y + ny * 2 * pastFace
        });

        AudioSys.playSFX("wall_bump", 0.2);
        splitBulletOffWall(bullet); // (split walls: see splitBulletOffWall)
      } else {
        stopBulletAtWall(bullet, nx, ny, pastFace);
      }
      return true;
    }

    if (other.label === "mine") {
      bullet.toDestroy = true;
      if (!other.isTriggered) {
        other.isTriggered = true;
        other.explosionTimer = 20;
        other.strokeId = bullet.strokeId;
        if (AudioSys.ctx.state !== "suspended") {
          AudioSys.playTone(1760, "sine", 0.05, 0.1);
        }
      }
      return true;
    }

    if (!bullet.hitBodies) bullet.hitBodies = new Set();
    if (bullet.hitBodies.has(other)) return true;
    bullet.hitBodies.add(other);

    appendImpactLog(bodyA, bodyB, isAWall, isBWall, props);

    if (other.label === "blue" && !RuleState.ghostRoles.includes("blue")) {
      other.destroyByMissile = true;
      other.impactAngle = Math.atan2(bullet.velocity.y, bullet.velocity.x);
    } else if (
      (other.label === "red" || other.configId === "eight_ball") &&
      !RuleState.ghostRoles.includes(other.label)
    ) {
      other.strokeId = bullet.strokeId;
      if (RuleState.isDucks) AudioSys.quack(5);
      else AudioSys.clack(5);

      let mSpeed = Math.hypot(bullet.velocity.x, bullet.velocity.y);
      if (mSpeed > 0) {
        let relPos = {
          x: other.position.x - bullet.position.x,
          y: other.position.y - bullet.position.y
        };
        let relVel = {
          x: other.velocity.x - bullet.velocity.x,
          y: other.velocity.y - bullet.velocity.y
        };

        let a = relVel.x * relVel.x + relVel.y * relVel.y;
        let b = 2 * (relPos.x * relVel.x + relPos.y * relVel.y);
        let Rsum = bullet.customRadius + other.customRadius + BALL_BORDER_PADDING;
        let c = relPos.x * relPos.x + relPos.y * relPos.y - Rsum * Rsum;

        let dx = other.position.x - bullet.position.x;
        let dy = other.position.y - bullet.position.y;
        let dist = Math.hypot(dx, dy);
        let nx = dist > 0 ? dx / dist : bullet.velocity.x / mSpeed;
        let ny = dist > 0 ? dy / dist : bullet.velocity.y / mSpeed;

        if (a > 0.0001) {
          let discriminant = b * b - 4 * a * c;
          if (discriminant > 0) {
            let t = (-b - Math.sqrt(discriminant)) / (2 * a);
            if (t < 0 && t > -2) {
              let trueBulletPos = {
                x: bullet.position.x + bullet.velocity.x * t,
                y: bullet.position.y + bullet.velocity.y * t
              };
              let trueOtherPos = {
                x: other.position.x + other.velocity.x * t,
                y: other.position.y + other.velocity.y * t
              };
              let trueDx = trueOtherPos.x - trueBulletPos.x;
              let trueDy = trueOtherPos.y - trueBulletPos.y;
              let trueDist = Math.hypot(trueDx, trueDy);
              if (trueDist > 0) {
                nx = trueDx / trueDist;
                ny = trueDy / trueDist;
              }
            }
          }
        }

        let impactSpeed = bullet.velocity.x * nx + bullet.velocity.y * ny;
        if (impactSpeed > 0) {
          let massRatio = bullet.mass / (bullet.mass + other.mass);
          let transferSpeed = impactSpeed * massRatio * 2.0;

          Body.setVelocity(other, {
            x: other.velocity.x + nx * transferSpeed,
            y: other.velocity.y + ny * transferSpeed
          });
        }
      }
    }
    return true;
  }
  return false;
}

function appendImpactLog(bodyA, bodyB, isAWall, isBWall, props) {
  // A wall hit in the mouth of a pocket the ball can drop into is a rattle off the pocket's jaws, not a bank, so it
  // isn't logged. A pocket closed to that ball has a barrier across its mouth instead (see CLOSED POCKETS: BARRIERS):
  // a bounce off it is a bank like any cushion (trick-shot Rule 3).
  const isRattleInOpenMouth = (body) => {
    const p = getPocketAt(body.position.x, body.position.y, props.ballRadius);
    return !!p && !isPocketClosedTo(p, body);
  };

  if (isAWall && isBWall) return;

  let type = isAWall || isBWall ? "wall" : "ball";

  if (isAWall && isRattleInOpenMouth(bodyB)) return;
  if (isBWall && isRattleInOpenMouth(bodyA)) return;

  let lastLog = PhysicsState.impactLog[PhysicsState.impactLog.length - 1];
  if (lastLog) {
    if (
      lastLog.type === type &&
      ((lastLog.bodyA === bodyA && lastLog.bodyB === bodyB) ||
        (lastLog.bodyA === bodyB && lastLog.bodyB === bodyA))
    ) {
      return;
    }

    if (type === "wall" && lastLog.type === "wall") {
      let thisBall = isAWall ? bodyB : bodyA;
      let lastBall = lastLog.isAWall ? lastLog.bodyB : lastLog.bodyA;
      if (thisBall === lastBall) {
        return;
      }
    }
  }

  PhysicsState.impactLog.push({
    id: Date.now() + Math.random(),
    bodyA: bodyA,
    bodyB: bodyB,
    isAWall: isAWall,
    isBWall: isBWall,
    type: type,
    isRelevant: false,
    alpha: 0
  });
}

// ---- STICKY CUE BALL: whatever the cue ball touches sticks to it (made nearly weightless, colliding with nothing, and
// carried along: see updateStickyBalls), except walls, which just stop it. Never a mine or anything else fixed in place:
// those can't be carried (making a fixed body weightless broke the physics, and the cue ball vanished). A mine touched
// still goes off, and every explosion knocks loose whatever is stuck in its blast (see unstickBall).
function processStickyCollision(bodyA, bodyB, isAWall, isBWall) {
  const isAAlive =
    PhysicsState.balls.includes(bodyA) || PhysicsState.walls.includes(bodyA);
  const isBAlive =
    PhysicsState.balls.includes(bodyB) || PhysicsState.walls.includes(bodyB);
  if (!isAAlive || !isBAlive) return;

  const isAPlayer = RuleState.playerRoles.includes(bodyA.label);
  const isBPlayer = RuleState.playerRoles.includes(bodyB.label);

  if (isAPlayer && isBWall) {
    Body.setVelocity(bodyA, { x: 0, y: 0 });
    Body.setAngularVelocity(bodyA, 0);
  } else if (isBPlayer && isAWall) {
    Body.setVelocity(bodyB, { x: 0, y: 0 });
    Body.setAngularVelocity(bodyB, 0);
  }

  if (
    (isAPlayer && !isBWall && !isAWall) ||
    (isBPlayer && !isAWall && !isBWall)
  ) {
    let playerBody = isAPlayer ? bodyA : bodyB;
    let otherBody = isAPlayer ? bodyB : bodyA;
    if (otherBody.isStatic || otherBody.label === "mine") return; // (see STICKY CUE BALL)
    if (otherBody.noStickUntil && simNow() < otherBody.noStickUntil) return; // (just knocked loose: see unstickBall)

    playerBody.stuckTo = playerBody.stuckTo || new Set();

    if (!playerBody.stuckTo.has(otherBody)) {
      let dx = otherBody.position.x - playerBody.position.x;
      let dy = otherBody.position.y - playerBody.position.y;
      let dist = Math.hypot(dx, dy);
      if (dist === 0) {
        dx = 1;
        dy = 0;
        dist = 1;
      }

      let desiredDist = playerBody.customRadius + otherBody.customRadius + 1.5;

      otherBody.stickyOffset = {
        x: (dx / dist) * desiredDist,
        y: (dy / dist) * desiredDist
      };

      otherBody.originalMass = otherBody.mass;
      Body.setMass(otherBody, 0.0001);

      playerBody.stuckTo.add(otherBody);
      otherBody.stuckTo = otherBody.stuckTo || new Set();
      otherBody.stuckTo.add(playerBody);

      bodyA.collisionFilter.group = -1;
      bodyB.collisionFilter.group = -1;

      otherBody.maskBeforeSticking = otherBody.collisionFilter.mask; // (given back when it's knocked loose)
      otherBody.collisionFilter.mask = 0;
    }
  }
}

// An explosion knocks loose everything stuck to (or stuck on) this ball: each ball let go gets its own weight and
// collisions back, is nudged away from the ball it was stuck to, and can't stick again for STICKY_RELEASE_MS (or the
// still sticky cue ball, touching it, would pick it straight back up). The cue ball collides normally again once
// nothing is stuck to it.
const STICKY_RELEASE_MS = 600;
const STICKY_RELEASE_NUDGE = 2.5;
function unstickBall(b) {
  if (!b.stuckTo || b.stuckTo.size === 0) return;
  [...b.stuckTo].forEach((other) => {
    b.stuckTo.delete(other);
    if (other.stuckTo) other.stuckTo.delete(b);
    // (of the two, the one that was carried has a sticky offset; the other is the cue ball)
    if (other.stickyOffset) releaseStuckBall(other, b);
    else if (b.stickyOffset) releaseStuckBall(b, other);
    [b, other].forEach((ball) => {
      if (!ball.stuckTo || ball.stuckTo.size === 0) ball.collisionFilter.group = 0;
    });
  });
}
function releaseStuckBall(ball, holder) {
  if (ball.originalMass) Body.setMass(ball, ball.originalMass);
  delete ball.originalMass;
  delete ball.stickyOffset;
  if (ball.maskBeforeSticking !== undefined) ball.collisionFilter.mask = ball.maskBeforeSticking;
  delete ball.maskBeforeSticking;
  let dx = ball.position.x - holder.position.x;
  let dy = ball.position.y - holder.position.y;
  let dist = Math.hypot(dx, dy) || 1;
  Body.setVelocity(ball, {
    x: ball.velocity.x + (dx / dist) * STICKY_RELEASE_NUDGE,
    y: ball.velocity.y + (dy / dist) * STICKY_RELEASE_NUDGE
  });
  ball.noStickUntil = simNow() + STICKY_RELEASE_MS;
}

function processStageAdvancement(isDevWin = false) {
  // The Pawn shop sells its card as the table ends (see STASH ABILITIES), logged with this table. (This can run twice
  // for the same won table, after a reload: the sale then happens again from the saved state, which is right, but it's
  // only logged the first time, like the table itself.)
  sellPawnShopCard(!isPendingWinLogged());
  shredCard(!isPendingWinLogged()); // (The Shredder destroys its card at the same moment, logged the same way)
  if (isSpongeSoaking() && !isPendingWinLogged()) PlayLog.event("sponge", CardState.heldCard.id);
  // The won-table record stays saved until the next table is set up and saved (see clearPendingWin). If the game is
  // closed before then, the next load moves on from the won table again, so its play log entry is only written once.
  if (!isPendingWinLogged()) PlayLog.endTable(isDevWin);
  markPendingWinLogged();
  captureCarriedFire();

  if (!RuleState.isShopActive) {
    RuleState.shots += RuleState.currentStageShots;

    // Interest card: paid on the whole bank at the end of the table
    if (RuleState.isInterestActive) {
      let interest =
        Math.floor(
          (RuleState.blueCurrency * BaseConfig.INTEREST_PERCENT) / 100
        ) * DerivedState.getIncomeMultiplier();
      if (interest > 0) {
        addCash(interest);
        UIState.currencyAnimStart = performance.now();
        addNotification(`Interest: +$${interest}`, "money");
      }
    }

    if (isTierEnd(RuleState.currentStage)) {
      if (DerivedState.isHazardActive("color_tax")) {
        let requiredCat = "";
        if (RuleState.colorTaxHazardColor === "red") requiredCat = "meta";
        else if (RuleState.colorTaxHazardColor === "yellow")
          requiredCat = "utility";
        else if (RuleState.colorTaxHazardColor === "green")
          requiredCat = "money";
        else if (RuleState.colorTaxHazardColor === "blue")
          requiredCat = "anti_blue";
        else if (RuleState.colorTaxHazardColor === "white")
          requiredCat = "ban_me";

        // Every card in your hand counts, including one taken on this table and a stash card you chose to use
        // (both join the hand as the next table starts, but they're yours already)
        let handCards = [...CardState.activeCards, ...CardState.pendingCards];
        if (CardState.proposedCard && CardState.proposedCard.isKept) {
          handCards.push(CardState.proposedCard);
        }
        let hasMod = handCards.some((m) => {
          if (m.queuedForRemoval) return false;
          let def = CardLibrary.find((d) => d.id === m.id);
          return def && def.category === requiredCat;
        });

        if (!hasMod && RuleState.blueCurrency > 0) {
          // (half, rounded in the player's favor: $75 loses $37 and keeps $38. v53; it lost $38)
          let loss = Math.floor(RuleState.blueCurrency / 2);
          RuleState.blueCurrency -= loss;
          setTimeout(() => addNotification(`Hazard: $${loss} removed`, "bad"), 500);
        }
      }
    }

    if (!isDevWin) {
      tickActiveCards(true);
    }

    if (RuleState.isCrystalGrowing) {
      RuleState.crystalValue += BaseConfig.CRYSTAL_VALUE_INCREMENT;
      RuleState.crystalSize = Math.min(
        BaseConfig.CRYSTAL_MAX_SIZE,
        RuleState.crystalSize + BaseConfig.CRYSTAL_SIZE_INCREMENT
      );

      if (RuleState.crystalValue > GlobalStats.maxCrystalSeen) {
        GlobalStats.maxCrystalSeen = RuleState.crystalValue;
        saveGlobalStats();
      }
    }

    if (isTierEnd(RuleState.currentStage)) {
      let currentTier = getTierOf(RuleState.currentStage) + 1; // (the tier just finished, counted from 1)
      let ratio = RuleState.shots / Math.max(1, getTablesPlayed(RuleState.currentStage));
      // (the end screen's graph: a point per tier, with the table it ended on; a long Endless run's graph thins them out
      // when it's drawn, see getEndGraphPoints)
      RuleState.tierRatioHistory.push({
        label: `Tier ${currentTier}`,
        table: RuleState.currentStage,
        ratio: ratio,
        spares: RuleState.shotsRemaining,
        money: RuleState.blueCurrency
      });
      // (the shop comes after a tier's last table; in Endless, not after a lap's: the lap screen does, see ENDLESS)
      RuleState.isShopNext = !isLapEnd(RuleState.currentStage);
    }

    if (RuleState.currentStage >= getFinalStage()) {
      RuleState.runEnded = true;
      RuleState.runWon = true;

      let sparesScore = Math.max(0, RuleState.shotsRemaining) * 10;
      let moneyScore = RuleState.blueCurrency;
      let uniqueMods = Object.keys(RuleState.modUsageTracker).length;

      let avgShotsNum =
        RuleState.currentStage > 0
          ? RuleState.shots / RuleState.currentStage
          : 1;
      let efficiencyBonus = Math.floor(
        BaseConfig.EFFICIENCY_BONUS_BASE / Math.max(1, avgShotsNum)
      );

      RuleState.finalScore =
        sparesScore + moneyScore + uniqueMods * 5 + efficiencyBonus;

      UIState.endGameAnimStart = performance.now();

      AudioSys.fadeOutMusic(1.5);
      recordRunEnd(true);
      UIState.isTransitioning = false;
      UIState.isTableFrozen = true;
      engine.timing.timeScale = 0;
      saveProgress(true); // the won run is saved right away, so a reload shows the result instead of replaying its last table
      clearPendingWin();
      renderUI();
      return;
    }

    RuleState.lastActiveHazardIds = getActiveHazards();
    RuleState.lastActiveHazardId = RuleState.lastActiveHazardIds[0] || null;
    // (after the table's hazards are recorded: a Sponge running out now didn't let them through on this table)
    soakSponge();
    countDownHourglass();
    countDownBreaker();
    RuleState.currentStage++;
  } else {
    savePendingShopExit(); // (reopening the game from here moves on again instead of going back in: see LEAVING THE SHOP)
    RuleState.isShopActive = false;
    let incomingTier = getTierOf(RuleState.currentStage);
    let reward = getTierSpareReward(incomingTier);
    if (reward > 0) {
      RuleState.shotsRemaining += reward;
      UIState.spareShotsAnimStart = performance.now();
    }
  }

  RuleState.currentStageShots = 0;
  generateStage();
  UIState.isTransitioning = false;
}

// ---- A destroyed card's rip gets a moment to itself: when moving on will destroy a card (the skipped New Card under
// "Skipped cards are destroyed", or The Shredder's card), it rips first, where it is, and the game waits RIP_PAUSE_MS
// for the rip to finish before the next table (or the shop) comes up. Nothing can be taken or banned meanwhile. The
// destroying itself still happens in its usual place, without a second rip (see destroyCard).
const RIP_PAUSE_MS = 1000;
function advanceStageAfterRips(isDevWin = false) {
  let rips = [];
  if (!RuleState.isShopActive) {
    if (getStashAbility() === "shredder" && CardState.heldCard) rips.push([CardState.heldCard, "#hold-slot .mod-card"]);
    let p = CardState.proposedCard;
    if (
      p &&
      !p.isKept &&
      !p.isBanned &&
      RuleState.currentStage < getFinalStage() &&
      getActiveHazards().includes("delete_skipped")
    ) {
      rips.push([p, "#new-mod-slot .mod-card"]);
    }
  }
  if (rips.length === 0) {
    processStageAdvancement(isDevWin);
    return;
  }
  UIState.isRipPausing = true;
  UIState.preRippedIds = rips.map(([card]) => card.id);
  rips.forEach(([card, selector]) => playCardRip(card, document.querySelector(selector)));
  setTimeout(() => {
    UIState.isRipPausing = false;
    processStageAdvancement(isDevWin);
  }, RIP_PAUSE_MS);
}

function requestStageAdvancement(isDevWin = false) {
  renderUI(); // Force sync of the DOM button states with the at-rest physics state

  // Skip was already chosen before the game closed (see saveWonTableDecision): don't ask again
  if (UIState.newCardSkippedBeforeReload) {
    UIState.newCardSkippedBeforeReload = false;
    advanceStageAfterRips(isDevWin);
    return;
  }

  if (DerivedState.canInteractWithProposed()) {
    const warningEl = document.getElementById("decision-warning");
    const continueBtn = document.getElementById("decision-continue-btn");
    const titleEl = warningEl.querySelector("h3");

    if (DerivedState.isHazardActive("delete_skipped")) {
      titleEl.innerText = "Skip & destroy this card?";
      continueBtn.innerText = "Skip & destroy";
      continueBtn.classList.add("is-remove"); // (red: see #decision-continue-btn in style.css)
    } else {
      titleEl.innerText = "Skip this card?";
      continueBtn.innerText = "Skip this card";
      continueBtn.classList.remove("is-remove"); // (blue with white text: see #decision-continue-btn in style.css)
    }

    warningEl.style.display = "block";
    UIState.pendingProgressionCallback = () => {
      advanceStageAfterRips(isDevWin);
    };
  } else {
    advanceStageAfterRips(isDevWin);
  }
}

function updateStickyBalls() {
  let player = PhysicsState.balls.find((b) =>
    RuleState.playerRoles.includes(b.label)
  );
  if (player && player.stuckTo && player.stuckTo.size > 0) {
    player.stuckTo.forEach((stuckBall) => {
      if (PhysicsState.balls.includes(stuckBall) && stuckBall.stickyOffset) {
        Body.setVelocity(stuckBall, player.velocity);
        Body.setPosition(stuckBall, {
          x: player.position.x + stuckBall.stickyOffset.x,
          y: player.position.y + stuckBall.stickyOffset.y
        });
        Body.setAngularVelocity(stuckBall, 0);

        if (RuleState.hasTakenFirstShotThisStage) {
          if (player.isOnFire && !stuckBall.isOnFire) {
            stuckBall.isOnFire = true;
            stuckBall.ignitionTime = simNow();
          } else if (stuckBall.isOnFire && !player.isOnFire) {
            player.isOnFire = true;
            player.ignitionTime = simNow();
          }

          if (!stuckBall.isOnFire) {
            for (let w of PhysicsState.walls) {
              if (w.isOnFire) {
                let check = rayVsAABB(
                  stuckBall.position.x,
                  stuckBall.position.y,
                  1,
                  0,
                  w.bounds,
                  stuckBall.customRadius
                );
                if (check !== null && check.distance <= 0.1) {
                  stuckBall.isOnFire = true;
                  stuckBall.ignitionTime = simNow();
                  break;
                }
              }
            }
          }
        }
      }
    });
  }
}

function updateHoldStops() {
  for (let i = 0; i < PhysicsState.balls.length; i++) {
    let b = PhysicsState.balls[i];
    if (b.isSquare) continue;
    if (RuleState.ghostRoles.includes(b.label)) continue;
    if (b.isWeaponBullet) continue; // CHANGED

    if (PhysicsState.isHoldStopAll) {
      Body.setVelocity(b, {
        x: b.velocity.x * 0.82,
        y: b.velocity.y * 0.82
      });
      Body.setAngularVelocity(b, b.angularVelocity * 0.8);
    }
  }
}

function updateImpactBraking() {
  for (let i = 0; i < PhysicsState.balls.length; i++) {
    let b = PhysicsState.balls[i];
    if (b.isImpactBraking && !b.isSquare && !b.isStatic) {
      Body.setVelocity(b, {
        x: b.velocity.x * 0.82,
        y: b.velocity.y * 0.82
      });
      Body.setAngularVelocity(b, b.angularVelocity * 0.8);

      if (b.speed < 0.1) {
        Body.setVelocity(b, { x: 0, y: 0 });
        Body.setAngularVelocity(b, 0);
        b.isImpactBraking = false;
      }
    }
  }
}

// ---- BLACK HOLES: pockets pull target and penalty balls in and push the cue ball away. A pocket closed to a ball,
// to every ball or only to it (a white or blue barrier, see CLOSED POCKETS: BARRIERS), doesn't pull or push it at all:
// pulled into a barrier, a ball would shake against it for ever.
// ATTRACTION JITTER: a ball pulled (or pushed) but held where it is, against a jaw or another ball, would still shake
// in place, and the table would never come to rest for the next shot. So a ball that's kept shaking (moving, speed over
// 0.1, the speed that keeps the table from resting) without getting anywhere (within BLACK_HOLE_STALL_DIST of where it
// was) for BLACK_HOLE_STALL_MS is let go: no pocket pulls or pushes it again until the next shot, or until it's out of
// every pocket's reach. (A ball creeping in slowly, under that speed, doesn't hold the table up and is left to creep.)
const BLACK_HOLE_STALL_MS = 1000;
const BLACK_HOLE_STALL_DIST = 4;
function updateBlackHoles() {
  let now = simNow();
  for (let i = 0; i < PhysicsState.balls.length; i++) {
    let b = PhysicsState.balls[i];
    if (b.isSquare) continue;
    if (RuleState.ghostRoles.includes(b.label)) continue;

    let isPulled =
      RuleState.targetRoles.includes(b.label) ||
      RuleState.penaltyRoles.includes(b.label);
    let isPushed = RuleState.playerRoles.includes(b.label);

    if (isPulled && isPushed) continue;
    if (!isPulled && !isPushed) continue;

    // (attraction jitter: out of every pocket's reach, a ball is free to be pulled again; in reach, one that's been
    // shaking in place is let go)
    let inReach = PhysicsState.activePockets.some(
      (p) => !isPocketClosedTo(p, b) && Math.hypot(p.x - b.position.x, p.y - b.position.y) < getPocketRadius(p) * 2.0
    );
    if (!inReach) {
      b.isBlackHoleSettled = false;
      delete b.blackHoleStall;
      continue;
    }
    if (b.isBlackHoleSettled) continue;
    let stall = b.blackHoleStall;
    if (!stall || Math.hypot(b.position.x - stall.x, b.position.y - stall.y) > BLACK_HOLE_STALL_DIST) {
      b.blackHoleStall = { x: b.position.x, y: b.position.y, since: now };
    } else if (now - stall.since > BLACK_HOLE_STALL_MS && b.speed > 0.1) {
      b.isBlackHoleSettled = true;
      continue;
    }

    for (let j = 0; j < PhysicsState.activePockets.length; j++) {
      let p = PhysicsState.activePockets[j];
      if (isPocketClosedTo(p, b)) continue; // (closed to this ball: see BLACK HOLES)
      let currentPocketRadius = getPocketRadius(p);
      let effectRadius = currentPocketRadius * 2.0;

      let dx = p.x - b.position.x;
      let dy = p.y - b.position.y;
      let dist = Math.hypot(dx, dy);

      if (dist < effectRadius && dist > 0) {
        let forceMag = (effectRadius - dist) * 0.00004 * b.mass;
        let forceDx = (dx / dist) * forceMag;
        let forceDy = (dy / dist) * forceMag;

        if (isPushed) {
          forceDx = -forceDx;
          forceDy = -forceDy;
        }

        Body.applyForce(b, b.position, {
          x: forceDx,
          y: forceDy
        });
      }
    }
  }
}

function updateRepulsions(props) {
  const repulseRadius = props.ballRadius * 7;
  for (let i = 0; i < PhysicsState.balls.length; i++) {
    let p = PhysicsState.balls[i];
    if (!RuleState.playerRoles.includes(p.label)) continue;

    for (let j = 0; j < PhysicsState.balls.length; j++) {
      let o = PhysicsState.balls[j];

      if (p === o || o.isSquare || o.isStatic) continue;
      if (RuleState.ghostRoles.includes(o.label)) continue;
      if (PhysicsState.isSticky && p.stuckTo && p.stuckTo.has(o)) continue;

      let dx = o.position.x - p.position.x;
      let dy = o.position.y - p.position.y;
      let dist = Math.hypot(dx, dy);

      if (dist < repulseRadius && dist > 0) {
        let forceMag = (repulseRadius - dist) * 0.000015 * o.mass;
        Body.applyForce(o, o.position, {
          x: (dx / dist) * forceMag,
          y: (dy / dist) * forceMag
        });

        o.affectedBy = o.affectedBy || new Set();
        if (!o.affectedBy.has("repulsion")) {
          o.affectedBy.add("repulsion");
          PhysicsState.impactLog.push({
            id: Date.now() + Math.random(),
            bodyA: p,
            bodyB: o,
            isAWall: false,
            isBWall: false,
            type: "repulsion",
            isRelevant: false,
            alpha: 0
          });
        }

        if (p.strokeId && !o.strokeId) {
          o.strokeId = p.strokeId;
        }
      }
    }
  }
}

function updateVisualMissiles(props) {
  if (!PhysicsState.missilesInitialized && PhysicsState.isRedMissiles) {
    PhysicsState.missilesInitialized = true;
  }

  for (let i = PhysicsState.missiles.length - 1; i >= 0; i--) {
    let m = PhysicsState.missiles[i];
    let blueIdx = PhysicsState.balls.indexOf(m.targetBall);

    if (blueIdx === -1) {
      PhysicsState.missiles.splice(i, 1);
      continue;
    }

    if (m.originBody && PhysicsState.balls.indexOf(m.originBody) === -1) {
      PhysicsState.missiles.splice(i, 1);
      continue;
    }

    if (m.state === "traveling") {
      m.timer++;
      if (m.timer >= 20) {
        executeMissileImpact(m.targetBall, blueIdx);
        if (m.zoneRef) m.zoneRef.hasTarget = false;
        PhysicsState.missiles.splice(i, 1);
      }
    }
  }

  if (!PhysicsState.isRedMissiles) return;

  let reds = PhysicsState.balls.filter(
    (b) => b.label === "red" && !RuleState.ghostRoles.includes(b.label)
  );

  let isAnyMissileInFlight = PhysicsState.missiles.length > 0;

  for (let red of reds) {
    let aggroRadius = red.customRadius * BaseConfig.RED_MISSILE_AGGRO_MULT;

    if (red.missileWarmup > 0) {
      red.missileWarmup--;
      if (red.missileWarmup === 0) {
        if (
          red.preSelectedTarget &&
          PhysicsState.balls.includes(red.preSelectedTarget)
        ) {
          AudioSys.pew();
          PhysicsState.missiles.push({
            originBody: red,
            targetBall: red.preSelectedTarget,
            state: "traveling",
            timer: 0
          });
          red.preSelectedTarget = null;
          isAnyMissileInFlight = true;
        } else if (red.preSelectedTarget) {
          red.preSelectedTarget.isTargeted = false;
          red.preSelectedTarget = null;
        }
      }
    }

    if (red.missileWarmup > 0 || isAnyMissileInFlight) continue;

    for (let i = 0; i < PhysicsState.balls.length; i++) {
      let blue = PhysicsState.balls[i];
      if (
        (blue.label !== "blue" && blue.label !== "mine") ||
        RuleState.ghostRoles.includes(blue.label) ||
        blue.isTargeted
      )
        continue;

      let dx = red.position.x - blue.position.x;
      let dy = red.position.y - blue.position.y;
      let dist = Math.hypot(dx, dy);

      if (dist <= aggroRadius) {
        blue.isTargeted = true;
        red.preSelectedTarget = blue;
        red.missileWarmup = 15;

        if (AudioSys.ctx.state !== "suspended") {
          AudioSys.playTone(1760, "sine", 0.05, 0.1);
        }
        break;
      }
    }
  }
}

// Puts a ball that left the table back just inside it, near where it left, clear of the other balls, and stops it
function putBallBackOnTable(b, props) {
  const margin = props.ballRadius * 2.0 * 2.5; // (the margin new balls are placed within, see getRandomPosition)
  const radius = b.customRadius || props.ballRadius;
  let x = Math.min(Math.max(b.position.x, margin), WIDTH - margin);
  let y = Math.min(Math.max(b.position.y, margin), HEIGHT - margin);
  for (let step = 0; step < 40; step++) {
    let blocked =
      isSpotInHole(x, y, radius) || // (see BLUE HOLES)
      PhysicsState.balls.some(
        (o) =>
          o !== b &&
          !o.isWeaponBullet &&
          Math.hypot(o.position.x - x, o.position.y - y) < (o.customRadius || props.ballRadius) + radius + 2
      );
    if (!blocked) break;
    x += (WIDTH / 2 - x) * 0.12; // (edge towards the middle until there's room)
    y += (HEIGHT / 2 - y) * 0.12;
  }
  Body.setPosition(b, { x, y });
  Body.setVelocity(b, { x: 0, y: 0 });
  Body.setAngularVelocity(b, 0);
  PlayLog.event("off_table", b.label);
}
function collectPocketingEvents(props) {
  let events = [];

  for (let i = PhysicsState.balls.length - 1; i >= 0; i--) {
    let b = PhysicsState.balls[i];

    let isStuck = false;
    let playerBody = PhysicsState.balls.find((cb) =>
      RuleState.playerRoles.includes(cb.label)
    );
    if (playerBody && playerBody.stuckTo && playerBody.stuckTo.has(b)) {
      isStuck = true;
    }

    let isOOB =
      !isStuck &&
      (b.position.x < -props.ballRadius ||
        b.position.x > WIDTH + props.ballRadius ||
        b.position.y < -props.ballRadius ||
        b.position.y > HEIGHT + props.ballRadius);

    // Pockets never catch bullets (they bounce off the rim instead, see bounceBulletsOffPockets); a bullet leaves
    // play by stopping at a cushion after its last bounce (see stopBulletAtWall), or by flying over a pocket off the
    // table
    if (b.isWeaponBullet && !isOOB) continue;
    if (!isOOB) {
      if (RuleState.ghostRoles.includes(b.label)) continue;

      // FIXED: Now checks label instead of color === THEME.white
      if (
        (RuleState.isWhiteIgnore && b.label === "white") ||
        (RuleState.isBlueIgnore && b.label === "blue")
      ) {
        continue;
      }
    }

    let pocketed = false;
    let pocketPos = null;
    let p = null;
    let deathType = "pocket";
    let impactAngle = 0;

    if (!isOOB) {
      p = getPocketAt(b.position.x, b.position.y);
      if (p && canDropIntoPocket(b, p)) {
        pocketed = true;
        pocketPos = { x: p.x, y: p.y };
      }
    } else if (b.isWeaponBullet || RuleState.isShopActive || UIState.isMainMenu) {
      // (bullets leave play by flying off the table; in the shop and on the main menu, the cue ball is put back by the
      // code below)
      pocketed = true;
      pocketPos = { x: b.position.x, y: b.position.y };
    } else {
      // A ball that leaves the table isn't pocketed: no win, no penalty, no scratch. It's put back on the table where
      // it left, and stops. Only a ghost ball pushed out by an explosion or earthquake, or a ball moving fast enough
      // to pass through a cushion, can leave the table: neither is a shot the player made. (It used to count as
      // pocketed: a red knocked off the table won it, a ghost blue pushed off was a penalty.)
      putBallBackOnTable(b, props);
      continue;
    }

    if (pocketed) {
      // The main menu's pockets (see THE MAIN MENU): Classic starts a run, the ball dropping in; Vault Mode opens its
      // picker, and the ball goes back to its spot (as it does off the table)
      if (UIState.isMainMenu) {
        if (p && (p.type === "shop_menu_classic" || p.type === "shop_menu_endless")) {
          spawnDyingBall(b, p.x, p.y, "pocket", 0);
          Composite.remove(engine.world, b);
          PhysicsState.balls.splice(i, 1);
          chooseMainMenuMode(p.type === "shop_menu_endless" ? "endless" : "classic");
        } else {
          if (p && p.type === "shop_menu_vault") chooseMainMenuMode("vault");
          else AudioSys.playSFX("wall_bump");
          Body.setVelocity(b, { x: 0, y: 0 });
          Body.setAngularVelocity(b, 0);
          Body.setPosition(b, { x: shopUnit(MAIN_MENU.cue.x), y: shopUnit(MAIN_MENU.cue.y) });
        }
        continue;
      }
      if (
        RuleState.isShopActive &&
        b.label === "white" &&
        (!p || p.type !== "shop_exit")
      ) {
        const pricing = DerivedState.getShopPricing();
        const randomModCost = pricing.randomModCost;

        if (p && p.type && p.type.startsWith("shop_")) {
          PlayLog.event("shop", p.type.slice(5) + "@$" + RuleState.blueCurrency);
        }
        if (p && p.type === "shop_scrap") {
          AudioSys.buttonPress();
          engine.timing.timeScale = 0;
          UIState.isTableFrozen = true;
          openActionMenu("shop_scrap", () => {
            engine.timing.timeScale = 1;
            UIState.isTableFrozen = false;
            renderUI();
          });
        } else if (p && p.type === "shop_top_up") {
          AudioSys.buttonPress();
          engine.timing.timeScale = 0;
          UIState.isTableFrozen = true;
          openActionMenu("shop_top_up", () => {
            engine.timing.timeScale = 1;
            UIState.isTableFrozen = false;
            renderUI();
          });
        } else if (p && shopCardIndex(p) >= 0) {
          let i = shopCardIndex(p);
          let modToBuy = CardState.shopMods[i];
          if (modToBuy) {
            RuleState.blueCurrency -= randomModCost;
            CardState.activeCards.push(modToBuy);
            RuleState.modUsageTracker[modToBuy.id] =
              (RuleState.modUsageTracker[modToBuy.id] || 0) + 1;
            GlobalStats.globalModPicks[modToBuy.id] =
              (GlobalStats.globalModPicks[modToBuy.id] || 0) + 1;
            saveGlobalStats();
            CardState.shopMods[i] = null;
            PlayLog.event("pick", "shop:" + modToBuy.id);
            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
          } else {
            AudioSys.playSFX("wall_bump");
          }
        } else if (p && p.type === "shop_spare" && !areSparesClosed() && RuleState.blueCurrency >= pricing.spareCost) {
          RuleState.blueCurrency -= pricing.spareCost;
          RuleState.shotsRemaining += 1;
          UIState.spareShotsAnimStart = performance.now();
          addNotification("+1 spare shot");
          AudioSys.buttonPress();
          renderUI();
        } else if (p && p.type === "shop_ban" && RuleState.blueCurrency >= pricing.banSlotCost) {
          RuleState.blueCurrency -= pricing.banSlotCost;
          RuleState.extraBanSlots = (RuleState.extraBanSlots || 0) + 1; // (saved with the run, see saveProgress)
          addNotification(`Ban limit raised to ${getMaxBans()}`);
          AudioSys.buttonPress();
          renderUI();
        } else {
          AudioSys.playSFX("wall_bump");
        }
        Body.setVelocity(b, { x: 0, y: 0 });
        Body.setAngularVelocity(b, 0);
        // (back to its spot, see THE SHOP's layout)
        Body.setPosition(b, { x: shopUnit(SHOP_LAYOUT.cue.x), y: shopUnit(SHOP_LAYOUT.cue.y) });
        continue;
      }

      events.push({
        body: b,
        pocket: p,
        pos: pocketPos,
        deathType: deathType,
        impactAngle: impactAngle,
        causedPlayerSunk: false,
        causedPenaltySunk: false
      });

      if (b.originalMass) Body.setMass(b, b.originalMass);
      Composite.remove(engine.world, b);
      PhysicsState.balls.splice(i, 1);
    }
  }

  return events;
}

// ---- Missile targets: a ball picked for a missile is marked (isTargeted) so two missiles don't chase it. If a pick is
// dropped before its missile lands (a new pocket-missile wave replacing an unfired one, the red that picked it being
// pocketed or split, a card refresh clearing the missiles...), the mark has to come off again. Left on, that ball
// could never be targeted again for the rest of the table and kept its target marker on screen.
function releaseMissileTarget(ball) {
  if (!ball) return;
  if (PhysicsState.missiles.some((m) => m.targetBall === ball)) return; // a missile is already flying at it
  ball.isTargeted = false;
}
// A ball that stops being a valid target (the blue ball that becomes the new cue ball) loses every missile and pick
function callOffMissilesAt(ball) {
  PhysicsState.missiles = PhysicsState.missiles.filter((m) => m.targetBall !== ball);
  PhysicsState.pocketMissileQueue = (PhysicsState.pocketMissileQueue || []).filter((q) => q.targetBall !== ball);
  (PhysicsState.pocketMissileZones || []).forEach((z) => {
    if (z.preSelectedTarget === ball) z.preSelectedTarget = null;
  });
  PhysicsState.balls.forEach((b) => {
    if (b.preSelectedTarget === ball) b.preSelectedTarget = null;
  });
  ball.isTargeted = false;
}
// ---- Pocket missiles ("When cue ball hits target ball, missiles fire from pockets"): a new wave starts when the cue
// ball (or a bullet) touches a target ball, at most once every 400ms of game time. Both collision events call this:
// a touch that starts (collisionStart) and a touch that goes on (collisionActive). Each pocket's zone picks one
// blue ball (or mine) in front of it, arms for 60 steps, then fires (see the zone code in beforeUpdate).
function tryStartPocketMissileWave() {
  let now = simNow();
  if (now - (PhysicsState.lastMissileTriggerTime || 0) <= 400) return;
  PhysicsState.lastMissileTriggerTime = now;
  resetPocketMissilePicks(); // (before picking: the last wave's unfired picks can be picked again)

  AudioSys.playTone(880, "sine", 0.1, 0.2);

  let targetsFound = 0;
  let activeBlues = PhysicsState.balls.filter(
    (b) =>
      (b.label === "blue" || b.label === "mine") &&
      !RuleState.ghostRoles.includes(b.label) &&
      !b.isTargeted
  );

  if (PhysicsState.pocketMissileZones) {
    PhysicsState.pocketMissileZones.forEach((z) => {
      z.flashState = 1.0;
      z.hasTarget = false;
      z.hasFired = false;
      z.warmup = 60;
      z.preSelectedTarget = null;

      for (let i = 0; i < activeBlues.length; i++) {
        let blue = activeBlues[i];
        if (blue.isTargeted) continue;

        let dist = Math.hypot(blue.position.x - z.x, blue.position.y - z.y);
        if (dist <= z.radius) {
          blue.isTargeted = true;
          z.preSelectedTarget = blue;
          targetsFound++;
          break;
        }
      }
    });
  }

  for (let i = 0; i < targetsFound; i++) {
    setTimeout(
      () => {
        if (AudioSys.ctx.state !== "suspended") {
          AudioSys.playTone(1760, "sine", 0.05, 0.1);
        }
      },
      200 + i * 100
    );
  }
}
// A new pocket-missile wave replaces any picks the last wave hadn't fired yet
function resetPocketMissilePicks() {
  (PhysicsState.pocketMissileQueue || []).forEach((q) => releaseMissileTarget(q.targetBall));
  PhysicsState.pocketMissileQueue = [];
  PhysicsState.pocketMissileTick = 0;
  (PhysicsState.pocketMissileZones || []).forEach((z) => {
    releaseMissileTarget(z.preSelectedTarget);
    z.preSelectedTarget = null;
  });
}
// Safety net, run every physics step: any ball still marked that no missile, queued shot, arming pocket zone or
// arming red ball is coming for gets its mark back
function releaseUnclaimedMissileTargets() {
  let claimed = new Set();
  PhysicsState.missiles.forEach((m) => claimed.add(m.targetBall));
  (PhysicsState.pocketMissileQueue || []).forEach((q) => claimed.add(q.targetBall));
  (PhysicsState.pocketMissileZones || []).forEach((z) => {
    if (z.warmup > 0 && z.preSelectedTarget) claimed.add(z.preSelectedTarget);
  });
  PhysicsState.balls.forEach((b) => {
    if (b.preSelectedTarget && b.missileWarmup > 0) claimed.add(b.preSelectedTarget);
  });
  PhysicsState.balls.forEach((b) => {
    if (b.isTargeted && !claimed.has(b)) b.isTargeted = false;
  });
}
function executeMissileImpact(blue, idx) {
  if (blue.label === "mine") {
    if (!blue.isTriggered) {
      blue.isTriggered = true;
      blue.explosionTimer = 20;
      if (AudioSys.ctx.state !== "suspended") {
        AudioSys.playTone(1760, "sine", 0.05, 0.1);
      }
    }
    return;
  }

  if (blue.label === "blue") {
    blue.killCause = "missile";
    processBlueReward(blue.position.x, blue.position.y, blue.strokeId, blue);
    leaveScorchNode(blue);
  }

  spawnDyingBall(blue, blue.position.x, blue.position.y, "missile", 0);

  if (blue.originalMass) Body.setMass(blue, blue.originalMass);
  Composite.remove(engine.world, blue);
  PhysicsState.balls.splice(idx, 1);
}

// hitBody: the ball the explosive cue ball hit, if any (its push waits for the hit: see TRUE BALL COLLISIONS)
function processExplosion(originBody, props, hitBody = null) {
  if (
    RuleState.playerRoles.includes(originBody.label) ||
    originBody.isWeaponBullet
  ) {
    originBody.nextExplosionTime = simNow() + 3000;
  } else if (originBody.label === "mine") {
    originBody.toDestroy = true;
  }

  const destroyRadius =
    props.ballRadius * BaseConfig.EXPLOSION_DESTROY_RADIUS_MULT;
  const pushRadius = props.ballRadius * BaseConfig.EXPLOSION_PUSH_RADIUS_MULT;

  PhysicsState.shockwaves.push({
    x: originBody.position.x,
    y: originBody.position.y,
    startTime: performance.now()
  });

  AudioSys.playSFX("explosion");
  triggerScreenShake(300);
  unstickBall(originBody); // (see STICKY CUE BALL: the blast knocks loose what's stuck, here and in its reach)

  for (let i = PhysicsState.balls.length - 1; i >= 0; i--) {
    let b = PhysicsState.balls[i];
    if (b === originBody) continue;
    if (RuleState.ghostRoles.includes(b.label)) continue;

    let dx = b.position.x - originBody.position.x;
    let dy = b.position.y - originBody.position.y;
    let dist = Math.hypot(dx, dy);

    if (dist < pushRadius) {
      unstickBall(b);
      let isTarget = RuleState.targetRoles.includes(b.label);
      let isBaseBlue = b.configId && b.configId.startsWith("blue");

      b.affectedBy = b.affectedBy || new Set();
      if (!b.affectedBy.has("explosion")) {
        b.affectedBy.add("explosion");
        PhysicsState.impactLog.push({
          id: Date.now() + Math.random(),
          bodyA: originBody,
          bodyB: b,
          isAWall: false,
          isBWall: false,
          type: "explosion",
          isRelevant: false,
          alpha: 0
        });
      }

      if (originBody.strokeId && !b.strokeId) {
        b.strokeId = originBody.strokeId;
      }

      b.isOnFire = true;
      b.ignitionTime = simNow();

      PhysicsState.constraints = PhysicsState.constraints.filter((c) => {
        if (c.bodyA === b || c.bodyB === b) {
          Composite.remove(engine.world, c);
          if (c.bodyA.stuckTo) c.bodyA.stuckTo.delete(c.bodyB);
          if (c.bodyB.stuckTo) c.bodyB.stuckTo.delete(c.bodyA);
          return false;
        }
        return true;
      });

      let shouldDestroy = dist <= destroyRadius && b.label === "blue";

      if (shouldDestroy) {
        if (b.label === "blue") {
          b.killCause = b.killCause || "explosion";
          processBlueReward(b.position.x, b.position.y, b.strokeId, b);
          leaveScorchNode(b);
        }

        spawnDyingBall(b, b.position.x, b.position.y, "explosion", 0);

        if (isTarget && !isBaseBlue) {
          RuleState.targetDestroyedByExplosion = true;
          RuleState.explosionWinPosition = {
            x: b.position.x,
            y: b.position.y
          };
          RuleState.explosionWinBody = b;
        }

        if (b.originalMass) Body.setMass(b, b.originalMass);
        b.toDestroy = true;
      } else if (b.label === "mine") {
        if (!b.isTriggered) {
          b.isTriggered = true;
          b.explosionTimer = 20;
          b.strokeId = originBody.strokeId;
          if (AudioSys.ctx.state !== "suspended") {
            AudioSys.playTone(1760, "sine", 0.05, 0.1);
          }
        }
      } else {
        if (RuleState.playerRoles.includes(b.label)) {
          if (!b.isSquare && !b.isStatic && !PhysicsState.isImpactBrake) {
            let currentSpeed = Math.hypot(b.velocity.x, b.velocity.y);
            let recoilDx = 0;
            let recoilDy = 0;

            if (currentSpeed > 0.1) {
              recoilDx = -(b.velocity.x / currentSpeed);
              recoilDy = -(b.velocity.y / currentSpeed);
            }

            let recoilSpeed = 0.8;
            Body.setVelocity(b, {
              x: recoilDx * recoilSpeed,
              y: recoilDy * recoilSpeed
            });
            Body.setAngularVelocity(b, b.angularVelocity * 0.2);
          }
        } else if (!b.isSquare && !b.isStatic) {
          if (dist === 0) {
            dx = 1;
            dy = 0;
            dist = 1;
          }
          let blastSpeed = 18 * (1 - dist / pushRadius);
          // (the ball the cue ball hit: pushed after the hit, along the line the aim lines show, see addHitBlast)
          let hit = b === hitBody ? findPendingBallHit(originBody, b) : null;
          if (hit) {
            hit.blast = { body: b, speed: blastSpeed };
          } else {
            Body.setVelocity(b, {
              x: b.velocity.x + (dx / dist) * blastSpeed,
              y: b.velocity.y + (dy / dist) * blastSpeed
            });
          }
        }
      }
    }
  }
}

function processPocketedBallEffects(events) {
  let winningPocket = null;
  let winningTargetBody = null;
  let failReason = null;

  for (let e of events) {
    let b = e.body;
    let p = e.pocket;
    let pocketPos = e.pos;

    let inHungryPocket = p && p.isSafe === false;

    if (inHungryPocket) {
      AudioSys.crunch();
    }

    if (b.label === "blue") {
      if (inHungryPocket) {
        b.killCause = "pocket";
        processBlueReward(pocketPos.x, pocketPos.y, b.strokeId, b);
      } else {
        PhysicsState.bluesPocketedThisShot++;
        logBlueDestruction();
        // (the marked blue ball sunk as a target ball pays its bonus: see payBlueBounty)
        if (RuleState.targetRoles.includes("blue")) payBlueBounty(b, pocketPos.x, pocketPos.y, "sunk");
      }
    }

    spawnDyingBall(b, pocketPos.x, pocketPos.y, e.deathType, e.impactAngle);

    let isTarget = RuleState.targetRoles.includes(b.label);
    let isPlayer = RuleState.playerRoles.includes(b.label);
    let isPenalty = RuleState.penaltyRoles.includes(b.label);

    if (isTarget) {
      if (!inHungryPocket) {
        winningPocket = pocketPos;
        winningTargetBody = b;
        PhysicsState.targetsSunkThisShot =
          (PhysicsState.targetsSunkThisShot || 0) + 1;
        if (PhysicsState.isPocketSpray) {
          sprayBulletsFromPocket(pocketPos, p, b.strokeId);
        }
      } else if (b.label !== "blue") {
        e.causedPenaltySunk = true;
        failReason =
          "Penalty! Target ball eaten by hungry pocket. Resetting...";
      }
    } else if (isPlayer) {
      if (RuleState.isShopActive && p && p.type === "shop_exit") {
        winningPocket = pocketPos;
        winningTargetBody = b;
      } else {
        e.causedPlayerSunk = true;
      }
    } else if (isPenalty) {
      if (!inHungryPocket) {
        e.causedPenaltySunk = true;
      }
    }
  }

  return { winningPocket, winningTargetBody, failReason };
}

function applyWhiteResurrection(events) {
  if (!RuleState.canResurrectWhite) return;

  for (let e of events) {
    if (e.body.label === "white") {
      // (a blue wall square can't become the cue ball, and neither can a blue ball that's already being destroyed)
      let backupBlues = PhysicsState.balls.filter(
        (b) =>
          b.label === "blue" &&
          !b.isSquare &&
          !b.isStatic &&
          !b.toDestroy &&
          !b.destroyByMissile &&
          !b.destroyByFire &&
          !b.destroyByClothesline &&
          !b.destroyByAbsorb
      );
      if (backupBlues.length > 0) {
        let oldBlue =
          backupBlues[Math.floor(Math.random() * backupBlues.length)];

        processBlueReward(
          oldBlue.position.x,
          oldBlue.position.y,
          e.body.strokeId,
          oldBlue
        );

        PhysicsState.constraints = PhysicsState.constraints.filter((c) => {
          if (c.bodyA === oldBlue || c.bodyB === oldBlue) {
            Composite.remove(engine.world, c);
            if (c.bodyA.stuckTo) c.bodyA.stuckTo.delete(c.bodyB);
            if (c.bodyB.stuckTo) c.bodyB.stuckTo.delete(c.bodyA);
            return false;
          }
          return true;
        });

        oldBlue.label = e.body.label;
        oldBlue.color = THEME.white;
        oldBlue.configId = e.body.configId;
        // It carries on the shot the cue ball was on (its stroke): whatever that shot still sets moving, like the bullets
        // the destroyed blue ball can burst into, is still part of it, and a target it knocks in can be a trick shot
        // (see TRICK SHOT EVALUATION RULES: the target's stroke must match the cue ball's). Kept a blue ball's own, it
        // broke that chain.
        if (e.body.strokeId) oldBlue.strokeId = e.body.strokeId;

        // Set up like any cue ball (see createEntity): bullets hit it (unless the white is a turret), Fire White lights
        // it, and nothing that was coming for the blue ball (a missile, a bounty mark) follows it to the cue ball
        let maskBits = 0x0001;
        if (RuleState.isWhiteIgnore) maskBits |= 0x0002;
        if (!RuleState.isTurretWhite) maskBits |= 0x0004;
        if (RuleState.ghostRoles.includes(oldBlue.label)) maskBits = 0x0000;
        oldBlue.collisionFilter.mask = maskBits;
        callOffMissilesAt(oldBlue);
        oldBlue.isBountyMarked = false;
        if (PhysicsState.isFireWhite) {
          oldBlue.isOnFire = true;
          oldBlue.ignitionTime = simNow();
        }

        e.causedPlayerSunk = false;
        e.causedPenaltySunk = false;
      }
    }
  }
}

// ---- "Remove half the blue balls at the start": the removed blues are left out of the deal, so they never reach the
// table. They aren't destroyed: no cash, no count towards blues destroyed, and none of what a destroyed blue sets off
// (fire, bullets, explosions and so on).
function applyHalfBlues(config) {
  let finalConfig = [...config];
  let removedBluesCount = 0;

  let blueIndices = [];
  finalConfig.forEach((c, idx) => {
    if (c.label === "blue") blueIndices.push(idx);
  });

  let totalBlues = blueIndices.length;
  if (totalBlues > 1) {
    removedBluesCount = Math.min(totalBlues - 1, Math.ceil(totalBlues / 2));
    for (let k = blueIndices.length - 1; k > 0; k--) {
      let j = Math.floor(Math.random() * (k + 1));
      [blueIndices[k], blueIndices[j]] = [blueIndices[j], blueIndices[k]];
    }
    let indicesToRemove = blueIndices.slice(0, removedBluesCount);
    finalConfig = finalConfig.filter(
      (c, idx) => !indicesToRemove.includes(idx)
    );
  }

  return { finalConfig, removedBluesCount };
}

function processBallDestructionAndSplits() {
  let now = simNow();
  let newBalls = [];
  let isNoFireHazard = DerivedState.isHazardActive("no_fire");

  for (let i = PhysicsState.balls.length - 1; i >= 0; i--) {
    let b = PhysicsState.balls[i];

    if (willBurnUp(b) && b.ignitionTime && !isNoFireHazard) {
      if (b.fireGracePeriod === undefined) {
        b.fireGracePeriod = Math.random() * BaseConfig.FIRE_GRACE_PERIOD_MAX;
      }
      if (b.speed < 0.1) {
        if (!b.restStartTime) b.restStartTime = now;
        if (now - b.restStartTime > b.fireGracePeriod) {
          b.destroyByFire = true;
        }
      } else {
        b.restStartTime = null;
      }
    }

    if (b.toDestroy) {
      Composite.remove(engine.world, b);
      PhysicsState.balls.splice(i, 1);
      continue;
    }

    if (
      b.destroyByMissile ||
      b.destroyByFire ||
      b.destroyByClothesline ||
      b.destroyByAbsorb
    ) {
      if (b.label === "mine") {
        b.destroyByMissile = false;
        b.destroyByFire = false;
        b.destroyByClothesline = false;
        b.destroyByAbsorb = false;
        if (!b.isTriggered) {
          b.isTriggered = true;
          b.explosionTimer = 20;
          if (AudioSys.ctx.state !== "suspended") {
            AudioSys.playTone(1760, "sine", 0.05, 0.1);
          }
        }
        continue;
      }

      if (b.destroyByFire) {
        addScorchNode({
          x: b.position.x + (Math.random() - 0.5) * 2,
          y: b.position.y + (Math.random() - 0.5) * 2,
          radius: b.customRadius * (0.8 + Math.random() * 0.4) * 1.25,
          life: 1800
        });
      }

      if (b.label === "blue") {
        processBlueReward(b.position.x, b.position.y, b.strokeId, b);
      }

      spawnDyingBall(
        b,
        b.position.x,
        b.position.y,
        "missile",
        b.impactAngle || 0
      );

      if (b.originalMass) Body.setMass(b, b.originalMass);
      Composite.remove(engine.world, b);
      PhysicsState.balls.splice(i, 1);
      continue;
    }

    if (b.isSplit) {
      let count =
        b.compositionCount > 1
          ? b.compositionCount
          : Math.floor(Math.random() * 3) + 2;

      let newClass = b.sizeClass - 1;
      if (newClass < 1) newClass = 1;

      let speed = Math.hypot(b.velocity.x, b.velocity.y);
      let baseAngle = Math.atan2(b.velocity.y, b.velocity.x);
      let spreadAngle = Math.PI * 0.8;
      let angleStep = count > 1 ? spreadAngle / (count - 1) : 0;
      let startAngle = baseAngle - spreadAngle / 2;

      let splitGroupId = -(Math.floor(Math.random() * 100000) + 100);

      let parentStuckToPlayer = null;
      if (b.stuckTo) {
        b.stuckTo.forEach((neighbor) => {
          if (RuleState.playerRoles.includes(neighbor.label)) {
            parentStuckToPlayer = neighbor;
          }
        });
      }

      for (let k = 0; k < count; k++) {
        let angle = startAngle + k * angleStep + (Math.random() * 0.5 - 0.25);
        let nx = Math.cos(angle);
        let ny = Math.sin(angle);

        let childX = b.position.x + (Math.random() - 0.5) * 5;
        let childY = b.position.y + (Math.random() - 0.5) * 5;

        let child = createEntity(childX, childY, b.label, b.color, newClass);
        child.collisionFilter.group = splitGroupId;
        child.splitGroupId = splitGroupId;
        child.compositionCount = 1;
        child.splitSizeOffset =
          newClass -
          Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset));

        if (parentStuckToPlayer) {
          Body.setVelocity(child, { x: 0, y: 0 });
          Body.setPosition(child, { x: childX, y: childY });

          let dx = childX - parentStuckToPlayer.position.x;
          let dy = childY - parentStuckToPlayer.position.y;
          let dist = Math.hypot(dx, dy);
          if (dist === 0) {
            dx = 1;
            dy = 0;
            dist = 1;
          }

          let desiredDist =
            parentStuckToPlayer.customRadius + child.customRadius + 1.5;
          child.stickyOffset = {
            x: (dx / dist) * desiredDist,
            y: (dy / dist) * desiredDist
          };

          child.originalMass = child.mass;
          Body.setMass(child, 0.0001);

          parentStuckToPlayer.stuckTo.add(child);
          child.stuckTo = new Set([parentStuckToPlayer]);
          child.collisionFilter.mask = 0;

          child.collisionFilter.group = -1;
          child.splitGroupId = null;
        } else {
          let burstSpeed = speed * 0.2 + 0.3 + Math.random() * 0.3;
          Body.setVelocity(child, {
            x: b.velocity.x * 0.75 + nx * burstSpeed,
            y: b.velocity.y * 0.75 + ny * burstSpeed
          });
        }

        child.strokeId = b.strokeId;
        child.configId = b.configId;
        child.parentBody = b;
        // Marked blue ball card: one baby keeps the mark
        if (k === 0 && b.isBountyMarked) child.isBountyMarked = true;
        // (a burning ball's babies keep burning: see FIRE ALWAYS BURNS TO THE END OF THE TABLE)
        child.isOnFire = !!b.isOnFire;
        child.ignitionTime = b.isOnFire ? simNow() : null;

        newBalls.push(child);
      }

      Composite.remove(engine.world, b);
      PhysicsState.balls.splice(i, 1);
    }
  }

  if (newBalls.length > 0) {
    PhysicsState.balls.push(...newBalls);
    Composite.add(engine.world, newBalls);
  }

  for (let i = 0; i < PhysicsState.balls.length; i++) {
    let b = PhysicsState.balls[i];
    if (b.splitGroupId) {
      let isClear = true;
      for (let j = 0; j < PhysicsState.balls.length; j++) {
        if (i === j) continue;
        let other = PhysicsState.balls[j];

        if (other.splitGroupId === b.splitGroupId) {
          let dx = b.position.x - other.position.x;
          let dy = b.position.y - other.position.y;
          let dist = Math.hypot(dx, dy);
          let minDist = b.customRadius + other.customRadius + 1.5;

          if (dist < minDist) {
            isClear = false;
            break;
          }
        }
      }

      if (isClear) {
        b.collisionFilter.group = 0;
        b.splitGroupId = null;
      }
    }
  }
}

function evaluateWinLossState(
  events,
  winningPocket,
  winningTargetBody,
  failReason
) {
  let playerSunk = events.some((ev) => ev.causedPlayerSunk);
  let penaltySunk = events.some((ev) => ev.causedPenaltySunk);
  let targetSunk = winningTargetBody !== null;

  if (!playerSunk && !penaltySunk) {
    failReason = null;
  }

  let altWinAchieved = false;
  // (not on a table with holes: no blue balls to destroy, see BLUE HOLES)
  if (RuleState.isAltWinBlue && !(RuleState.tableHoles && RuleState.tableHoles.length)) {
    let blueBallsLeft = PhysicsState.balls.filter(
      (b) => b.configId && b.configId.startsWith("blue")
    ).length;
    if (blueBallsLeft === 0) {
      altWinAchieved = true;
      targetSunk = true;
      penaltySunk = false;
    }
  }

  if (RuleState.targetDestroyedByExplosion) {
    if (!targetSunk) {
      targetSunk = true;
      winningPocket = RuleState.explosionWinPosition;
      winningTargetBody = RuleState.explosionWinBody;
    }
    RuleState.targetDestroyedByExplosion = false;
    RuleState.explosionWinPosition = null;
    RuleState.explosionWinBody = null;
  }

  let targetBallsLeft = PhysicsState.balls.filter((b) =>
    RuleState.targetRoles.includes(b.label)
  ).length;
  let playerBallsLeft = PhysicsState.balls.filter((b) =>
    RuleState.playerRoles.includes(b.label)
  ).length;

  if (
    targetBallsLeft === 0 &&
    !targetSunk &&
    !altWinAchieved &&
    !RuleState.isShopActive
  ) {
    penaltySunk = true;
  }

  const isDualRoleActive = RuleState.playerRoles.some((r) =>
    RuleState.targetRoles.includes(r)
  );
  if (
    playerBallsLeft === 0 &&
    !(isDualRoleActive && targetSunk) &&
    !RuleState.isShopActive
  ) {
    playerSunk = true;
  }

  if (!targetSunk && !altWinAchieved && !penaltySunk && !playerSunk) {
    let validCues = PhysicsState.balls.filter(
      (b) =>
        RuleState.playerRoles.includes(b.label) &&
        (!b.isStatic || (RuleState.isTurretWhite && b.label === "white")) &&
        !RuleState.ghostRoles.includes(b.label)
    ).length;

    let validTargets = PhysicsState.balls.filter((b) =>
      RuleState.targetRoles.includes(b.label)
    ).length;

    if (validCues === 0) {
      playerSunk = true;
      failReason = "No valid cue balls remaining. Resetting...";
    } else if (validTargets === 0 && !RuleState.isShopActive) {
      playerSunk = true;
      failReason = "No valid target balls remaining. Resetting...";
    }
  }

  return {
    targetSunk,
    playerSunk,
    penaltySunk,
    altWinAchieved,
    winningPocket,
    winningTargetBody,
    failReason
  };
}

/**
 * TRICK SHOT EVALUATION RULES
 *
 * NORMAL SHOT (Not a Trick Shot):
 * - The cue ball physically strikes the target ball, and the target ball travels directly
 *   into a pocket without striking any walls or other balls.
 * - If a ball serves as both the cue and the target (e.g., "Red is Cue" modifier),
 *   shooting itself directly into a pocket is a normal shot.
 * - For Alt Win (Destroy all blues), destroying the final blue ball alone is a normal shot.
 *
 * TRICK SHOT CONDITIONS (Requires at least one):
 * 1. Long Distance: The total distance from the cue ball's starting origin to the
 *    pocketed hole exceeds [percentage defined in base config] of the base table height.
 * 2. Force / Indirect Contact: The target ball is pocketed without the cue ball
 *    making physical contact with the kinetic chain (e.g., pushed via Repulsive or Explosive modifiers).
 * 3. Bank Shot: The cue ball or the target ball collides with a table wall or blue wall before
 *    the target ball is pocketed.
 * 4. Combo Shot: The kinetic chain involves an intermediary collision before pocketing
 *    (e.g., Cue -> Blue -> Target -> Pocket).
 * 5. Multi-Ball: Multiple target balls are successfully pocketed within a single shot duration.
 * 6. Alt Win Multi-Kill: Triggering the alternate win condition by destroying more than one
 *    blue ball during the final winning shot.
 *
 * If any of these rules could be violated by a new feature or tweak anywhere in the script, you MUST inform me before making your changes
 */
function evaluateTrickShot(
  targetSunk,
  altWinAchieved,
  winningTargetBody,
  winningPocket
) {
  let redTrickShot = false;
  let blueTrickShot = false;
  let reasons = []; // (names only, for the HUD: see TRICK SHOT NAMES)

  if (targetSunk && !altWinAchieved) {
    if (winningTargetBody) {
      let relevantBodies = getTrickShotBodies(winningTargetBody);

      let penaltyInvolved = false;
      let specialForceInvolved = false;
      let kineticChainIntact = false;
      let directContact = false;

      let currentCueStrokeId = null;
      let playerBody = PhysicsState.balls.find((b) =>
        RuleState.playerRoles.includes(b.label)
      );
      if (playerBody) currentCueStrokeId = playerBody.strokeId;

      // A ball repelling others isn't pushed itself: when the cue is also the target (e.g. Red is Cue), its own
      // repulsion pushing other balls away is left out (it's neither a force on the target nor contact with a penalty ball)
      let chronologicalLog = getShotImpactLog(relevantBodies, winningTargetBody);

      let firstCueInteraction = findFirstCueInteraction(chronologicalLog, relevantBodies, winningTargetBody);
      let firstCueInteractionIdx = firstCueInteraction.firstCueInteractionIdx;
      directContact = firstCueInteraction.directContact;

      let { penaltyInvolved: hasPenalty, specialForceInvolved: hasSpecialForce, targetWallHit, validCueWallHit } =
        scanShotForTrickRules(chronologicalLog, firstCueInteractionIdx, playerBody, relevantBodies, winningTargetBody);
      penaltyInvolved = hasPenalty;
      specialForceInvolved = hasSpecialForce;

      let wallInvolved = targetWallHit || validCueWallHit;

      if (
        winningTargetBody.strokeId &&
        currentCueStrokeId &&
        winningTargetBody.strokeId === currentCueStrokeId
      ) {
        kineticChainIntact = true;
      }

      let cueIsTarget = RuleState.playerRoles.includes(winningTargetBody.label);
      let isLongDistance = isLongDistanceShot(winningTargetBody, winningPocket);

      const facts = {
        cueIsTarget,
        directContact,
        isLongDistance,
        kineticChainIntact,
        penaltyInvolved,
        specialForceInvolved,
        wallInvolved
      };
      redTrickShot = decideRedTrickShot(facts);
      if (redTrickShot) reasons = nameTrickShotReasons(facts);

      if (redTrickShot) {
        let starLog = PhysicsState.impactLog.find(
          (l) => l.type === "moving_star"
        );
        if (starLog) starLog.isRelevant = true;
      } else {
        PhysicsState.impactLog.forEach((l) => (l.isRelevant = true));
      }
    } else {
      redTrickShot = true;
      PhysicsState.impactLog.forEach((l) => (l.isRelevant = true));
    }
  } else if (altWinAchieved) {
    if (PhysicsState.bluesPocketedThisShot > 1) {
      blueTrickShot = true;
      reasons = ["Multi"]; // (Alt Win Multi-Kill)
    }
    PhysicsState.impactLog.forEach((l) => {
      if (l.type === "blue_x" || l.type === "moving_star") {
        l.isRelevant = true;
      }
    });
  }

  return { redTrickShot, blueTrickShot, reasons };
}

// The bodies that count as the winning target: the target ball and the balls it split from (see evaluateTrickShot)
function getTrickShotBodies(winningTargetBody) {
  let relevantBodies = new Set([winningTargetBody]);

  let ancestor = winningTargetBody.parentBody;
  while (ancestor) {
    relevantBodies.add(ancestor);
    ancestor = ancestor.parentBody;
  }
  return relevantBodies;
}

// The shot's impacts that matter for a trick shot, oldest first (see evaluateTrickShot)
function getShotImpactLog(relevantBodies, winningTargetBody) {
  let chronologicalLog = PhysicsState.impactLog.filter(
    (log) =>
      !(
        log.type === "repulsion" &&
        log.bodyA === winningTargetBody &&
        RuleState.playerRoles.includes(winningTargetBody.label)
      )
  );

  for (let i = chronologicalLog.length - 1; i >= 0; i--) {
    let log = chronologicalLog[i];
    if (!log.isAWall && !log.isBWall) {
      let aIn = log.bodyA && relevantBodies.has(log.bodyA);
      let bIn = log.bodyB && relevantBodies.has(log.bodyB);
      if (aIn || bIn) {
        if (log.bodyA) relevantBodies.add(log.bodyA);
        if (log.bodyB) relevantBodies.add(log.bodyB);
      }
    }
  }
  return chronologicalLog;
}

// Where the cue ball first touched something on its way to the target, and whether it hit the target directly (see
// evaluateTrickShot)
function findFirstCueInteraction(chronologicalLog, relevantBodies, winningTargetBody) {
  let directContact = false;
  let firstCueInteractionIdx = -1;
  for (let i = 0; i < chronologicalLog.length; i++) {
    let log = chronologicalLog[i];
    if (!log.isAWall && !log.isBWall) {
      let aIn = log.bodyA && relevantBodies.has(log.bodyA);
      let bIn = log.bodyB && relevantBodies.has(log.bodyB);

      if (aIn && bIn) {
        let aCue = RuleState.playerRoles.includes(log.bodyA?.label);
        let bCue = RuleState.playerRoles.includes(log.bodyB?.label);
        let aTarget = log.bodyA === winningTargetBody;
        let bTarget = log.bodyB === winningTargetBody;

        if ((aCue && bTarget) || (bCue && aTarget)) {
          if (
            log.type !== "explosion" &&
            log.type !== "repulsion" &&
            log.type !== "earthquake"
          ) {
            directContact = true;
          }
        }

        if ((aCue && !bCue) || (bCue && !aCue)) {
          if (firstCueInteractionIdx === -1) {
            firstCueInteractionIdx = i;
          }
        }
      }
    }
  }
  return { firstCueInteractionIdx, directContact };
}

// What happened along the way: a penalty ball or a special force involved, and walls hit by the target or the cue
// (see evaluateTrickShot)
function scanShotForTrickRules(chronologicalLog, firstCueInteractionIdx, playerBody, relevantBodies, winningTargetBody) {
  let penaltyInvolved = false;
  let specialForceInvolved = false;
  let targetWallHit = false;
  let validCueWallHit = false;

  chronologicalLog.forEach((log, idx) => {
    let aIn = !log.isAWall && log.bodyA && relevantBodies.has(log.bodyA);
    let bIn = !log.isBWall && log.bodyB && relevantBodies.has(log.bodyB);

    if (aIn || bIn) {
      log.isRelevant = true;
      if (!log.isAWall && log.bodyA) relevantBodies.add(log.bodyA);
      if (!log.isBWall && log.bodyB) relevantBodies.add(log.bodyB);

      if (log.isAWall || log.isBWall) {
        let aTarget = log.bodyA === winningTargetBody;
        let bTarget = log.bodyB === winningTargetBody;
        let aCue = RuleState.playerRoles.includes(log.bodyA?.label);
        let bCue = RuleState.playerRoles.includes(log.bodyB?.label);

        if (aTarget || bTarget) targetWallHit = true;
        if (
          (aCue || bCue) &&
          (firstCueInteractionIdx === -1 || idx < firstCueInteractionIdx)
        ) {
          validCueWallHit = true;
        }
      }

      if (
        log.type === "explosion" ||
        log.type === "repulsion" ||
        log.type === "earthquake"
      )
        specialForceInvolved = true;

      let aLabel = log.bodyA?.label;
      let bLabel = log.isBWall ? "wall" : log.bodyB?.label;

      let aIsPenalty = RuleState.penaltyRoles.includes(aLabel);
      let bIsPenalty = RuleState.penaltyRoles.includes(bLabel);

      if (aIsPenalty || bIsPenalty) {
        let aIsStuck =
          playerBody &&
          playerBody.stuckTo &&
          playerBody.stuckTo.has(log.bodyA);
        let bIsStuck =
          playerBody &&
          playerBody.stuckTo &&
          playerBody.stuckTo.has(log.bodyB);

        let aCounts = aIsPenalty && !aIsStuck;
        let bCounts = bIsPenalty && !bIsStuck;

        if (aCounts || bCounts) {
          penaltyInvolved = true;
        }
      }
    }
  });
  return { penaltyInvolved, specialForceInvolved, targetWallHit, validCueWallHit };
}

// Whether the target travelled far enough to its pocket to count as a long shot (see evaluateTrickShot)
function isLongDistanceShot(winningTargetBody, winningPocket) {
  let isLongDistance = false;

  if (PhysicsState.shotOrigin && winningPocket) {
    let dist = Math.hypot(
      winningPocket.x - PhysicsState.shotOrigin.x,
      winningPocket.y - PhysicsState.shotOrigin.y
    );
    if (dist > BaseConfig.BASE_HEIGHT * BaseConfig.LONG_SHOT_DISTANCE) {
      isLongDistance = true;
      PhysicsState.impactLog.push({
        id: Date.now() + Math.random(),
        bodyA: null,
        bodyB: null,
        isAWall: false,
        isBWall: false,
        type: "long_distance",
        isRelevant: true,
        alpha: 0
      });
    }
  }
  return isLongDistance;
}

// ---- TRICK SHOT NAMES: the HUD names what made a winning shot a trick shot, under its trick badge (see updateHudRails):
// every rule above that the shot met, in this order: Combo (an intermediary collision: another ball, a penalty ball
// included, between the cue and the target), No touch (pushed in by a force, never touched: Force / Indirect Contact),
// Bank (a wall), Long (Long Distance), Multi (Multi-Ball, or Alt Win Multi-Kill). Naming them never changes whether
// it's a trick shot: that's decideRedTrickShot alone, and this is only asked once it has said yes, from the same facts.
function nameTrickShotReasons(f) {
  const { cueIsTarget, directContact, isLongDistance, penaltyInvolved, specialForceInvolved, wallInvolved } = f;
  let names = [];
  const add = (name) => {
    if (!names.includes(name)) names.push(name);
  };
  if (penaltyInvolved) add("Combo");
  if (cueIsTarget) {
    if (specialForceInvolved) add("No touch");
  } else if (!directContact) {
    add(specialForceInvolved ? "No touch" : "Combo");
  }
  if (wallInvolved) add("Bank");
  if (isLongDistance) add("Long");
  return names;
}

// The trick-shot rule itself, from the facts gathered about the shot (see evaluateTrickShot)
function decideRedTrickShot(f) {
  const { cueIsTarget, directContact, isLongDistance, kineticChainIntact, penaltyInvolved, specialForceInvolved, wallInvolved } = f;
  let redTrickShot = false;
  if (cueIsTarget) {
    if (
      wallInvolved ||
      penaltyInvolved ||
      specialForceInvolved ||
      isLongDistance
    ) {
      redTrickShot = true;
    }
  } else {
    if (kineticChainIntact) {
      if (
        wallInvolved ||
        penaltyInvolved ||
        !directContact ||
        isLongDistance
      ) {
        redTrickShot = true;
        if (!directContact && !specialForceInvolved) {
          if (
            !PhysicsState.impactLog.some((l) => l.type === "moving_star")
          ) {
            PhysicsState.impactLog.push({
              id: Date.now() + Math.random(),
              bodyA: null,
              bodyB: null,
              isAWall: false,
              isBWall: false,
              type: "moving_star",
              isRelevant: true,
              alpha: 0
            });
          }
        }
      }
    }
  }
  return redTrickShot;
}


function resolveStageTransition(outcome, trickShots) {
  let {
    targetSunk,
    playerSunk,
    penaltySunk,
    altWinAchieved,
    winningPocket,
    failReason
  } = outcome;
  let { redTrickShot, blueTrickShot, reasons } = trickShots;

  // (A shot that sinks a target ball AND scratches or sinks a penalty ball is a penalty, whichever target ball it
  // was: the 8 ball gets no exception. See offerEightBallRewardIfWon.)
  if ((penaltySunk || playerSunk) && !UIState.isTransitioning) {
    resolvePenaltyShot(failReason, penaltySunk, playerSunk);
    return;
  }

  if (targetSunk && !UIState.isTransitioning) {
    resolveWinningShot(winningPocket, altWinAchieved, redTrickShot, blueTrickShot, reasons);
  }
}

// A shot that sank a penalty ball or scratched: the spare shot goes (unless the first shot is free, or Insurance burns
// the slot card instead), then the table resets (see resolveStageTransition)
function resolvePenaltyShot(failReason, penaltySunk, playerSunk) {
  PlayLog.notePenalty(penaltySunk, playerSunk);
  const isFirstShotFreeActive = DerivedState.isFirstShotFreeActive();
  // Nothing is saved until the table has reset (see saveProgress): if the game closes during the pause, the next
  // load replays this penalty in full instead (see chargeInterruptedShot)
  markShotInProgress({ penalty: true, free: isFirstShotFreeActive });
  UIState.isPenaltyPending = true;

  if (RuleState.isMontyHallActive && RuleState.montyHallTriggered) {
    addNotification("Monty Hall Problem has been reset.");
  }

  UIState.isTransitioning = true;
  AudioSys.lose();
  RuleState.bankedCurrency = 0;
  RuleState.stageBluesDestroyed = 0;

  // (Insurance: the slot card burns instead of the spare; the penalty itself still happens)
  let insured = !isFirstShotFreeActive && useInsuranceInsteadOfSpare();
  if (!isFirstShotFreeActive && !insured) {
    if (!RuleState.hasLostSpareThisRun) {
      RuleState.hasLostSpareThisRun = true;
    }
    RuleState.shotsRemaining--;
    UIState.spareShotsAnimStart = performance.now();
    triggerPenaltyPopups();
    RuleState.pendingSpareCause =
      penaltySunk && playerSunk ? "a scratch and a penalty ball" : penaltySunk ? "a penalty ball sunk" : "a scratch";
    onSpareShotLost(true);
  } else {
    RuleState.freeShotUsedThisStage = true;
  }

  if (!failReason) {
    if (penaltySunk && playerSunk) {
      failReason = "Scratch & Penalty! Resetting...";
    } else if (penaltySunk) {
      failReason = "Penalty! Resetting...";
    } else {
      failReason = "Scratch! Resetting...";
    }
  }

  if (isFirstShotFreeActive) {
    failReason += " (Free shot used)";
  }

  if (RuleState.shotsRemaining < 0) {
    failReason = "Out of spare shots! Game Over.";
    AudioSys.fadeOutMusic(2.5);
  }

  addNotification(failReason, "bad");
  triggerScreenShake(400);

  setTimeout(() => {
    UIState.isPenaltyPending = false;
    if (RuleState.shotsRemaining < 0) {
      RuleState.runEnded = true;
      RuleState.runWon = false;
      recordRunEnd(false);
      UIState.isTransitioning = false;
      UIState.isTableFrozen = true;
      engine.timing.timeScale = 0;
      clearShotInProgress();
      saveProgress(); // a run lost to a penalty is saved as lost (a reload doesn't bring the table back)
      renderUI();
    } else {
      tickActiveCards(false);
      resetStage();
      UIState.isTransitioning = false;
      spawnPendingMissBlues();
      // (the reset table is ready: its buttons come back now. Take and Ban used to stay as they were during the shot,
      // disabled, until a tap happened to redraw them.)
      renderUI();
    }
  }, 2500);

}

// A shot that sank a target ball: trivia and Monty Hall prizes, banked cash, the trick shot, then the table plays out
// and moves on (see resolveStageTransition)
function resolveWinningShot(winningPocket, altWinAchieved, redTrickShot, blueTrickShot, trickReasons = []) {
  UIState.isTransitioning = true;

  awardTriviaPick(winningPocket);
  resolveMontyHallPick(winningPocket);

  if (RuleState.bankedCurrency > 0) {
    addCash(RuleState.bankedCurrency);
    RuleState.bankedCurrency = 0;
  }

  PhysicsState.bluesDestroyedAtWin = RuleState.stageBluesDestroyed;
  if (RuleState.stageBluesDestroyed > 0) {
    RuleState.totalBluesSunk += RuleState.stageBluesDestroyed;
    if (
      RuleState.stageBluesDestroyed > GlobalStats.maxBluesDestroyedOneTable
    ) {
      GlobalStats.maxBluesDestroyedOneTable = RuleState.stageBluesDestroyed;
      saveGlobalStats();
    }
    RuleState.stageBluesDestroyed = 0;
  }

  if (altWinAchieved) RuleState.winType = "blue";
  else RuleState.winType = "red";
  // the table now plays out (see advanceWhenTableSettles): give it a fresh 10-second shot limit
  PhysicsState.shotFrames = 0;
  PlayLog.noteWin(RuleState.winType);
  if (!RuleState.isShopActive) savePendingWin();
  if (!RuleState.isShopActive) UIState.isPostWinPlayout = true;

  let trickShotAchieved = false;

  if (!RuleState.isShopActive) {
    RuleState.currentNoScratchStreak++;
    if (RuleState.currentNoScratchStreak > RuleState.longestNoScratchStreak) {
      RuleState.longestNoScratchStreak = RuleState.currentNoScratchStreak;
    }

    if (RuleState.currentStageShots === 1) {
      RuleState.currentHoleInOneStreak++;
      if (
        RuleState.currentHoleInOneStreak > RuleState.longestHoleInOneStreak
      ) {
        RuleState.longestHoleInOneStreak = RuleState.currentHoleInOneStreak;
      }
    } else {
      RuleState.currentHoleInOneStreak = 0;
    }

    trickShotAchieved =
      (RuleState.winType === "red" && redTrickShot) ||
      (RuleState.winType === "blue" && blueTrickShot);
  }

  if (trickShotAchieved && !RuleState.trickShotRewardedThisStage) {
    let rewardPos = winningPocket;
    if (!rewardPos && altWinAchieved) {
      let cueBall = PhysicsState.balls.find((b) =>
        RuleState.playerRoles.includes(b.label)
      );
      if (cueBall)
        rewardPos = { x: cueBall.position.x, y: cueBall.position.y };
    }
    if (!rewardPos) rewardPos = { x: WIDTH / 2, y: HEIGHT / 2 };

    RuleState.trickShotReasons = trickReasons || []; // (named under the HUD's trick badge: see TRICK SHOT NAMES)
    applyTrickShotRewards(rewardPos);
    spawnWinRingsForShot(winningPocket, altWinAchieved, true); // (the trick shot's bigger flood: see WIN RINGS)

    setTimeout(() => advanceWhenTableSettles(), 2500);
  } else {
    AudioSys.win();

    // (not when leaving the shop: its exit isn't a won table)
    if (!RuleState.isShopActive) spawnWinRingsForShot(winningPocket, altWinAchieved, false);

    PhysicsState.multiBallPocket = winningPocket;
    setTimeout(() => {
      awardMultiBallIfEarned();
      setTimeout(() => advanceWhenTableSettles(), 2000);
    }, 500);
  }
}

// Trivia: the pocket the target went into was the answer (see resolveWinningShot)
function awardTriviaPick(winningPocket) {
  if (RuleState.isTriviaActive && winningPocket) {
    let pTarget = PhysicsState.activePockets.find(
      (p) =>
        Math.abs(winningPocket.x - p.x) < 1 &&
        Math.abs(winningPocket.y - p.y) < 1
    );

    if (pTarget && pTarget.triviaAnswer !== undefined) {
      GlobalStats.triviaAttempts = (GlobalStats.triviaAttempts || 0) + 1;
      if (pTarget.isCorrect) {
        let mult = DerivedState.getIncomeMultiplier();
        let prize = BaseConfig.EVENT_PRIZE * mult;
        GlobalStats.triviaCorrect = (GlobalStats.triviaCorrect || 0) + 1;
        RuleState.triviaCorrectTotal =
          (RuleState.triviaCorrectTotal || 0) + 1;
        addCash(prize);
        spawnCurrencyFlyer(winningPocket.x, winningPocket.y, prize);
        setTimeout(() => {
          PlayLog.event("trivia", "ok");
          addNotification(`Correct! +$${prize}`, "money");
        }, 500);
      } else {
        RuleState.triviaWrongTotal = (RuleState.triviaWrongTotal || 0) + 1;
        setTimeout(
          () => {
            PlayLog.event("trivia", "no");
            addNotification(`Wrong! No prize.`, "bad");
          },
          500
        );
      }
      saveGlobalStats();
    }
  }
}

// Monty Hall: the pocket the target went into was the pick (see resolveWinningShot)
function resolveMontyHallPick(winningPocket) {
  if (RuleState.isMontyHallActive && winningPocket) {
    GlobalStats.montyAttempts++;
    let isWin = false;
    let how = RuleState.montyHallSwitched ? "(switched)" : ""; // (for the play log, read now: the logging is delayed)
    let pPrize = PhysicsState.activePockets.find((p) => p.isPrize);
    if (
      pPrize &&
      Math.abs(winningPocket.x - pPrize.x) < 1 &&
      Math.abs(winningPocket.y - pPrize.y) < 1
    ) {
      let mult = DerivedState.getIncomeMultiplier();
      let prize = BaseConfig.EVENT_PRIZE * mult;
      GlobalStats.montyCorrect++;
      isWin = true;
      addCash(prize);
      spawnCurrencyFlyer(winningPocket.x, winningPocket.y, prize);
      setTimeout(() => {
        PlayLog.event("monty", "ok" + how);
        addNotification(`Correct! +$${prize}`, "money");
      }, 500);
    } else {
      setTimeout(() => {
        PlayLog.event("monty", "no" + how);
        addNotification(`Wrong! No prize.`, "bad");
      }, 500);
    }

    if (RuleState.montyHallSwitched) {
      GlobalStats.montySwitches = (GlobalStats.montySwitches || 0) + 1;
      if (isWin) {
        GlobalStats.montySwitchWins = (GlobalStats.montySwitchWins || 0) + 1;
      }
    }

    saveGlobalStats();
  }
}

function debugForceWin() {
  PlayLog.markDev("force win");
  if (UIState.isTransitioning || RuleState.runEnded) return;
  UIState.isTransitioning = true;
  AudioSys.win();

  if (RuleState.bankedCurrency > 0) {
    addCash(RuleState.bankedCurrency);
    RuleState.bankedCurrency = 0;
  }

  if (RuleState.stageBluesDestroyed > 0) {
    RuleState.totalBluesSunk += RuleState.stageBluesDestroyed;
    if (RuleState.stageBluesDestroyed > GlobalStats.maxBluesDestroyedOneTable) {
      GlobalStats.maxBluesDestroyedOneTable = RuleState.stageBluesDestroyed;
      saveGlobalStats();
    }
    RuleState.stageBluesDestroyed = 0;
  }

  RuleState.currentNoScratchStreak++;
  if (RuleState.currentNoScratchStreak > RuleState.longestNoScratchStreak) {
    RuleState.longestNoScratchStreak = RuleState.currentNoScratchStreak;
  }

  let cueBall = PhysicsState.balls.find((b) =>
    RuleState.playerRoles.includes(b.label)
  );
  if (cueBall) spawnWinRings(cueBall.position, false, cueBall.customRadius); // (a forced win has no pocket)

  setTimeout(() => requestStageAdvancement(true), 2500);
}

function processPocketingAndWinLoss(props, events) {
  if (RuleState.runEnded) return;
  const wasTableOver = UIState.isTransitioning;

  const effectsResult = processPocketedBallEffects(events);
  applyWhiteResurrection(events);

  const winLossState = evaluateWinLossState(
    events,
    effectsResult.winningPocket,
    effectsResult.winningTargetBody,
    effectsResult.failReason
  );

  const trickShotResult = evaluateTrickShot(
    winLossState.targetSunk,
    winLossState.altWinAchieved,
    winLossState.winningTargetBody,
    winLossState.winningPocket
  );

  resolveStageTransition(winLossState, trickShotResult);

  // The pot has now been judged like any other (win, penalty, trick shot). Only if it won the table just now does
  // the 8 ball's reward come into it.
  const wonTableJustNow =
    !wasTableOver && UIState.isTransitioning && RuleState.winType !== null;
  if (wonTableJustNow) offerEightBallRewardIfWon(events);
}

// ---- THE 8 BALL (please read before changing anything about it)
// The 8 ball is an ordinary target ball, exactly like the red (or a blue ball with "blue balls are targets"). It has
// no rules of its own: sinking it wins the table, a scratch or a penalty ball in the same shot is a penalty, a "bad"
// pocket eating it is a penalty, Monty Hall intercepts it, multi-ball counts it, and trick shots judge it the same
// way. A table reset (penalty, Monty Hall switch) puts it back like any other ball.
// Its ONLY difference is a bonus: when it was sunk in the shot that won the table, the player picks a reward. The
// table is already won (over) when the reward menu opens. The menu just pauses the post-win playout while the player
// chooses, so nothing about the reward can change how the table or the winning shot was judged. A card picked as the
// reward joins the hand, but card effects only refresh once the playout has settled (see advanceWhenTableSettles).
// An 8 ball that rolls in after the table was already won (during the playout) gives nothing.
function offerEightBallRewardIfWon(events) {
  let ebEvent = events.find(
    (e) => e.body && e.body.configId === "eight_ball" && e.pocket && e.pocket.isSafe !== false
  );
  if (!ebEvent || RuleState.isShopActive) return;
  openEightBallReward(ebEvent.pocket);
}
function openEightBallReward(pocket) {
  let flyerPos = pocket || { x: WIDTH / 2, y: HEIGHT / 2 };
  UIState.isEightBallRewardOpen = true;
  savePendingWin(); // (notes that the reward is still owed, so a reload offers it again)
  engine.timing.timeScale = 0;
  UIState.isTableFrozen = true;

  const finish = () => {
    UIState.isEightBallRewardOpen = false;
    engine.timing.timeScale = 1;
    UIState.isTableFrozen = false;
    savePendingWin(); // (the reward is saved with the won table)
    renderUI();
  };

  openActionMenu("eight_ball", (outcome) => {
    PlayLog.event("8ball", outcome);
    if (outcome === "spare") {
      RuleState.shotsRemaining += 1;
      UIState.spareShotsAnimStart = performance.now();
      addNotification("Gained +1 spare shot");
      finish();
    } else if (outcome === "cash") {
      // (the same prize as trivia and Monty Hall, so the income multiplier counts here too)
      let prize = getEightBallCashPrize();
      addCash(prize);
      spawnCurrencyFlyer(flyerPos.x, flyerPos.y, prize);
      addNotification(`Gained +$${prize}`, "money");
      finish();
    } else if (outcome === "choose_mod") {
      openCardMenu("eight_ball_reward", finish, null, 3);
    } else if (outcome === "recharge") {
      openActionMenu("eight_ball_top_up", finish);
    } else if (outcome === "scrap") {
      UIState.cardsChangedAfterWin = true;
      openActionMenu("eight_ball_scrap", finish);
    }
  });
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  let l2 = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  if (l2 === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  let t = ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / l2;
  t = Math.max(0, Math.min(1, t));
  let projX = ax + t * (bx - ax);
  let projY = ay + t * (by - ay);
  return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

function isPointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  let d1 = (px - ax) * (by - ay) - (py - ay) * (bx - ax);
  let d2 = (px - bx) * (cy - by) - (py - by) * (cx - bx);
  let d3 = (px - cx) * (ay - cy) - (py - cy) * (ax - cx);
  let hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  let hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function doSegmentsIntersect(p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y) {
  let s1x = p1x - p0x;
  let s1y = p1y - p0y;
  let s2x = p3x - p2x;
  let s2y = p3y - p2y;
  let denom = -s2x * s1y + s1x * s2y;
  if (denom === 0) return false;
  let s = (-s1y * (p0x - p2x) + s1x * (p0y - p2y)) / denom;
  let t = (s2x * (p0y - p2y) - s2y * (p0x - p2x)) / denom;
  return s >= 0 && s <= 1 && t >= 0 && t <= 1;
}

// ---- ROPES: the clothesline (a red ball tied to a fixed point) and the tether (red tied to white). Each physics step
// a rope sweeps from where it was to where it is, and any ball it passes through is hit.
// Did the rope from (ax, ay) to (bx, by), which ran from (pax, pay) to (pbx, pby) a step ago, pass through this ball?
// (The clothesline's anchor doesn't move, so pax, pay are ax, ay and only the red end's sweep is checked.)
function ropeSweptThrough(other, ax, ay, bx, by, pax, pay, pbx, pby) {
  const x = other.position.x;
  const y = other.position.y;
  const tolerance = 3 * (PhysicsState.zoomScale || 1.0) * BaseConfig.CHUNK_SCALE;
  if (pointToSegmentDistSq(x, y, ax, ay, bx, by) <= tolerance * tolerance) return true;
  if (doSegmentsIntersect(ax, ay, bx, by, other.positionPrev.x, other.positionPrev.y, x, y)) return true;
  if (isPointInTriangle(x, y, pax, pay, pbx, pby, bx, by)) return true;
  const anchorMoved = pax !== ax || pay !== ay;
  return anchorMoved && isPointInTriangle(x, y, pax, pay, bx, by, ax, ay);
}
// A ball a rope passed through (once the table's first shot is taken): blue balls and mines are cut down, and a
// burning rope sets it alight
function hitByRope(other, ropeOnFire) {
  if (!RuleState.hasTakenFirstShotThisStage) return;
  if ((other.label === "blue" || other.label === "mine") && !other.toDestroy && !other.destroyByClothesline) {
    other.destroyByClothesline = true;
  }
  if (ropeOnFire && !other.isOnFire) {
    other.isOnFire = true;
    other.ignitionTime = simNow();
  }
}

function updateClotheslineMechanics() {
  let reds = PhysicsState.balls.filter(
    (b) => b.label === "red" && !RuleState.ghostRoles.includes(b.label)
  );
  if (reds.length === 0) return;
  const isLive = (b) => !RuleState.ghostRoles.includes(b.label);

  if (PhysicsState.isRedClothesline && PhysicsState.clotheslineAnchor) {
    let ax = PhysicsState.clotheslineAnchor.x;
    let ay = PhysicsState.clotheslineAnchor.y;
    for (let red of reds) {
      let bx = red.position.x;
      let by = red.position.y;
      PhysicsState.balls.forEach((other) => {
        if (other === red || !isLive(other)) return;
        if (ropeSweptThrough(other, ax, ay, bx, by, ax, ay, red.positionPrev.x, red.positionPrev.y)) {
          hitByRope(other, red.isOnFire);
        }
      });
    }
  }

  if (PhysicsState.isWhiteRedTether) {
    let whites = PhysicsState.balls.filter((b) => b.label === "white" && isLive(b));
    for (let white of whites) {
      for (let red of reds) {
        // (fire spreads along the tether: either end burning lights the other)
        if (white.isOnFire && !red.isOnFire) {
          red.isOnFire = true;
          red.ignitionTime = simNow();
        } else if (red.isOnFire && !white.isOnFire) {
          white.isOnFire = true;
          white.ignitionTime = simNow();
        }
        let lineOnFire = white.isOnFire || red.isOnFire;
        PhysicsState.balls.forEach((other) => {
          if (other === red || other === white || !isLive(other)) return;
          if (
            ropeSweptThrough(
              other,
              white.position.x,
              white.position.y,
              red.position.x,
              red.position.y,
              white.positionPrev.x,
              white.positionPrev.y,
              red.positionPrev.x,
              red.positionPrev.y
            )
          ) {
            hitByRope(other, lineOnFire);
          }
        });
      }
    }
  }
}

// Flames along a burning rope, from (ax, ay) to (bx, by): up to 3 a step, from the fire pool
function spawnFlamesAlongLine(ax, ay, bx, by) {
  let spawnCount = Math.min(3, Math.ceil(Math.hypot(bx - ax, by - ay) / 40));
  for (let k = 0; k < spawnCount; k++) {
    let t = Math.random();
    let pFlame = UIState.firePool.find((fp) => !fp.active);
    if (pFlame) {
      pFlame.active = true;
      pFlame.x = ax + (bx - ax) * t + (Math.random() - 0.5) * 6;
      pFlame.y = ay + (by - ay) * t + (Math.random() - 0.5) * 6;
      pFlame.vx = (Math.random() - 0.5) * 0.5;
      pFlame.vy = -Math.random() * 1.0 - 0.5;
      pFlame.life = 1.0;
      pFlame.scale = Math.random() * 0.4 + 0.4;
      pFlame.decay = 0.04 + Math.random() * 0.03;
    }
  }
}

function updateFireMechanics() {
  let isNoFireHazard = DerivedState.isHazardActive("no_fire");
  let now = simNow();

  if (isNoFireHazard) {
    PhysicsState.balls.forEach((b) => {
      if (b.isOnFire && b.ignitionTime && now - b.ignitionTime > 300) {
        b.isOnFire = false;
        b.ignitionTime = null;
      }
    });
    PhysicsState.walls.forEach((w) => {
      if (w.isOnFire) {
        if (!w.ignitionTime) w.ignitionTime = now;
        if (now - w.ignitionTime > 300) {
          w.isOnFire = false;
          w.ignitionTime = null;
        }
      }
    });
  }

  let anyBallOnFire = PhysicsState.balls.some((b) => b.isOnFire);
  let anyWallOnFire = PhysicsState.walls.some((w) => w.isOnFire);
  let hasScorchNodes = UIState.scorchNodes && UIState.scorchNodes.length > 0;

  if (!anyBallOnFire && !anyWallOnFire && !hasScorchNodes) return;

  // (bullets don't count towards the 15 burning balls: see BULLETS CATCH FIRE)
  let currentFireCount = PhysicsState.balls.filter((b) => b.isOnFire && !b.isWeaponBullet).length;

  if (
    currentFireCount < 15 &&
    !isNoFireHazard &&
    RuleState.hasTakenFirstShotThisStage
  ) {
    let unlitBalls = PhysicsState.balls.filter(
      (b) =>
        !b.isOnFire &&
        (!b.isStatic ||
          (RuleState.isTurretWhite && b.label === "white") ||
          b.isSquare) &&
        !b.isWeaponBullet &&
        !RuleState.ghostRoles.includes(b.label)
    );

    for (let b of unlitBalls) {
      for (let node of UIState.scorchNodes) {
        let dx = b.position.x - node.x;
        let dy = b.position.y - node.y;
        let distSq = dx * dx + dy * dy;
        let radSum = b.customRadius + node.radius;

        if (distSq < radSum * radSum) {
          b.isOnFire = true;
          b.ignitionTime = simNow();
          currentFireCount++;
          break;
        }
      }
      if (currentFireCount >= 15) break;
    }
  }
  // BULLETS CATCH FIRE: a bullet that passes over fire on the table catches fire like a ball does, and leaves a trail of
  // fire behind it like a burning ball (below). Not from the trail it lays itself under "Bullets leave fire trails" (see
  // leaveBulletFireTrails), and they don't set what they hit alight (see handleFireSpread).
  if (!isNoFireHazard && RuleState.hasTakenFirstShotThisStage && UIState.scorchNodes.length > 0) {
    PhysicsState.balls.forEach((b) => {
      if (!b.isWeaponBullet || b.isOnFire || b.toDestroy) return;
      let touching = UIState.scorchNodes.some((node) => {
        if (node.layingBullet === b.id) return false;
        let radSum = b.customRadius + node.radius;
        return (b.position.x - node.x) ** 2 + (b.position.y - node.y) ** 2 < radSum * radSum;
      });
      if (touching) {
        b.isOnFire = true;
        b.ignitionTime = simNow();
      }
    });
  }

  if (PhysicsState.isRedClothesline && PhysicsState.clotheslineAnchor) {
    let litReds = PhysicsState.balls.filter(
      (b) =>
        b.label === "red" &&
        b.isOnFire &&
        !RuleState.ghostRoles.includes(b.label)
    );
    let ax = PhysicsState.clotheslineAnchor.x;
    let ay = PhysicsState.clotheslineAnchor.y;
    litReds.forEach((red) => {
      let bx = red.position.x;
      let by = red.position.y;
      spawnFlamesAlongLine(ax, ay, bx, by);
    });
  }

  if (PhysicsState.isWhiteRedTether) {
    let reds = PhysicsState.balls.filter(
      (b) => b.label === "red" && !RuleState.ghostRoles.includes(b.label)
    );
    let whites = PhysicsState.balls.filter(
      (b) => b.label === "white" && !RuleState.ghostRoles.includes(b.label)
    );

    whites.forEach((white) => {
      reds.forEach((red) => {
        if (white.isOnFire || red.isOnFire) {
          let ax = white.position.x;
          let ay = white.position.y;
          let bx = red.position.x;
          let by = red.position.y;
          spawnFlamesAlongLine(ax, ay, bx, by);
        }
      });
    });
  }

  let fireBalls = PhysicsState.balls.filter((b) => b.isOnFire);
  fireBalls.forEach((ball) => {
    let speed = Math.hypot(ball.velocity.x, ball.velocity.y);

    let spawnCount = Math.min(2, Math.ceil(speed / 5));
    if (speed < 0.1) {
      spawnCount = Math.random() < 0.25 ? 1 : 0;
    }

    for (let k = 0; k < spawnCount; k++) {
      let interp = speed > 0.1 ? k / spawnCount : 0;
      let baseX = ball.position.x - ball.velocity.x * interp;
      let baseY = ball.position.y - ball.velocity.y * interp;

      let pFlame = UIState.firePool.find((fp) => !fp.active);
      if (pFlame) {
        pFlame.active = true;
        pFlame.x = baseX + (Math.random() - 0.5) * ball.customRadius * 0.8;
        pFlame.y = baseY + (Math.random() - 0.5) * ball.customRadius * 0.8;
        pFlame.vx = ball.velocity.x * 0.05 + (Math.random() - 0.5);
        pFlame.vy = ball.velocity.y * 0.05 - Math.random() * 1.0 - 0.5;
        pFlame.life = 1.0;
        pFlame.scale = (Math.random() * 0.4 + 0.4) * (ball.customRadius / 12);
        pFlame.decay = 0.05 + Math.random() * 0.03;
      }
    }

    ball.lastScorchPos = ball.lastScorchPos || { x: -999, y: -999 };

    let dx = ball.position.x - ball.lastScorchPos.x;
    let dy = ball.position.y - ball.lastScorchPos.y;
    let distSq = dx * dx + dy * dy;

    // (a burning bullet under "Bullets leave fire trails" already lays its own trail: no second one)
    if (speed > 0.5 && distSq > 400 && !(ball.isWeaponBullet && PhysicsState.isBulletFireTrails)) {
      addScorchNode({
        x: ball.position.x + (Math.random() - 0.5) * 2,
        y: ball.position.y + (Math.random() - 0.5) * 2,
        radius: ball.customRadius * (0.8 + Math.random() * 0.4) * 1.25,
        life: 1800
      });
      ball.lastScorchPos = { x: ball.position.x, y: ball.position.y };
    }
  });

  let fireWalls = PhysicsState.walls.filter((w) => w.isOnFire);
  fireWalls.forEach((wall) => {
    if (Math.random() < 0.35) {
      let pFlame = UIState.firePool.find((fp) => !fp.active);
      if (pFlame) {
        let minX = wall.bounds.min.x;
        let maxX = wall.bounds.max.x;
        let minY = wall.bounds.min.y;
        let maxY = wall.bounds.max.y;
        pFlame.active = true;
        pFlame.x = minX + Math.random() * (maxX - minX);
        pFlame.y = minY + Math.random() * (maxY - minY);
        pFlame.vx = (Math.random() - 0.5) * 0.5;
        pFlame.vy = -Math.random() * 1.0 - 0.5;
        pFlame.life = 1.0;
        pFlame.scale = Math.random() * 0.5 + 0.5;
        pFlame.decay = 0.04 + Math.random() * 0.03;
      }
    }
  });

  // FIRE ALWAYS BURNS TO THE END OF THE TABLE: no patch of fire burns down (they used to fade after about 30 seconds of
  // play). Only the "No more fire" hazard puts them out, quickly. The one limit is how many patches the table holds
  // (see addScorchNode). (A patch from an older save, part burned down, is brought back to full.)
  for (let i = UIState.scorchNodes.length - 1; i >= 0; i--) {
    let node = UIState.scorchNodes[i];

    if (isNoFireHazard) node.life -= 30;
    else node.life = Math.max(node.life, 1800);

    if (node.life <= 0) {
      UIState.scorchNodes.splice(i, 1);
      continue;
    }

    if (Math.random() < (node.flameRate || 0.015)) {
      let pTrail = UIState.firePool.find((fp) => !fp.active);
      if (pTrail) {
        pTrail.active = true;
        pTrail.x = node.x + (Math.random() - 0.5) * node.radius * 0.8;
        pTrail.y = node.y + (Math.random() - 0.5) * node.radius * 0.8;
        pTrail.vx = (Math.random() - 0.5) * 0.3;
        pTrail.vy = Math.random() * -0.5 - 0.2;
        pTrail.life = 0.6 + Math.random() * 0.3;
        pTrail.scale = (Math.random() * 0.3 + 0.2) * (node.radius / 10);
        pTrail.decay = 0.01 + Math.random() * 0.01;
      }
    }
  }
}

function evaluateShotCompletion() {
  let activePlayers = DerivedState.getActiveShooters();
  let validTargets = PhysicsState.balls.filter((b) =>
    RuleState.targetRoles.includes(b.label)
  );

  let canShoot = canTakeShot(activePlayers);
  let resting = isTableResting();

  if (!resting) {
    if (!UIState.wasTableMoving) {
      const lBtn = document.getElementById("lock-btn");
      const bBtn = document.getElementById("ban-btn");
      if (lBtn) lBtn.disabled = true;
      if (bBtn) bBtn.disabled = true;
    }

    UIState.wasTableMoving = true;

    if (UIState.isPointerDown) {
      PhysicsState.shotFrames = 0;
    } else {
      PhysicsState.shotFrames++;
    }

    if (PhysicsState.shotFrames > 600) {
      PhysicsState.balls.forEach((b) => {
        // Shot time limit: bullets still flying fizzle out instead of freezing (a frozen bullet would stay on the table)
        if (b.isWeaponBullet) {
          b.toDestroy = true;
          return;
        }
        if (!b.isSquare && !b.isStatic) {
          Body.setVelocity(b, { x: 0, y: 0 });
          Body.setAngularVelocity(b, 0);
        }
      });
    }
  } else if (UIState.wasTableMoving && resting) {
    UIState.wasTableMoving = false;
    PhysicsState.shotFrames = 0;
    // (the table is at rest: any ball still crawling stops dead, so nothing rolls on after the shot is judged, see
    // SLOW BALLS. None of them can reach a pocket, or the table wouldn't be at rest.)
    PhysicsState.balls.forEach((b) => {
      if (b.isStatic || b.isSquare || b.isWeaponBullet || !(b.speed > 0)) return;
      Body.setVelocity(b, { x: 0, y: 0 });
      Body.setAngularVelocity(b, 0);
    });

    if (PhysicsState.shotInFlight) {
      if (!RuleState.isShopActive) {
        const isFirstShotFreeActive = DerivedState.isFirstShotFreeActive();

        if (
          !UIState.isTransitioning &&
          PhysicsState.bluesPocketedThisShot === 0
        ) {
          if (!isFirstShotFreeActive && useInsuranceInsteadOfSpare()) {
            // (Insurance: the slot card burned instead of a spare)
          } else if (!isFirstShotFreeActive) {
            if (!RuleState.hasLostSpareThisRun) {
              RuleState.hasLostSpareThisRun = true;
            }
            RuleState.shotsRemaining--;
            UIState.spareShotsAnimStart = performance.now();
            AudioSys.spareLost();
            onSpareShotLost(false);
          } else {
            PlayLog.flag("free");
            addNotification("Free shot used!");
          }
        }

        if (isFirstShotFreeActive) {
          RuleState.freeShotUsedThisStage = true;
        }
      }

      // Locked pockets are only locked for the table's first shot: once it's over, they open (see the hazard). (A shot
      // that sank a penalty ball or scratched puts the table back to its start, and locks them again: see resetStage.)
      if (
        !RuleState.isShopActive &&
        !UIState.isPenaltyPending &&
        !UIState.isTransitioning && // (not on a won table)
        !PhysicsState.isTargetUnlocked &&
        DerivedState.isHazardActive("locked_pockets")
      ) {
        unlockLockedPockets();
        addNotification("The pockets are open");
      }

      PhysicsState.shotInFlight = false;
      RuleState.redIsCueConsumed = true;

      if (
        RuleState.playerRoles.includes("red") &&
        checkCardActive("red_is_cue")
      ) {
        RuleState.playerRoles = RuleState.playerRoles.filter(
          (r) => r !== "red"
        );
        if (!RuleState.playerRoles.includes("white")) {
          RuleState.playerRoles.push("white");
        }

        PhysicsState.balls.forEach((b) => {
          if (b.label === "red" || b.label === "white") {
            let appliedDensity = 0.001;
            if (!RuleState.playerRoles.includes(b.label)) {
              appliedDensity *= PhysicsState.ballDensityMultiplier;
            }
            Body.setDensity(b, appliedDensity);
            b.originalMass = b.mass;
          }
        });
      }

      PhysicsState.earthquakeTriggeredThisShot = false;
      PlayLog.endShot();

      saveProgress();
    }

    // (a won table waiting on its New Card decision is still transitioning, but anything that moved meanwhile disabled
    // Take and Ban as it started moving (above): now it's at rest they come back)
    if (!UIState.isTransitioning || UIState.pendingProgressionCallback) {
      renderUI();
    }
  }

  if (
    !RuleState.runEnded &&
    RuleState.shotsRemaining < 0 &&
    !UIState.isTransitioning
  ) {
    if (canShoot && validTargets.length > 0) {
      UIState.isTransitioning = true;
      AudioSys.lose();
      AudioSys.fadeOutMusic(2.5);
      addNotification("Out of spare shots! Game Over.", "bad");
      triggerScreenShake(400);

      setTimeout(() => {
        RuleState.runEnded = true;
        RuleState.runWon = false;
        recordRunEnd(false);
        UIState.isTransitioning = false;
        UIState.isTableFrozen = true;
        engine.timing.timeScale = 0;
        saveProgress();
        renderUI();
      }, 2500);
    }
  }
}

// ---- Adds cash to the bank (capped at the run's cash cap, $99: see getCashCap) and counts what was actually added
// towards the run's "cash earned" stat. Returns the amount added. (The stat used to count the full amount even when
// the cap cut it short.) Every way of gaining cash comes through here.
function addCash(amount) {
  let before = RuleState.blueCurrency;
  RuleState.blueCurrency = Math.min(getCashCap(), RuleState.blueCurrency + amount);
  let added = Math.max(0, RuleState.blueCurrency - before);
  RuleState.currencyEarnedThisRun += added;
  return added;
}
// The 8 ball's cash reward: the same prize as trivia and Monty Hall, income multiplier included
function getEightBallCashPrize() {
  return BaseConfig.EVENT_PRIZE * DerivedState.getIncomeMultiplier();
}
// Marked blue ball card: the marked ball's bonus, banked like blue-ball cash (paid when the table is won, lost on a
// penalty). Paid when the marked ball is destroyed, on top of the usual cash for a blue ball (see processBlueReward),
// or when it's sunk as a target ball, with "Blue balls also act as target balls" (see processPocketedBallEffects), on
// its own: sinking a blue ball pays nothing else. None under the "no blue money" hazard. The mark goes with the ball
// either way.
function payBlueBounty(body, x, y, how) {
  if (!body || !body.isBountyMarked) return;
  body.isBountyMarked = false;
  if (!RuleState.isBlueBountyActive || DerivedState.isHazardActive("no_blue_money")) return;
  let bounty = BaseConfig.BLUE_BOUNTY_REWARD * DerivedState.getIncomeMultiplier();
  RuleState.bankedCurrency = (RuleState.bankedCurrency || 0) + bounty;
  spawnCurrencyFlyer(x, y - 20, bounty);
  addNotification(`Marked blue ball ${how}: +$${bounty}`, "money");
}

function processBlueReward(x, y, strokeId = null, body = null) {
  PlayLog.noteKill(body);
  if (!DerivedState.isHazardActive("no_blue_money")) {
    let mult = DerivedState.getIncomeMultiplier();
    RuleState.bankedCurrency = (RuleState.bankedCurrency || 0) + mult;
    spawnCurrencyFlyer(x, y, mult);
  }
  payBlueBounty(body, x, y, "destroyed"); // (the marked ball's bonus, on top)
  if (PhysicsState.isBlueFireZones) leaveFireZone(x, y, body); // (Fire zones card)
  RuleState.stageBluesDestroyed = (RuleState.stageBluesDestroyed || 0) + 1;
  PhysicsState.bluesPocketedThisShot++;
  logBlueDestruction();

  triggerBlueDeathBullets(x, y, strokeId);
  queueChainLightning(x, y, strokeId, body);
}

// ================= New cards & hazards =================
// ---- Bans: a table is "in play" from the moment it's dealt until it's won (or the run ends). A ban then puts it
// back to its starting point; a ban after a win (or before the table is dealt) doesn't touch the table.
function isTableInPlay() {
  return (
    !RuleState.isShopActive &&
    !RuleState.runEnded &&
    !RuleState.winType &&
    !UIState.isPostWinPlayout &&
    !UIState.pendingProgressionCallback &&
    !!RuleState.startDeal &&
    RuleState.startDealStage === RuleState.currentStage
  );
}
// ---- "Are you sure?" (the #ban-confirm box, which any question can use: its words are set each time it opens)
function showConfirmBox(words, onYes) {
  const box = document.getElementById("ban-confirm");
  if (!box) {
    onYes();
    return;
  }
  document.getElementById("ban-confirm-title").textContent = words.title;
  document.getElementById("ban-confirm-body").textContent = words.body;
  document.getElementById("ban-confirm-yes").textContent = words.yes;
  document.getElementById("ban-confirm-cancel").textContent = words.cancel || "Cancel";
  const close = () => (box.style.display = "none");
  document.getElementById("ban-confirm-yes").onclick = () => {
    close();
    onYes();
  };
  document.getElementById("ban-confirm-cancel").onclick = () => {
    close();
    AudioSys.buttonPress();
  };
  box.style.display = "flex";
}
// Before a ban that resets the table
function showBanConfirm(onYes) {
  showConfirmBox(
    {
      title: "Are you sure?",
      body: "Banning this card will reset the table back to its starting point. Cash banked on this table will be lost.",
      yes: "Ban & reset"
    },
    onYes
  );
}
// ---- Keep the stored deal in step when the starting layout changes before play (Reshuffle) or the cue ball is
// placed (Ball in hand: only the cue moves)
function syncStartDealToTable(onlyIds) {
  let d = RuleState.startDeal;
  if (!d || RuleState.startDealStage !== RuleState.currentStage) return;
  let pos = {};
  PhysicsState.balls.forEach((b) => {
    if (b.configId && (!onlyIds || onlyIds.includes(b.configId))) {
      pos[b.configId] = { x: b.position.x * (d.w / WIDTH), y: b.position.y * (d.h / HEIGHT) };
    }
  });
  [d.base, d.afterHalf].forEach((list) =>
    list.forEach((c) => {
      let p = pos[c.id || c.configId];
      if (p) {
        c.x = p.x;
        c.y = p.y;
      }
    })
  );
  // (and the doubled blues' clones, which a reshuffle moves too: see DOUBLED BLUES)
  if (d.clones) {
    Object.keys(d.clones).forEach((id) => {
      if (pos[id]) d.clones[id] = pos[id];
    });
  }
}
// ---- A ban re-deals the table's starting point with the cards (and hazard) still held: the stored deal is placed
// again, so squares, sizes, merged blues, starting fire, doubled blues and mines all follow the current cards. It
// keeps what every reset keeps: blues added by "Every miss adds a blue", the Ball in hand spot (already in the stored
// deal) and the Blue Bounty mark. The 8 ball is dealt again like the red: it's an ordinary target ball, and a table
// still in play has never had it pocketed for a win (see "THE 8 BALL"). A different table size (Larger table
// banned) puts the balls at the same relative spots.
function redealAfterBan() {
  let d = RuleState.startDeal;
  let snap = PhysicsState.initialTableSnapshot || [];
  let config = JSON.parse(JSON.stringify(PhysicsState.isHalfBlues ? d.afterHalf : d.base));
  if (!RuleState.isTableMines) config = config.filter((c) => c.label !== "mine");
  let sx = WIDTH / (d.w || WIDTH);
  let sy = HEIGHT / (d.h || HEIGHT);
  config.forEach((c) => {
    c.x *= sx;
    c.y *= sy;
  });
  let marked = snap.find((c) => c.isBountyMarked);
  // (the doubled blues' clones go back on their spots, at the same relative place: see DOUBLED BLUES)
  let clonePlaces = {};
  Object.entries(d.clones || {}).forEach(([id, p]) => (clonePlaces[id] = { x: p.x * sx, y: p.y * sy }));
  instantiateTable(config, false, { clonePlaces: clonePlaces });
  convertBluesToHoles(); // (a re-deal makes them again, or clears them if the card was banned: see BLUE HOLES)
  snap
    .filter((c) => typeof c.configId === "string" && c.configId.startsWith("blue_miss_"))
    .forEach((c) => {
      let baseClass = Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset));
      let b = createEntity(c.x * sx, c.y * sy, "blue", c.color || THEME.blue, baseClass, squareAngleFor(c.configId));
      b.configId = c.configId;
      b.compositionCount = 1;
      PhysicsState.balls.push(b);
      Composite.add(engine.world, b);
    });
  syncBallSizesToCards();
  separateOverlappingBalls();
  if (RuleState.isBlueBountyActive) {
    let b = marked && PhysicsState.balls.find((x) => x.configId === marked.configId);
    if (b) {
      PhysicsState.balls.forEach((x) => (x.isBountyMarked = false));
      b.isBountyMarked = true;
    } else {
      markBountyBlue();
    }
  }
  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
}
// ---- Locked pockets: the physical plug over a locked pocket
// ---- Final tier: each table draws two of the run's hazards (from the fixed list in RuleState.rolledHazards). Seeded by
// the table number, so the preview card can show the next table's hazards ahead of time, and a ban doesn't change
// which slots a table gets. pickAssortedHazardSlots names every slot, banned ones too (for "(banned)" on screen);
// pickAssortedHazards is what actually applies, with banned slots left empty.
// (Endless: the list is per lap. A lap's hazards start at RuleState.lapHazardStart in the run's list, so its final tier
// draws from that lap's three, and a hazard from an earlier lap can be rolled again once the run has had them all.)
function noteRolledHazard(id) {
  if (!RuleState.rolledHazards) RuleState.rolledHazards = getRolledHazardList();
  if (!getRolledHazardList().includes(id)) RuleState.rolledHazards.push(id);
}
function getRolledHazardList() {
  let list = RuleState.rolledHazards || [...RuleState.runHazards, ...RuleState.bannedHazards];
  if (isEndlessRun()) list = list.slice(RuleState.lapHazardStart || 0);
  return list.filter((h, i) => h && list.indexOf(h) === i);
}
function pickAssortedHazardSlots(stage) {
  let slots = [...getRolledHazardList()];
  let localRandom = createPRNG(RuleState.runSeed + stage * 1234);
  for (let i = slots.length - 1; i > 0; i--) {
    let j = Math.floor(localRandom() * (i + 1));
    [slots[i], slots[j]] = [slots[j], slots[i]];
  }
  return [slots[0] || null, slots[1] || null];
}
function pickAssortedHazards(stage) {
  return pickAssortedHazardSlots(stage).map((h) => (h && !RuleState.bannedHazards.includes(h) ? h : null));
}
function hazardTitleWithBan(id) {
  return hazardTitle(id) + (RuleState.bannedHazards.includes(id) ? " (banned)" : "");
}
// ---- The hazards on this table: one per tier in tiers 2-4, two in the final tier (each slot may be empty)
// ---- THE TABLE'S HAZARDS: RuleState.tableHazards is the table's hazard slots, in order, each a hazard's id or null (an
// empty slot: no hazard, or one banned on this table). A table has TABLE_HAZARD_SLOTS of them (Classic and Vault Mode
// use the first until their final tier, then both); a mode with more hazards at once can fill more. Everything reads
// them through getRolledHazards (or getActiveHazards, which applies the shuffle card and the Sponge) and changes them
// through the three setters below. (Until v36 they were two fields, currentTableHazard and currentTableHazard2, saved
// under two keys: a save from then still loads, see loadTableHazards.)
function padTableHazards(list) {
  const slots = (Array.isArray(list) ? list : []).map((h) => h || null);
  while (slots.length < TABLE_HAZARD_SLOTS) slots.push(null);
  return slots;
}
// The table's hazard slots (a copy): at least TABLE_HAZARD_SLOTS, empty ones null
function getRolledHazards() {
  return padTableHazards(RuleState.tableHazards);
}
function setTableHazards(list) {
  RuleState.tableHazards = padTableHazards(list);
}
function setTableHazardSlot(i, id) {
  const slots = getRolledHazards();
  while (slots.length <= i) slots.push(null);
  slots[i] = id || null;
  RuleState.tableHazards = slots;
}
function clearTableHazards() {
  RuleState.tableHazards = padTableHazards([]);
}
// The saved slots (while RuleState is first built): the list, or a save from before v36's two keys
function loadTableHazards() {
  const saved = SaveStore.get("billiards_table_hazards");
  if (saved) {
    try {
      const list = JSON.parse(saved);
      if (Array.isArray(list)) return padTableHazards(list);
    } catch (err) {}
  }
  return padTableHazards([SaveStore.get("billiards_cur_hazard") || null, SaveStore.get("billiards_cur_hazard2") || null]);
}
// ---- "Hazard will be ignored or shuffled": each of this table's hazards is separately ignored (half the time) or
// swapped for another hazard. Seeded per table and worked out once per table, so a ban can empty a slot for good.
function getHazardShuffle() {
  let c = RuleState.hazardShuffle;
  let rolled = getRolledHazards();
  // (kept for the table, and for the hazards it was worked out from: a table's hazards can change after it's first
  // asked, e.g. Endless's Tier 1 hazards, given by the lap screen's option after the screen has shown the table, v50)
  let key = rolled.join(",");
  if (c && c.stage === RuleState.currentStage && c.seed === RuleState.runSeed && (c.key === undefined || c.key === key))
    return c.picks;
  let localRandom = createPRNG(RuleState.runSeed + RuleState.currentStage * 7777);
  let last = getLastHazards();
  let picks = rolled.map(() => null); // (one per slot)
  rolled.forEach((h, i) => {
    if (!h) return;
    if (localRandom() < 0.5) return;
    let available = HazardLibrary.map((x) => x.id).filter(
      (id) =>
        !rolled.includes(id) &&
        !last.includes(id) &&
        !RuleState.bannedHazards.includes(id) &&
        !picks.includes(id)
    );
    picks[i] = available.length ? available[Math.floor(localRandom() * available.length)] : null;
  });
  RuleState.hazardShuffle = { stage: RuleState.currentStage, seed: RuleState.runSeed, key, picks: picks };
  return picks;
}
// ---- The hazards in effect right now (after the shuffle card, if it's in play). None in the shop: it still holds the
// last tier's hazard in memory, which used to count as active there (e.g. the no-fire hazard's rain fell in the shop).
function getActiveHazards() {
  if (RuleState.isShopActive) return [];
  let hazards = (RuleState.isHazardShuffled ? getHazardShuffle() : getRolledHazards()).filter(Boolean);
  let soaked = getSpongeSoakedHazard(hazards); // (The Sponge has soaked up one of this table's hazards)
  return soaked ? hazards.filter((h) => h !== soaked) : hazards;
}
// ---- The hazards that were in effect on the previous table
function getLastHazards() {
  if (Array.isArray(RuleState.lastActiveHazardIds)) return RuleState.lastActiveHazardIds;
  return RuleState.lastActiveHazardId ? [RuleState.lastActiveHazardId] : [];
}
function hazardTitle(id) {
  let d = HazardLibrary.find((h) => h.id === id);
  return d ? d.title : id;
}
// ---- Fire carried over (see FIRE CARRIES OVER): carried scorch marks remember the size of the table they were made on. If the next
// table is a different size ("Table is larger" comes and goes), they move to the same relative spot on the new table
// (the marks keep their size, since balls are the same size on both) and stay inside the cushions.
function fitScorchNodesToTable(nodes) {
  const cushion = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;
  return (nodes || []).map((n) => {
    let fromW = n.tableW || WIDTH;
    let fromH = n.tableH || HEIGHT;
    let r = n.radius || 0;
    let x = n.x * (WIDTH / fromW);
    let y = n.y * (HEIGHT / fromH);
    x = Math.max(cushion + r * 0.5, Math.min(WIDTH - cushion - r * 0.5, x));
    y = Math.max(cushion + r * 0.5, Math.min(HEIGHT - cushion - r * 0.5, y));
    return { ...n, x: x, y: y, tableW: WIDTH, tableH: HEIGHT };
  });
}
// ---- A won table's rewards are credited at the win. Save then, marked "won, waiting to move on", so closing the game
// during the post-win playout keeps the win: the next load moves straight on instead of replaying the table.
function savePendingWin() {
  try {
    // (saved several times while a won table plays out: notes already on the record for this table are kept)
    let earlier = readPendingWin();
    let sameTable = !!(earlier && earlier.stage === RuleState.currentStage);
    localStorage.setItem(
      "billiards_pending_win",
      JSON.stringify({
        stage: RuleState.currentStage,
        banked: RuleState.bankedCurrency || 0,
        winType: RuleState.winType || "red",
        eightBallRewardOwed: !!UIState.isEightBallRewardOpen, // (offered again if the game closed during the menu)
        cardsChanged: !!UIState.cardsChangedAfterWin,
        logged: sameTable && !!earlier.logged,
        skipped: sameTable && !!earlier.skipped
      })
    );
    clearShotInProgress(); // the shot that won is over as far as reloading goes: the win covers it
    saveProgress(true);
  } catch (err) {}
}
// The won-table record is kept until the next table has been set up and saved (see setupStagePhase2), not just until
// the game starts moving on. Clearing it any earlier left a gap (the next table's setup screen) where a reload went
// back to the won table, before the winning shot, with that win's rewards already paid: it could be won again.
function clearPendingWin() {
  try {
    localStorage.removeItem("billiards_pending_win");
  } catch (err) {}
}
// processStageAdvancement can run twice for the same won table (once, then again after a reload at the next table's
// setup screen). These make sure the table's play log entry is only written the first time.
function readPendingWin() {
  try {
    return JSON.parse(localStorage.getItem("billiards_pending_win") || "null");
  } catch (err) {
    return null;
  }
}
function isPendingWinLogged() {
  let pending = readPendingWin();
  return !!(pending && pending.stage === RuleState.currentStage && pending.logged);
}
function markPendingWinLogged() {
  let pending = readPendingWin();
  if (!pending || pending.stage !== RuleState.currentStage) return;
  try {
    pending.logged = true;
    localStorage.setItem("billiards_pending_win", JSON.stringify(pending));
  } catch (err) {}
}
// ---- The decision on a won table's New Card (in the "Skip this card?" box) is saved as soon as it's made: after a
// reload the game moves on with that same decision instead of asking again (otherwise a player could see the next
// table's card, reload and decide differently). Take, Ban and Stash save the won table again; Skip is noted on it.
function saveWonTableDecision() {
  if (RuleState.winType !== null && UIState.isTransitioning && !RuleState.isShopActive) savePendingWin();
}
function markPendingWinSkipped() {
  let pending = readPendingWin();
  if (!pending || pending.stage !== RuleState.currentStage) return;
  try {
    pending.skipped = true;
    localStorage.setItem("billiards_pending_win", JSON.stringify(pending));
  } catch (err) {}
}
// ---- LEAVING THE SHOP: like a won table, leaving the shop isn't saved until the next table has been set up and saved
// (setupStagePhase2). In between come the tier screen, which shows the coming tier's hazard and rewards, and the table
// setup box. Reopening the game there used to go back into the shop with that hazard already seen: a free look at it
// before shopping (what the hazard preview card is for), and the visit was logged twice. So the exit is noted as it
// happens, and reopening the game with it noted leaves the shop again from the save made in the shop: the tier's spare
// shots are added once, and everything rolled after it (all seeded, see getStableRandom) comes out the same.
const PENDING_SHOP_EXIT_KEY = "billiards_pending_shop_exit";
function savePendingShopExit() {
  try {
    localStorage.setItem(PENDING_SHOP_EXIT_KEY, JSON.stringify({ stage: RuleState.currentStage, seed: RuleState.runSeed }));
  } catch (err) {}
}
function clearPendingShopExit() {
  try {
    localStorage.removeItem(PENDING_SHOP_EXIT_KEY);
  } catch (err) {}
}
function resumeShopExit() {
  let pending = null;
  try {
    pending = JSON.parse(localStorage.getItem(PENDING_SHOP_EXIT_KEY) || "null");
  } catch (err) {}
  // (only on opening the game into the shop that was left: while moving on normally the shop is already closed here)
  if (
    !pending ||
    !RuleState.isShopActive ||
    RuleState.runEnded ||
    pending.stage !== RuleState.currentStage ||
    pending.seed !== RuleState.runSeed
  ) {
    return false;
  }
  CardState.isRestored = false; // (the shop's saved table is done with: the next table is set up fresh)
  UIState.isTransitioning = true;
  applyCardEffects(); // (the shop's look under the tier screen, as when it was left)
  buildTableGeometry();
  processStageAdvancement(); // leaves the shop again: its spare shots, then the tier screen
  return true;
}

// ---- A shot cut short by closing the game counts as a missed shot. The game saves when the balls stop, so without
// this a reload mid-shot (or during a penalty's pause) brought back the table from before the shot with the spare
// shot still there: any bad shot could be undone by reloading. The marker is written when a shot is taken and
// cleared by the next save made with no shot in flight (see saveProgress), or by a win (savePendingWin).
// A penalty (scratch, wrong ball sunk...) updates the marker to say so: its 2.5-second pause before the table resets
// isn't saved either (see UIState.isPenaltyPending), so a reload then replays the penalty in full instead.
function markShotInProgress(details = {}) {
  if (RuleState.isShopActive) return; // shop shots never cost a spare shot
  try {
    localStorage.setItem(
      "billiards_shot_in_progress",
      JSON.stringify({
        stage: RuleState.currentStage,
        free: DerivedState.isFirstShotFreeActive(),
        ...details
      })
    );
  } catch (err) {}
}
function clearShotInProgress() {
  try {
    localStorage.removeItem("billiards_shot_in_progress");
  } catch (err) {}
}
// Called once a saved table has been rebuilt on load: if a shot was cut short, charge it like a missed shot
function chargeInterruptedShot() {
  let marker = null;
  try {
    marker = JSON.parse(localStorage.getItem("billiards_shot_in_progress") || "null");
  } catch (err) {}
  clearShotInProgress();
  if (
    !marker ||
    marker.stage !== RuleState.currentStage ||
    RuleState.isShopActive ||
    RuleState.runEnded
  )
    return;
  RuleState.hasTakenFirstShotThisStage = true;
  RuleState.currentStageShots = (RuleState.currentStageShots || 0) + 1;
  PlayLog.flag("interrupted");
  if (marker.penalty) {
    // The shot had already given a penalty: finish it the way the penalty would have (see resolveStageTransition)
    if (marker.free) {
      RuleState.freeShotUsedThisStage = true;
    } else if (!useInsuranceInsteadOfSpare()) {
      RuleState.hasLostSpareThisRun = true;
      RuleState.shotsRemaining--;
      UIState.spareShotsAnimStart = performance.now();
      RuleState.pendingSpareCause = "a penalty (the game closed during it)";
      onSpareShotLost(true);
    }
    if (RuleState.shotsRemaining < 0) {
      addNotification("Out of spare shots! Game Over.", "bad");
      RuleState.runEnded = true;
      RuleState.runWon = false;
      recordRunEnd(false);
      UIState.isTableFrozen = true;
      engine.timing.timeScale = 0;
      saveProgress();
      renderUI();
      return;
    }
    addNotification("The game closed during a penalty, so the table has been reset.", "bad");
    tickActiveCards(false);
    resetStage(); // (saves)
    spawnPendingMissBlues();
    return;
  }
  if (marker.free) {
    RuleState.freeShotUsedThisStage = true;
    addNotification("Your last shot was cut off when the game closed. It used your free shot.");
  } else if (useInsuranceInsteadOfSpare()) {
    addNotification("Your last shot was cut off when the game closed, so it counted as a miss.", "bad");
  } else {
    RuleState.hasLostSpareThisRun = true;
    RuleState.shotsRemaining--;
    UIState.spareShotsAnimStart = performance.now();
    RuleState.pendingSpareCause = "a shot cut off when the game closed";
    onSpareShotLost(false);
    addNotification("Your last shot was cut off when the game closed, so it counted as a miss.", "bad");
  }
  PlayLog.endShot(); // (the cut-off shot's log line ends here, flagged "interrupted", not with the next shot)
  saveProgress();
}
function resumePendingWin() {
  let pending = null;
  try {
    pending = JSON.parse(localStorage.getItem("billiards_pending_win") || "null");
  } catch (err) {}
  if (!pending || pending.stage !== RuleState.currentStage || RuleState.isShopActive || RuleState.runEnded) {
    return false;
  }
  RuleState.bankedCurrency = pending.banked || 0;
  RuleState.winType = pending.winType || "red";
  // The saved table has been dealt with (it was won), so the next table must be set up fresh: dealt a new card,
  // given its hazard, laid out and shown its setup menu. Left on, the restore flag made the next table rebuild the
  // won table's old balls and pockets instead (or put them in the shop), with no new card or hazard roll.
  CardState.isRestored = false;
  UIState.isTransitioning = true;
  UIState.cardsChangedAfterWin = !!pending.cardsChanged;
  UIState.newCardSkippedBeforeReload = !!pending.skipped;
  // The won table's fire, as last saved (every save during the playout keeps it, see savePendingWin), so moving on
  // carries it over as it would have without the reload (see FIRE CARRIES OVER). It used to be lost: the table isn't
  // rebuilt here, and its fire was only put back when a table was.
  UIState.scorchNodes = safeParse("billiards_scorch_nodes", []);
  // Card effects aren't part of the save (they're set whenever cards are applied), so apply them now: moving on uses
  // them exactly as it would have without the reload (e.g. Interest pays out, next-card filters shape the draw)
  applyCardEffects();
  UIState.isTransitioning = true; // (applying card effects doesn't end the won table)
  addNotification(`Table ${pending.stage} won! Moving on...`);
  // The game closed while the 8 ball's reward was being chosen: offer it again (the table was won, so it's owed)
  if (pending.eightBallRewardOwed) setTimeout(() => openEightBallReward(null), 400);
  setTimeout(() => advanceWhenTableSettles(), 800);
  return true;
}
// ---- Multi-Ball trick shot: more than one target ball pocketed in the winning shot, including ones that roll in
// during the post-win playout. Checked shortly after the win and again when the playout settles (never twice).
function awardMultiBallIfEarned() {
  if (
    RuleState.isShopActive ||
    !(PhysicsState.targetsSunkThisShot > 1) ||
    RuleState.trickShotRewardedThisStage ||
    RuleState.winType !== "red"
  )
    return;
  PhysicsState.impactLog.push({
    id: Date.now() + Math.random(),
    bodyA: null,
    bodyB: null,
    isAWall: false,
    isBWall: false,
    type: "multiball",
    isRelevant: true,
    alpha: 0
  });
  let winningPocket = PhysicsState.multiBallPocket;
  RuleState.trickShotReasons = ["Multi"]; // (see TRICK SHOT NAMES)
  applyTrickShotRewards(winningPocket || { x: WIDTH / 2, y: HEIGHT / 2 });
  if (winningPocket) spawnWinRings(winningPocket, true); // (a second, trick-shot flood, chasing the win's own)
}
// ---- Earthquake walls: the walls glow while the card is in play (it triggers on every bounce, see WALL CARDS)
function isEarthquakeReady() {
  return !!PhysicsState.isEarthquakeWalls;
}
// ---- Impact brake card: a quick soft flash on the cue ball the moment it hits a ball and starts braking
function spawnBrakeFlash(b) {
  if (!UIState.brakeFlashes) UIState.brakeFlashes = [];
  UIState.brakeFlashes.push({ body: b, t0: performance.now() });
}
function drawBrakeFlashes() {
  if (!UIState.brakeFlashes || UIState.brakeFlashes.length === 0) return;
  const DURATION = 260;
  let now = performance.now();
  UIState.brakeFlashes = UIState.brakeFlashes.filter((f) => now - f.t0 < DURATION);
  UIState.brakeFlashes.forEach((f) => {
    let k = 1 - (now - f.t0) / DURATION;
    let x = f.body.position.x;
    let y = f.body.position.y;
    let r = (f.body.customRadius || 15) * 2.2;
    // (flat: a white disc and a thin black ring, fading)
    ctx.save();
    ctx.fillStyle = withAlpha(THEME.white, 0.7 * k);
    ctx.strokeStyle = withAlpha(THEME.ink, 0.4 * k);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  });
}
// ---- Every lightning bolt leaves a faint dark footprint on the felt, so you can see the patterns it made pile up.
// Footprints last for the whole table (cleared when a new table loads or the table resets); the newest 200 are kept.
const LIGHTNING_FOOTPRINT_LIMIT = 200;
function leaveLightningFootprint(points, forks) {
  if (!points || points.length < 2) return;
  if (!UIState.lightningScorches) UIState.lightningScorches = [];
  UIState.lightningScorches.push({ points: points, forks: forks || [] });
  if (UIState.lightningScorches.length > LIGHTNING_FOOTPRINT_LIMIT) {
    UIState.lightningScorches = UIState.lightningScorches.slice(-LIGHTNING_FOOTPRINT_LIMIT);
  }
}
// ---- Ball-size cards (bigger / smaller balls) set the size balls are built with. If one comes or goes in the middle
// of a table (banned, scrapped, replaced...), the balls already on the table change size to match. Balls that grow
// are nudged apart so none end up overlapping.
function syncBallSizesToCards() {
  if (PhysicsState.tableSizeOffset === undefined || UIState.isTransitioning) return;
  let oldBase = Math.max(1, Math.min(4, 2 + PhysicsState.tableSizeOffset));
  let newBase = Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset));
  PhysicsState.tableSizeOffset = RuleState.globalSizeClassOffset;
  let shift = newBase - oldBase;
  if (shift === 0) return;
  let grew = false;
  PhysicsState.balls.forEach((b) => {
    if (b.isWeaponBullet || b.isSquare || b.isStatic || b.label === "mine" || !b.sizeClass) return;
    let newClass = Math.max(1, Math.min(4, b.sizeClass + shift));
    if (newClass === b.sizeClass) return;
    let newRadius = getRadiusForClass(newClass);
    let factor = newRadius / b.customRadius;
    Body.scale(b, factor, factor);
    // Body.scale recalculates inertia, so turn spin back off
    Body.setInertia(b, Infinity);
    b.customRadius = newRadius;
    b.sizeClass = newClass;
    if (factor > 1) grew = true;
  });
  if (grew) separateOverlappingBalls();
}
function separateOverlappingBalls() {
  const cushion = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;
  let movable = PhysicsState.balls.filter((b) => !b.isWeaponBullet && !b.isStatic && !b.isSquare);
  let solid = PhysicsState.balls.filter((b) => !b.isWeaponBullet && (b.isStatic || b.isSquare) && b.customRadius);
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < movable.length; i++) {
      let a = movable[i];
      for (let j = i + 1; j < movable.length + solid.length; j++) {
        let o = j < movable.length ? movable[j] : solid[j - movable.length];
        let dx = o.position.x - a.position.x;
        let dy = o.position.y - a.position.y;
        let dist = Math.hypot(dx, dy) || 0.01;
        let overlap = a.customRadius + o.customRadius + 0.5 - dist;
        if (overlap <= 0) continue;
        let nx = dx / dist;
        let ny = dy / dist;
        let share = j < movable.length ? 0.5 : 1;
        Body.setPosition(a, { x: a.position.x - nx * overlap * share, y: a.position.y - ny * overlap * share });
        if (j < movable.length) Body.setPosition(o, { x: o.position.x + nx * overlap * 0.5, y: o.position.y + ny * overlap * 0.5 });
        moved = true;
      }
    }
    // keep everything inside the cushions
    movable.forEach((b) => {
      let r = b.customRadius;
      let x = Math.max(cushion + r, Math.min(WIDTH - cushion - r, b.position.x));
      let y = Math.max(cushion + r, Math.min(HEIGHT - cushion - r, b.position.y));
      if (x !== b.position.x || y !== b.position.y) Body.setPosition(b, { x, y });
    });
    if (!moved) break;
  }
}
// ---- After a table is won, the physics keep playing out: bullets keep bouncing, fires keep burning, missiles land.
// Nothing that happens now can cost you the table (penalties, scratches and lost spare shots are all ignored once a
// table is won), but cash earned now still counts. The next table loads once everything has settled.
function isTableSettledAfterWin() {
  return (
    isTableResting() &&
    !(PhysicsState.missiles && PhysicsState.missiles.length > 0) &&
    !(PhysicsState.pocketMissileQueue && PhysicsState.pocketMissileQueue.length > 0)
  );
}
// Cash banked after the winning shot (blue balls destroyed, wall hits...) is paid out before the next table loads
function payOutPostWinCash() {
  if (RuleState.bankedCurrency > 0) {
    let cash = RuleState.bankedCurrency;
    addCash(cash);
    RuleState.bankedCurrency = 0;
    UIState.currencyAnimStart = performance.now();
  }
  if (RuleState.stageBluesDestroyed > 0) {
    RuleState.totalBluesSunk += RuleState.stageBluesDestroyed;
    let tableTotal =
      (PhysicsState.bluesDestroyedAtWin || 0) + RuleState.stageBluesDestroyed;
    if (tableTotal > GlobalStats.maxBluesDestroyedOneTable) {
      GlobalStats.maxBluesDestroyedOneTable = tableTotal;
      saveGlobalStats();
    }
    RuleState.stageBluesDestroyed = 0;
  }
}
// Waits (checking a few times a second) until the won table has settled, then pays out any cash earned after the win
// and moves on to the next table (asking about the new card first, if it can still be taken or banned).
// If WIN_SETTLE_MAX_MS passes first, everything still going is stopped (forceSettleTable) and it waits the moment
// the physics need to catch up. Moving on while the table was still moving used to skip the new card without asking,
// since its buttons only work on a table at rest; with the "skipped cards are removed" hazard, it was lost for good.
// Time with the game in the background doesn't count towards the limit: the physics are paused then, so nothing
// can settle (switching apps during the playout used to run the clock out).
function advanceWhenTableSettles(deadline, lastCheck, timesForced = 0) {
  let now = performance.now();
  if (deadline === undefined) {
    deadline = now + BaseConfig.WIN_SETTLE_MAX_MS;
  } else if ((document.hidden || UIState.isTableFrozen) && lastCheck !== undefined) {
    // (nor does time with the table paused, e.g. while the 8 ball's reward is being chosen)
    deadline += now - lastCheck;
    if (!document.hidden) PlayLog.notePause(now - lastCheck); // (nor in the play log's playout and shot times)
  }
  // The 8 ball's reward has to be chosen before moving on
  if (UIState.isEightBallRewardOpen) {
    setTimeout(() => advanceWhenTableSettles(deadline, now, timesForced), 150);
    return;
  }
  // (the shot's own bookkeeping, done by evaluateShotCompletion once the table rests, has to have run too)
  let settled = isTableSettledAfterWin() && !PhysicsState.shotInFlight;
  if (!settled && timesForced < 3) {
    if (now >= deadline) {
      forceSettleTable();
      timesForced++;
      deadline = now + 3000; // (anything still going after this is stopped again)
    }
    setTimeout(() => advanceWhenTableSettles(deadline, now, timesForced), 150);
    return;
  }
  awardMultiBallIfEarned(); // target balls that rolled in during the playout count too
  PlayLog.notePlayout(timesForced > 0);
  UIState.isPostWinPlayout = false;
  UIState.isFastForwarding = false;
  // The 8 ball's reward added or scrapped a card: refresh card effects now the playout is over (before the table's
  // end-of-table payouts, so e.g. a picked Interest card counts)
  if (UIState.cardsChangedAfterWin) {
    UIState.cardsChangedAfterWin = false;
    applyCardEffects();
    buildTableGeometry();
  }
  payOutPostWinCash();
  requestStageAdvancement(false);
}
// Stops everything still going on a won table whose playout ran out of time: balls stop, bullets fizzle, missiles
// and chain lightning are called off, triggered mines go off now and burning blue balls burn up now (still paying
// out, like any blue ball destroyed after the win). The physics finish the job within a step or two.
function forceSettleTable() {
  const props = getDynamicProperties();
  PhysicsState.balls.forEach((b) => {
    if (b.label === "mine" && b.isTriggered && !b.toDestroy) {
      b.toDestroy = true;
      processExplosion(b, props);
    }
  });
  PhysicsState.balls.forEach((b) => {
    if (b.isWeaponBullet) {
      b.toDestroy = true;
      return;
    }
    if (willBurnUp(b)) {
      b.destroyByFire = true;
    }
    if (!b.isSquare && !b.isStatic) {
      Body.setVelocity(b, { x: 0, y: 0 });
      Body.setAngularVelocity(b, 0);
    }
  });
  PhysicsState.missiles = [];
  PhysicsState.pocketMissileQueue = [];
  PhysicsState.chainLightningQueue = [];
}
// ---- Holding a finger on the table during a won table's playout fast-forwards it (only then, so it never clashes
// with aiming, hold-to-stop or ball in hand: the canvas ignores those taps while a table is transitioning anyway)
function isFastForwardActive() {
  return !!(UIState.isFastForwarding && UIState.isPostWinPlayout && !UIState.isTableFrozen);
}
function getMaxBulletBounces() {
  return 1 + (PhysicsState.isBulletBounceBonus ? BaseConfig.BULLET_BONUS_BOUNCES : 0);
}
// A bullet out of bounces that hits a cushion ends there: it's put back on the cushion's face, along the
// wall's normal (nx, ny: pointing out of the wall) by how far it got past it (pastFace), and goes in a small puff.
// (Bullets used to fly on through the cushion after their last bounce and off the table, which looked like passing
// through it.) It's stopped there too, so it isn't drawn inside the cushion before it's cleared away.
function stopBulletAtWall(bullet, nx, ny, pastFace) {
  if (bullet.toDestroy) return;
  let x = bullet.position.x + nx * pastFace;
  let y = bullet.position.y + ny * pastFace;
  Body.setPosition(bullet, { x, y });
  Body.setVelocity(bullet, { x: 0, y: 0 });
  spawnDyingBall(bullet, x, y, "pocket"); // (a silent puff)
  bullet.toDestroy = true;
  AudioSys.playSFX("wall_bump", 0.1);
}
// ---- Pockets never catch bullets. Near a pocket, a bullet with bounces left that's heading out past the cushion
// line bounces off it as if the pocket's mouth were closed (that uses up one of its bounces). Checked one frame ahead,
// because bullets are fast enough to clip past a pocket's corner pieces in a single frame; a bullet that already has
// is put back on the line. A bullet with no bounces left flies on over the pocket and off the table.
function bounceBulletsOffPockets() {
  // the cushions' inner faces sit this far in from the table's edge (bumperDepth in buildTableGeometry)
  const cushion = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;
  PhysicsState.balls.forEach((bullet) => {
    if (!bullet.isWeaponBullet || bullet.toDestroy) return;
    if ((bullet.bounceCount || 0) >= getMaxBulletBounces()) return;
    let r = bullet.customRadius || 0;
    let vx = bullet.velocity.x;
    let vy = bullet.velocity.y;
    let nextX = bullet.position.x + vx;
    let nextY = bullet.position.y + vy;
    let nearPocket = PhysicsState.activePockets.some(
      (p) =>
        !(p.type || "").startsWith("shop") &&
        Math.hypot(nextX - p.x, nextY - p.y) < getPocketRadius(p) * 2.5
    );
    if (!nearPocket) return;
    let outLeft = nextX - r < cushion && vx < 0;
    let outRight = nextX + r > WIDTH - cushion && vx > 0;
    let outTop = nextY - r < cushion && vy < 0;
    let outBottom = nextY + r > HEIGHT - cushion && vy > 0;
    if (!outLeft && !outRight && !outTop && !outBottom) return;
    bullet.bounceCount = (bullet.bounceCount || 0) + 1;
    bullet.hasBounced = true;
    let nx = outLeft ? 1 : outRight ? -1 : 0;
    let ny = outTop ? 1 : outBottom ? -1 : 0;
    let newVx = nx !== 0 ? -vx : vx;
    let newVy = ny !== 0 ? -vy : vy;
    if (PhysicsState.isBulletBounceBonus) {
      let len = Math.hypot(nx, ny) || 1;
      let nudged = nudgeLoopingBullet(bullet, newVx, newVy, nx / len, ny / len);
      newVx = nudged.x;
      newVy = nudged.y;
    }
    Body.setVelocity(bullet, { x: newVx, y: newVy });
    let px = bullet.position.x;
    let py = bullet.position.y;
    if (outLeft) px = Math.max(px, cushion + r);
    if (outRight) px = Math.min(px, WIDTH - cushion - r);
    if (outTop) py = Math.max(py, cushion + r);
    if (outBottom) py = Math.min(py, HEIGHT - cushion - r);
    if (px !== bullet.position.x || py !== bullet.position.y) Body.setPosition(bullet, { x: px, y: py });
    AudioSys.playSFX("wall_bump", 0.2);
    splitBulletOffWall(bullet); // (the edge by a pocket counts as a wall for split walls too)
  });
}
// ---- A jagged lightning bolt from one point to another, for drawing
function makeBoltPoints(x0, y0, x1, y1) {
  let dx = x1 - x0;
  let dy = y1 - y0;
  let dist = Math.hypot(dx, dy) || 1;
  let segments = Math.max(3, Math.floor(dist / 25));
  let points = [{ x: x0, y: y0 }];
  for (let s = 1; s < segments; s++) {
    let f = s / segments;
    let offset = (Math.random() - 0.5) * 20;
    points.push({
      x: x0 + dx * f + (-dy / dist) * offset,
      y: y0 + dy * f + (dx / dist) * offset
    });
  }
  points.push({ x: x1, y: y1 });
  return points;
}
// ---- Wall pocket lightning card: every pocket shoots lightning at the balls near it. Like all lightning, it only
// sets them on fire (the fire burns blue balls up). A pocket with nothing in reach shows a short spark.
function firePocketLightning(strokeId) {
  let reach = BaseConfig.POCKET_LIGHTNING_RADIUS;
  let now = simNow();
  PhysicsState.activePockets.forEach((p) => {
    if (p.type && p.type.startsWith("shop")) return;
    let targets = PhysicsState.balls.filter(
      (b) =>
        !b.isWeaponBullet &&
        !b.toDestroy &&
        !RuleState.ghostRoles.includes(b.label) &&
        Math.hypot(b.position.x - p.x, b.position.y - p.y) <= reach
    );
    if (targets.length === 0) {
      let aim = Math.atan2(HEIGHT / 2 - p.y, WIDTH / 2 - p.x);
      let sparkLength = reach * 0.6;
      let sparkPoints = makeBoltPoints(p.x, p.y, p.x + Math.cos(aim) * sparkLength, p.y + Math.sin(aim) * sparkLength);
      UIState.lightningFlashes.push({ points: sparkPoints, forks: [], alpha: 1.0, timer: 0 });
      leaveLightningFootprint(sparkPoints);
      return;
    }
    targets.forEach((b) => {
      let boltPoints = makeBoltPoints(p.x, p.y, b.position.x, b.position.y);
      UIState.lightningFlashes.push({ points: boltPoints, forks: [], alpha: 1.0, timer: 0 });
      leaveLightningFootprint(boltPoints);
      if (strokeId && !b.strokeId) b.strokeId = strokeId;
      if (!b.isOnFire) {
        b.isOnFire = true;
        b.ignitionTime = now;
      }
    });
  });
  AudioSys.playSFX("shoot", 0.35, 1.8);
}
// ---- Bullet bounce card: a bullet repeating the same bounces (e.g. straight back and forth across the table)
// would waste its bounces on one line. When a bounce lands close to one of the bullet's last few bounces
// (not counting the one just before it, which in a corner is always close), its new direction is turned by a small
// random angle. The turn never sends it back into the wall it's bouncing off.
function nudgeLoopingBullet(bullet, vx, vy, nx, ny) {
  const LOOP_DISTANCE = 30;
  const TRAIL_LENGTH = 6;
  let trail = bullet.bounceTrail || (bullet.bounceTrail = []);
  let here = { x: bullet.position.x, y: bullet.position.y };
  let isRepeat = trail
    .slice(0, -1)
    .some((pt) => Math.hypot(pt.x - here.x, pt.y - here.y) < LOOP_DISTANCE);
  trail.push(here);
  if (trail.length > TRAIL_LENGTH) trail.shift();
  if (!isRepeat) return { x: vx, y: vy };

  let speed = Math.hypot(vx, vy) || 1;
  let awaySign = Math.sign(vx * nx + vy * ny) || 1;
  let maxRad = (BaseConfig.BULLET_LOOP_NUDGE_DEGREES * Math.PI) / 180;
  let angle = (0.5 + Math.random() * 0.5) * maxRad * (Math.random() < 0.5 ? -1 : 1);
  const turn = (a) => ({
    x: vx * Math.cos(a) - vy * Math.sin(a),
    y: vx * Math.sin(a) + vy * Math.cos(a)
  });
  let out = turn(angle);
  // a grazing bounce turned the wrong way could point back into the wall: turn the other way instead
  if ((out.x * nx + out.y * ny) * awaySign < 0.15 * speed) out = turn(-angle);
  bullet.loopNudges = (bullet.loopNudges || 0) + 1;
  return out;
}
// ---- Shotgun card: each shot, SHOTGUN_BULLETS bullets fly out of the back of the cue ball, fanned evenly over
// SHOTGUN_SPREAD_DEGREES around the direction given (the opposite of the aim), from just outside the ball. One pew.
function fireShotgunBlast(ball, dirX, dirY, strokeId) {
  let count = BaseConfig.SHOTGUN_BULLETS;
  let spread = (BaseConfig.SHOTGUN_SPREAD_DEGREES * Math.PI) / 180;
  let offset = ball.customRadius + BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE * 0.5 + 3;
  let aim = Math.atan2(dirY, dirX);
  for (let i = 0; i < count; i++) {
    let a = count === 1 ? aim : aim - spread / 2 + (spread * i) / (count - 1);
    let dx = Math.cos(a);
    let dy = Math.sin(a);
    spawnBullet(ball.position.x + dx * offset, ball.position.y + dy * offset, dx, dy, strokeId, i > 0);
  }
}

// ---- Ban bullets card: on the table's first shot, and the first shot after the table resets (a lost shot, or a ban:
// banBulletsFired is cleared each time), one bullet per ban used appears at a random open spot, flying off in a random
// direction, and from then on it's a bullet like any other (bounces, the bounce card, fire trails...).
// An open spot is well clear of the cushions, of every pocket (and hole), and of every ball, so no bullet starts
// inside a wall, falls straight off the table or hits something the moment it appears; a spot that can't be found
// in a couple of hundred tries is skipped. They're not part of the shot: they carry no stroke, so a target they knock
// in can't be a trick shot (see TRICK SHOT EVALUATION RULES: the target's stroke must match the cue ball's).
function spawnBanBullets() {
  let count = RuleState.bannedCards.length;
  if (count <= 0) return;
  let bulletRadius = BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE * 0.5;
  let edge = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE + bulletRadius + 12;
  let isOpen = (x, y) =>
    PhysicsState.activePockets.every((p) => Math.hypot(p.x - x, p.y - y) > getPocketRadius(p) * 2 + bulletRadius) &&
    PhysicsState.balls.every(
      (b) => Math.hypot(b.position.x - x, b.position.y - y) > (b.customRadius || 0) + bulletRadius + 8
    );
  let fired = 0;
  for (let i = 0; i < count; i++) {
    for (let attempt = 0; attempt < 200; attempt++) {
      let x = edge + Math.random() * (WIDTH - 2 * edge);
      let y = edge + Math.random() * (HEIGHT - 2 * edge);
      if (!isOpen(x, y)) continue;
      let a = Math.random() * Math.PI * 2;
      spawnBullet(x, y, Math.cos(a), Math.sin(a), null, fired > 0);
      fired++;
      break;
    }
  }
}

// ---- Adds a patch of fire to the table (a scorch node: see updateFireMechanics, which lights balls that roll over
// one, and drawScorch). Every patch burns until the table ends (see FIRE ALWAYS BURNS TO THE END OF THE TABLE), so the
// only limit is how many the table holds, MAX_SCORCH_NODES: past that, the oldest goes, so lots of fire never bogs the
// game down. To keep well under it, a patch isn't added where one at least as big already burns (a burning ball rolling
// back over its own trail adds nothing). Every scorch node goes through here. A node can carry its own flameRate, the
// chance each frame of a flame rising from it.
const MAX_SCORCH_NODES = 500;
function addScorchNode(node) {
  let alreadyBurning = UIState.scorchNodes.find(
    (n) => n.radius >= node.radius * 0.8 && Math.hypot(n.x - node.x, n.y - node.y) < node.radius * 0.5
  );
  if (alreadyBurning) return;
  UIState.scorchNodes.push(node);
  if (UIState.scorchNodes.length > MAX_SCORCH_NODES) {
    UIState.scorchNodes.shift();
  }
}

// ---- Fire trails card: each bullet in flight leaves a small patch of fire every BULLET_TRAIL_SPACING units, burning
// until the table ends. No new patch where a trail already burns (bullets crossing the same lane don't pile patches
// up), and trails are kept to BULLET_TRAIL_MAX patches (past that, the oldest trail patch goes), so a table full of
// bouncing bullets can't crowd out other fire. None under the "No more fire" hazard, or off the table.
function leaveBulletFireTrails() {
  if (!PhysicsState.isBulletFireTrails || DerivedState.isHazardActive("no_fire")) return;
  PhysicsState.balls.forEach((b) => {
    if (!b.isWeaponBullet || b.toDestroy) return;
    let x = b.position.x;
    let y = b.position.y;
    let last = b.lastTrailPos;
    if (last && Math.hypot(x - last.x, y - last.y) < BaseConfig.BULLET_TRAIL_SPACING) return;
    b.lastTrailPos = { x: x, y: y };
    if (!last || x < 0 || y < 0 || x > WIDTH || y > HEIGHT) return; // (not right where it was fired)
    let near = BaseConfig.BULLET_TRAIL_SPACING * 0.6;
    if (UIState.scorchNodes.some((n) => n.isTrail && Math.abs(n.x - x) < near && Math.abs(n.y - y) < near)) return;
    let trails = UIState.scorchNodes.filter((n) => n.isTrail).length;
    if (trails >= BaseConfig.BULLET_TRAIL_MAX) {
      UIState.scorchNodes.splice(UIState.scorchNodes.findIndex((n) => n.isTrail), 1);
    }
    addScorchNode({
      x: x,
      y: y,
      radius: b.customRadius * 1.4,
      life: 1800,
      isTrail: true,
      layingBullet: b.id, // (a bullet doesn't catch fire from its own trail: see BULLETS CATCH FIRE)
      flameRate: 0.03
    });
  });
}

// ---- Fire zones card: a destroyed blue ball leaves a big patch of fire where it was, FIRE_ZONE_SIZE times its own
// size, burning until the table ends, with flames rising from it far more often than from a scorch mark. Drawn
// red-tinted, so it reads as fire on the felt (see drawScorch). None under the "No more fire" hazard.
function leaveFireZone(x, y, body) {
  if (DerivedState.isHazardActive("no_fire")) return;
  let r = (body && body.customRadius) || BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE;
  addScorchNode({
    x: x,
    y: y,
    radius: r * BaseConfig.FIRE_ZONE_SIZE,
    life: 1800,
    isFireZone: true,
    flameRate: 0.3
  });
}

// ---- Scorch marks: a ball destroyed by an explosion, a missile or chain lightning leaves a scorch mark (the same
// mark a burned ball leaves). Balls that roll over it catch fire. Nothing is left under the "No more fire" hazard.
function leaveScorchNode(b) {
  if (!b || DerivedState.isHazardActive("no_fire")) return;
  addScorchNode({
    x: b.position.x + (Math.random() - 0.5) * 2,
    y: b.position.y + (Math.random() - 0.5) * 2,
    radius: b.customRadius * (0.8 + Math.random() * 0.4) * 1.25,
    life: 1800
  });
}
// ---- Chain lightning sets balls along its bolt on fire, the same way pocket lightning does
function igniteBallsAlongBolt(points, skipBody) {
  if (DerivedState.isHazardActive("no_fire")) return;
  let now = simNow();
  let reach = BaseConfig.LIGHTNING_FORK_DISTANCE;
  PhysicsState.balls.forEach((b) => {
    if (
      b === skipBody ||
      b.isOnFire ||
      b.isWeaponBullet ||
      b.label === "mine" ||
      b.toDestroy ||
      RuleState.ghostRoles.includes(b.label)
    )
      return;
    for (let s = 0; s < points.length - 1; s++) {
      let s1 = points[s];
      let s2 = points[s + 1];
      let l2 = (s2.x - s1.x) * (s2.x - s1.x) + (s2.y - s1.y) * (s2.y - s1.y);
      let t =
        l2 === 0
          ? 0
          : ((b.position.x - s1.x) * (s2.x - s1.x) +
              (b.position.y - s1.y) * (s2.y - s1.y)) /
            l2;
      t = Math.max(0, Math.min(1, t));
      let px = s1.x + t * (s2.x - s1.x);
      let py = s1.y + t * (s2.y - s1.y);
      let dx = b.position.x - px;
      let dy = b.position.y - py;
      if (dx * dx + dy * dy <= reach * reach) {
        b.isOnFire = true;
        b.ignitionTime = now;
        break;
      }
    }
  });
}
// ---- Pocket spray card: a pocketed target ball sprays bullets back out of the pocket, in a fan aimed straight out
// of the pocket's mouth (along the diagonal for a corner pocket, straight across for a side pocket). Bullets start
// just outside the pocket so they come out into the table, and the fan is narrow enough to clear the cushions.
function sprayBulletsFromPocket(pocketPos, pocket, strokeId) {
  let count = BaseConfig.POCKET_SPRAY_BULLETS;
  if (!pocketPos || count <= 0) return;
  let edgeReach = (pocket ? getPocketRadius(pocket) : BaseConfig.POCKET_RADIUS) * 1.5;
  let outX = pocketPos.x <= edgeReach ? 1 : pocketPos.x >= WIDTH - edgeReach ? -1 : 0;
  let outY = pocketPos.y <= edgeReach ? 1 : pocketPos.y >= HEIGHT - edgeReach ? -1 : 0;
  let aim =
    outX || outY
      ? Math.atan2(outY, outX)
      : Math.atan2(HEIGHT / 2 - pocketPos.y, WIDTH / 2 - pocketPos.x);
  let spread = (50 * Math.PI) / 180;
  let bulletRadius = BaseConfig.BALL_RADIUS * BaseConfig.CHUNK_SCALE * 0.5;
  let startDist =
    (pocket ? getPocketRadius(pocket) : BaseConfig.POCKET_RADIUS) +
    bulletRadius +
    4;
  for (let i = 0; i < count; i++) {
    let a = count === 1 ? aim : aim - spread / 2 + (spread * i) / (count - 1);
    let dirX = Math.cos(a);
    let dirY = Math.sin(a);
    spawnBullet(
      pocketPos.x + dirX * startDist,
      pocketPos.y + dirY * startDist,
      dirX,
      dirY,
      strokeId
    );
  }
}

// ---- Chain lightning card
function queueChainLightning(x, y, strokeId, sourceBody) {
  if (!PhysicsState.isChainLightning || RuleState.isShopActive) return;
  if (!PhysicsState.chainLightningQueue) PhysicsState.chainLightningQueue = [];
  if (RuleState.ghostRoles.includes("blue")) return;

  let nearest = null;
  let nearestDist = BaseConfig.CHAIN_LIGHTNING_RANGE;
  for (let b of PhysicsState.balls) {
    if (b === sourceBody || b.label !== "blue") continue;
    if (
      b.toDestroy ||
      b.destroyByMissile ||
      b.destroyByFire ||
      b.destroyByClothesline ||
      b.destroyByAbsorb
    )
      continue;
    if (PhysicsState.chainLightningQueue.some((q) => q.target === b)) continue;
    let d = Math.hypot(b.position.x - x, b.position.y - y);
    if (d <= nearestDist) {
      nearestDist = d;
      nearest = b;
    }
  }
  if (!nearest) return;

  PhysicsState.chainLightningQueue.push({
    fromX: x,
    fromY: y,
    target: nearest,
    strokeId: strokeId,
    timer: BaseConfig.CHAIN_LIGHTNING_DELAY_FRAMES
  });
}

function updateChainLightning() {
  let queue = PhysicsState.chainLightningQueue;
  if (!queue || queue.length === 0) return;

  for (let i = queue.length - 1; i >= 0; i--) {
    let q = queue[i];
    q.timer--;
    if (q.timer > 0) continue;
    queue.splice(i, 1);

    let t = q.target;
    if (
      !PhysicsState.balls.includes(t) ||
      t.label !== "blue" ||
      t.toDestroy ||
      t.destroyByMissile ||
      t.destroyByFire ||
      t.destroyByClothesline ||
      t.destroyByAbsorb
    )
      continue;

    let dx = t.position.x - q.fromX;
    let dy = t.position.y - q.fromY;
    let dist = Math.hypot(dx, dy) || 1;
    let segments = Math.max(3, Math.floor(dist / 25));
    let points = [{ x: q.fromX, y: q.fromY }];
    for (let s = 1; s < segments; s++) {
      let f = s / segments;
      let offset = (Math.random() - 0.5) * 20;
      points.push({
        x: q.fromX + dx * f + (-dy / dist) * offset,
        y: q.fromY + dy * f + (dx / dist) * offset
      });
    }
    points.push({ x: t.position.x, y: t.position.y });
    UIState.lightningFlashes.push({ points: points, forks: [], alpha: 1.0, timer: 0 });
    leaveLightningFootprint(points);
    AudioSys.playSFX("shoot", 0.35, 1.8);
    igniteBallsAlongBolt(points, t);

    if (q.strokeId && !t.strokeId) t.strokeId = q.strokeId;
    t.impactAngle = Math.atan2(dy, dx);
    // Like all lightning, the bolt only sets the blue on fire. When the fire burns it up, it can chain again.
    if (!t.isOnFire) {
      t.isOnFire = true;
      t.ignitionTime = simNow();
    }
  }
}

// ---- Lost spare shots: consolation prize card + "Every miss adds a blue ball" hazard
function isMissAddsBlueActive() {
  return (
    !RuleState.isShopActive && DerivedState.isHazardActive("miss_adds_blue")
  );
}

// A table put back to its start with its spare shots (Monty Hall's "Try one more time", "Ban this to replace your hand")
// gives back exactly the spares lost on it; spares gained on it (a tier pick, a ban card, selling a card) are kept.
// (It used to reset to the count taken when the table was dealt: before the tier pick, and retaken by a reload.)
function refundSparesLostThisTable() {
  let lost = RuleState.sparesLostThisTable || 0;
  RuleState.sparesLostThisTable = 0;
  if (lost <= 0) return;
  RuleState.shotsRemaining += lost;
  UIState.spareShotsAnimStart = performance.now();
}

function onSpareShotLost(isPenalty) {
  PlayLog.noteSpareLost(isPenalty);
  // (what it went on, and the table's hazards then: the end screen says what cost the last one, see drawEndGame)
  RuleState.lastSpareLoss = {
    cause: RuleState.pendingSpareCause || (isPenalty ? "a penalty" : "a missed shot"),
    hazards: RuleState.isShopActive ? [] : getActiveHazards(),
    table: RuleState.currentStage
  };
  RuleState.pendingSpareCause = null;
  RuleState.sparesLostThisTable = (RuleState.sparesLostThisTable || 0) + 1; // (see refundSparesLostThisTable)
  if (RuleState.isShopActive || RuleState.shotsRemaining < 0) return;

  if (RuleState.isConsolationActive) {
    let prize =
      BaseConfig.CONSOLATION_PRIZE * DerivedState.getIncomeMultiplier();
    addCash(prize);
    UIState.currencyAnimStart = performance.now();
    addNotification(`Consolation prize: +$${prize}`, "money");
  }

  if (isMissAddsBlueActive()) {
    // After a scratch or penalty the table resets first, so the new blue
    // ball is added once the reset is done
    if (isPenalty) {
      RuleState.pendingMissBlues = (RuleState.pendingMissBlues || 0) + 1;
    } else {
      addMissBlueBall();
    }
  }
}

function spawnPendingMissBlues() {
  let count = RuleState.pendingMissBlues || 0;
  RuleState.pendingMissBlues = 0;
  let added = 0;
  for (let i = 0; i < count; i++) {
    if (addMissBlueBall()) added++;
  }
  if (added > 0) saveProgress();
}

function addMissBlueBall() {
  const MAX_ATTEMPTS = 500;
  let occupied = PhysicsState.balls.map((b) => ({
    x: b.position.x,
    y: b.position.y,
    label: b.label
  }));
  // ...and clear of every ball's starting spot, so a later reset can't put a ball on top of it
  (PhysicsState.initialTableSnapshot || []).forEach((c) => occupied.push({ x: c.x, y: c.y, label: c.label }));
  let pos = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let candidate = getRandomPosition();
    // (never on a hole: see BLUE HOLES)
    if (!isConfigOverlapping(candidate.x, candidate.y, occupied, "blue") && !isSpotInHole(candidate.x, candidate.y, getDynamicProperties().ballRadius * 1.5)) {
      pos = candidate;
      break;
    }
  }
  if (!pos) return false; // no free space left on the table

  let baseClass = Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset));
  let configId = `blue_miss_${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
  // (its square's angle by its id, the same one a ban's re-deal gives it: see squareAngleFor)
  let b = createEntity(pos.x, pos.y, "blue", THEME.blue, baseClass, squareAngleFor(configId));
  b.configId = configId;
  b.compositionCount = 1;
  if (PhysicsState.isWallsFire && b.isSquare) {
    b.isOnFire = true;
    b.ignitionTime = simNow();
  } else {
    b.isOnFire = false;
    b.ignitionTime = null;
  }
  PhysicsState.balls.push(b);
  Composite.add(engine.world, b);

  // Keep it if the table resets later
  PhysicsState.initialTableSnapshot.push(createTableSnapshot([b])[0]);

  AudioSys.playSFX("pop", 0.4, 0.9);
  addNotification("A blue ball was added", "bad");
  return true;
}

// ---- Marked blue ball card
function markBountyBlue() {
  if (!RuleState.isBlueBountyActive || RuleState.isShopActive) return;
  if (RuleState.ghostRoles.includes("blue")) return;
  let candidates = PhysicsState.balls.filter((b) => b.label === "blue");
  if (candidates.length === 0) return;
  PhysicsState.balls.forEach((b) => (b.isBountyMarked = false));
  candidates[Math.floor(Math.random() * candidates.length)].isBountyMarked = true;
}

// ---- "New cards are face-down" hazard
function isNewCardFaceDown() {
  let p = CardState.proposedCard;
  return (
    !!p &&
    !p.isKept &&
    !p.isBanned &&
    !p.isRevealed &&
    !RuleState.isShopActive &&
    DerivedState.isHazardActive("blind_draws")
  );
}

function applyFaceDownCardLook(cardEl) {
  // Don't let the text size give away how long the hidden card is
  cardEl.style.removeProperty("--title-fit");
  cardEl.style.removeProperty("--desc-fit");
  Object.values(CategoryConfig).forEach((c) => cardEl.classList.remove(c.class));
  cardEl.removeAttribute("data-mod-id");
  cardEl.style.setProperty("--mod-theme", THEME.grey);
  cardEl.style.setProperty("--badge-text", THEME.white);
  cardEl.style.color = THEME.grey;
  const badge = cardEl.querySelector(".mod-card-badge");
  if (badge) badge.textContent = "???";
  const title = cardEl.querySelector(".mod-card-title");
  if (title) title.textContent = "???";
  const tip = cardEl.querySelector(".mod-card-tip");
  if (tip) {
    tip.textContent =
      "Face-down card. Take or Ban it to flip it, or play to find out what it does.";
    tip.style.display = "";
  }
}

// ---- "Blue balls are invisible in the dark" hazard (id "lights_out")
let lightsOutCanvas = null;
let lightsOutCtx = null;

function isLightsOutActive() {
  return !RuleState.isShopActive && DerivedState.isHazardActive("lights_out");
}

function getLightsOutLights() {
  const lights = [];
  // The cue ball(s), the white ball and the red ball always carry a light, whichever of them is the cue (e.g. with Red
  // is Cue, the white ball is still lit)
  PhysicsState.balls.forEach((b) => {
    if (b.isWeaponBullet) return;
    if (RuleState.playerRoles.includes(b.label) || b.label === "red" || b.label === "white") {
      lights.push({
        x: b.position.x,
        y: b.position.y,
        radius: BaseConfig.LIGHTS_OUT_RADIUS
      });
    }
  });
  PhysicsState.activePockets.forEach((p) => {
    if (p.type.startsWith("shop")) return;
    lights.push({ x: p.x, y: p.y, radius: getPocketRadius(p) * 1.4 });
  });
  // Fire and lightning light up the table too: burning balls, fire left on the table, and lightning bolts while
  // they're visible (each fading with its fire or bolt)
  PhysicsState.balls.forEach((b) => {
    if (b.isOnFire && !b.isWeaponBullet) {
      lights.push({ x: b.position.x, y: b.position.y, radius: BaseConfig.LIGHTS_OUT_FIRE_RADIUS });
    }
  });
  (UIState.scorchNodes || []).slice(-80).forEach((node) => {
    let strength = Math.min(1, node.life / 300);
    if (strength > 0.05) {
      lights.push({ x: node.x, y: node.y, radius: Math.max(20, node.radius * 3) * strength });
    }
  });
  (UIState.lightningFlashes || []).forEach((flash) => {
    if (!flash.points || flash.alpha <= 0.05) return;
    for (let i = 0; i < flash.points.length; i += 3) {
      let pt = flash.points[i];
      lights.push({ x: pt.x, y: pt.y, radius: BaseConfig.LIGHTS_OUT_LIGHTNING_RADIUS * flash.alpha });
    }
  });
  return lights;
}

// ---- Blue balls are invisible in the dark (hazard): blue balls aren't drawn with the rest of the table (so nothing
// of them shows through the dark layer). They're added to the captured table (captureLitScene), and only its lit spots
// are drawn back over the darkness (drawLitScene). A lightning flash, which lifts the whole dark layer,
// shows them the same way. (Blue balls turned into walls are walls, and stay dim like the rest of the table.)
function isHiddenInDark(b) {
  return b.label === "blue" && !b.isSquare;
}
let hiddenLayerCanvas = null;
let lightMaskCanvas = null;
// A lit spot on the dark table: a hard-edged circle (the flat style has no soft glows), LIGHT_SPOT_SIZE of the light's
// reach. The same spot cuts the hole in the darkness (drawLightsOut) and lets the table show through it (drawLitScene),
// so they always match. (These canvases are masks: only the fill's opacity matters.)
const LIGHT_SPOT_SIZE = 0.75;
function fillLightSpot(c, light) {
  c.fillStyle = "#000000";
  c.beginPath();
  c.arc(light.x, light.y, light.radius * LIGHT_SPOT_SIZE, 0, Math.PI * 2);
  c.fill();
}

// The table as it looks before the darkness: everything drawn so far (the table text, pockets, holes, balls...) plus the
// blue balls the dark hides, onto its own layer. drawLitScene puts the lit spots of it back over the darkness.
function captureLitScene(props) {
  if (!hiddenLayerCanvas) {
    hiddenLayerCanvas = document.createElement("canvas");
    lightMaskCanvas = document.createElement("canvas");
  }
  [hiddenLayerCanvas, lightMaskCanvas].forEach((c) => {
    if (c.width !== canvas.width || c.height !== canvas.height) {
      c.width = canvas.width;
      c.height = canvas.height;
    }
  });
  const layer = hiddenLayerCanvas.getContext("2d");
  layer.setTransform(1, 0, 0, 1, 0, 0);
  layer.globalCompositeOperation = "source-over";
  layer.clearRect(0, 0, hiddenLayerCanvas.width, hiddenLayerCanvas.height);
  layer.drawImage(canvas, 0, 0); // (the table as drawn so far)
  layer.setTransform(ctx.getTransform());

  // the blue balls, drawn exactly as usual, but onto the layer
  const mainCtx = ctx;
  ctx = layer;
  try {
    drawBalls(props, isHiddenInDark);
  } finally {
    ctx = mainCtx;
  }
}

// The lit spots of the captured table (see captureLitScene), back over the darkness and the text drawn on it: inside
// the light you see the table as it is, balls over text; outside it, the dark
function drawLitScene(flashStrength = 0) {
  const layer = hiddenLayerCanvas.getContext("2d");
  const mask = lightMaskCanvas.getContext("2d");

  // the light: the same lit spots as the dark layer's holes (see fillLightSpot), plus any lightning flash
  mask.setTransform(1, 0, 0, 1, 0, 0);
  mask.globalCompositeOperation = "source-over";
  mask.clearRect(0, 0, lightMaskCanvas.width, lightMaskCanvas.height);
  mask.setTransform(ctx.getTransform());
  let flash = Math.min(1, Math.max(0, flashStrength || 0));
  if (flash > 0) {
    mask.fillStyle = `rgba(0, 0, 0, ${flash})`;
    mask.fillRect(0, 0, WIDTH, HEIGHT);
  }
  getLightsOutLights().forEach((light) => fillLightSpot(mask, light));

  // keep only the lit parts of the layer, then put it on the table
  layer.setTransform(1, 0, 0, 1, 0, 0);
  layer.globalCompositeOperation = "destination-in";
  layer.drawImage(lightMaskCanvas, 0, 0);
  layer.globalCompositeOperation = "source-over";
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(hiddenLayerCanvas, 0, 0);
  ctx.restore();
}

// The table text again, over the darkness, in paper color so it can be read there (it's ink on the felt). The lit
// spots go back over it afterwards (see drawLitScene), so it never covers a ball. (Trivia keeps its own colors: its
// boxes carry their own contrast.)
let darkTextCanvas = null;
function drawTableTextInTheDark() {
  if (!darkTextCanvas) darkTextCanvas = document.createElement("canvas");
  if (darkTextCanvas.width !== canvas.width || darkTextCanvas.height !== canvas.height) {
    darkTextCanvas.width = canvas.width;
    darkTextCanvas.height = canvas.height;
  }
  const layer = darkTextCanvas.getContext("2d");
  layer.setTransform(1, 0, 0, 1, 0, 0);
  layer.globalCompositeOperation = "source-over";
  layer.clearRect(0, 0, darkTextCanvas.width, darkTextCanvas.height);
  layer.setTransform(ctx.getTransform());
  const mainCtx = ctx;
  ctx = layer;
  try {
    drawOverlayText();
  } finally {
    ctx = mainCtx;
  }
  layer.setTransform(1, 0, 0, 1, 0, 0);
  layer.globalCompositeOperation = "source-in";
  layer.fillStyle = withAlpha(THEME.paper, 0.85);
  layer.fillRect(0, 0, darkTextCanvas.width, darkTextCanvas.height);
  layer.globalCompositeOperation = "source-over";
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(darkTextCanvas, 0, 0);
  ctx.restore();
  drawTrivia();
}

function drawLightsOut(flashStrength = 0) {
  if (!lightsOutCanvas) {
    lightsOutCanvas = document.createElement("canvas");
    lightsOutCtx = lightsOutCanvas.getContext("2d");
  }
  if (
    lightsOutCanvas.width !== canvas.width ||
    lightsOutCanvas.height !== canvas.height
  ) {
    lightsOutCanvas.width = canvas.width;
    lightsOutCanvas.height = canvas.height;
  }

  const lc = lightsOutCtx;
  lc.setTransform(1, 0, 0, 1, 0, 0); // (the fills below cover the layer's pixels; the lit spots are in table units)
  lc.globalCompositeOperation = "source-over";
  lc.clearRect(0, 0, lightsOutCanvas.width, lightsOutCanvas.height);
  // Fully dark outside the lit spots: nothing under it shows through at all (at 94% a dim table showed, and with it
  // anything blue still drawn under the darkness: blue walls, blue balls fading out). A lightning strike's flash lifts
  // the darkness while it fades.
  const darkness = 1 - Math.min(1, Math.max(0, flashStrength || 0));
  lc.fillStyle = withAlpha(THEME.ink, darkness);
  lc.fillRect(0, 0, lightsOutCanvas.width, lightsOutCanvas.height);

  lc.globalCompositeOperation = "destination-out";
  lc.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0); // (see SHARP DRAWING)
  getLightsOutLights().forEach((light) => fillLightSpot(lc, light));
  lc.globalCompositeOperation = "source-over";

  ctx.drawImage(lightsOutCanvas, 0, 0, WIDTH, HEIGHT);
}

// ---- Enhanced aim line: where the cue ball heads after hitting a ball
function getCuePathAfterImpact(player, hitBody, dirX, dirY, normalX, normalY) {
  // Sticky and impact-brake cue balls stop on contact, so no hint
  if (PhysicsState.isSticky || PhysicsState.isImpactBrake) return null;
  let vn = dirX * normalX + dirY * normalY;
  if (vn <= 0) return null;
  let restitution = Math.max(player.restitution, hitBody.restitution);
  let massShare = hitBody.mass / (player.mass + hitBody.mass);
  let k = (1 + restitution) * massShare * vn;
  let vx = dirX - k * normalX;
  let vy = dirY - k * normalY;
  let speed = Math.hypot(vx, vy);
  if (speed < 0.05) return null; // a full hit: the cue ball basically stops
  return {
    dirX: vx / speed,
    dirY: vy / speed,
    // Shorter when the cue ball keeps less of its speed
    length: BaseConfig.AIM_CUE_PATH_LENGTH * Math.min(1, speed)
  };
}

// ---- Ball in hand card ("Choose where the cue ball starts"): before the table's first shot, the cue ball waits off
// the table until the player taps one of the marked spots (once: it stays there). Until then it isn't drawn and no shot can be taken. "The
// cue ball" is whichever ball has the cue role (the red under "Red ball acts as cue for the first shot"), never just
// the white one. The choice is saved with the table (RuleState.cueBallPlacedThisStage), so a reload doesn't ask again;
// a penalty reset or a ban puts the cue ball back on the chosen spot. Until the first shot, another spot can be picked.
function getBallInHandCue() {
  return (
    PhysicsState.balls.find(
      (b) => RuleState.playerRoles.includes(b.label) && !b.isWeaponBullet && !b.isSquare
    ) || null
  );
}
function isBallInHandAvailable() {
  return (
    !!RuleState.isBallInHand &&
    !RuleState.hasTakenFirstShotThisStage &&
    !RuleState.isShopActive &&
    !RuleState.runEnded &&
    !UIState.isTransitioning &&
    !UIState.isCallingShot &&
    !!getBallInHandCue()
  );
}
function isCuePlacementPending() {
  return isBallInHandAvailable() && !RuleState.cueBallPlacedThisStage;
}

// The marked spots: one is always where the cue ball was dealt, the spot it would have started on without the card
// (the centre, under "White ball starts in the center"; it waits there, unseen, until a spot is picked). The others
// are random, clear of every other ball, of each other and of holes.
function getBallInHandSpots() {
  if (UIState.ballInHandSpots) return UIState.ballInHandSpots;
  const MAX_ATTEMPTS = 500;
  let cue = getBallInHandCue();
  let cueLabel = (cue || { label: "white" }).label;
  let occupied = PhysicsState.balls
    .filter((b) => b !== cue)
    .map((b) => ({
      x: b.position.x,
      y: b.position.y,
      label: b.label
    }));
  let spots = [];
  if (cue) {
    spots.push({ x: cue.position.x, y: cue.position.y });
    occupied.push({ x: cue.position.x, y: cue.position.y, label: cueLabel });
  }
  for (let i = spots.length; i < BaseConfig.BALL_IN_HAND_SPOTS; i++) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let c = getRandomPosition();
      // (never a spot on a hole: see BLUE HOLES)
      if (!isConfigOverlapping(c.x, c.y, occupied, cueLabel) && !isSpotInHole(c.x, c.y, getDynamicProperties().ballRadius * 1.5)) {
        spots.push({ x: c.x, y: c.y });
        occupied.push({ x: c.x, y: c.y, label: cueLabel });
        break;
      }
    }
  }
  UIState.ballInHandSpots = spots;
  return spots;
}

// (the start is chosen once: after a spot is picked, taps don't move the cue ball again)
function tryPlaceBallInHand(pos) {
  if (!isCuePlacementPending()) return false;
  let cue = getBallInHandCue();
  // (a generous zone round each spot, so a finger doesn't have to land on the little circle: about four ball widths
  // across. Where two zones overlap, the nearer spot wins.)
  let tapRadius = (cue.customRadius + BALL_BORDER_PADDING) * 4;
  let spot = getBallInHandSpots()
    .map((s) => ({ s, d: Math.hypot(pos.x - s.x, pos.y - s.y) }))
    .filter((c) => c.d < tapRadius)
    .sort((a, b) => a.d - b.d)
    .map((c) => c.s)[0];
  if (!spot) return false;

  Body.setPosition(cue, { x: spot.x, y: spot.y });
  Body.setVelocity(cue, { x: 0, y: 0 });
  Body.setAngularVelocity(cue, 0);
  RuleState.cueBallPlacedThisStage = true;
  // (where the white / red last started: the next table keeps its own one away from there, see generateBaseBallConfig)
  if (cue.label === "white") RuleState.lastCuePos = { x: spot.x, y: spot.y };
  if (cue.label === "red") RuleState.lastRedPos = { x: spot.x, y: spot.y };
  // A scratch or penalty reset puts the cue ball back on the chosen spot
  PhysicsState.initialTableSnapshot = createTableSnapshot(PhysicsState.balls);
  syncStartDealToTable([cue.configId]); // ...and so does a ban
  AudioSys.buttonPress();
  saveProgress();
  return true;
}

// ---- SAVE ICON: each time progress is saved (see saveProgress), a small floppy disk shows on the top cushion near the
// top-right corner: paper on the ink cushion, fading in and out over SAVE_ICON_MS. Subtle on purpose.
const SAVE_ICON_MS = 1400;
function drawSaveIndicator() {
  const shownAt = UIState.lastSaveShownAt;
  if (!shownAt) return;
  const age = performance.now() - shownAt;
  if (age < 0 || age > SAVE_ICON_MS) return;
  const alpha = 0.75 * Math.min(1, age / 150, (SAVE_ICON_MS - age) / 500);
  const zs = PhysicsState.zoomScale || 1.0;
  const band = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE; // (the top cushion's depth)
  const size = band * 0.7; // (centred in the cushion, with a margin)
  const x = WIDTH - 70 * zs - size / 2;
  const y = (band - size) / 2;
  const cut = size * 0.25;
  ctx.save();
  ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0); // (the base scale: no zoom, no shake. See SHARP DRAWING)
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = THEME.paper;
  ctx.fillStyle = THEME.paper;
  ctx.lineWidth = 1.4 * zs;
  ctx.lineJoin = "miter";
  // the disk: a square with its top-right corner cut, a shutter at the top and a label at the bottom
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + size - cut, y);
  ctx.lineTo(x + size, y + cut);
  ctx.lineTo(x + size, y + size);
  ctx.lineTo(x, y + size);
  ctx.closePath();
  ctx.stroke();
  ctx.fillRect(x + size * 0.28, y, size * 0.4, size * 0.32);
  ctx.strokeRect(x + size * 0.2, y + size * 0.55, size * 0.6, size * 0.45);
  ctx.restore();
}

// ---- TABLE TEXT THAT MOVES ASIDE: what's written over the table, rather than printed on the felt under the balls,
// moves out of their way, so it never hides one: the prompts below, and the trivia question (see drawTrivia).
// Every ball counts (the target, the cue, every blue, the mines...), but not a weapon's bullets, which come and go.
function getTableTextAvoidList() {
  return PhysicsState.balls
    .filter((b) => !b.isWeaponBullet)
    .map((b) => ({ x: b.position.x, y: b.position.y, r: (b.customRadius || 0) + BALL_BORDER_PADDING }));
}
// A prompt on the table telling you what to tap ("Tap a pocket to call your shot", "Tap a spot to place the cue
// ball"): yellow text in a square black box, two thirds of the way down. It moves out of the way of what it's about: avoid
// lists circles ({ x, y, r }) it mustn't cover, and the box goes at the first of these heights where it covers none of
// them (or, if every height covers something, where it covers fewest): a few favourites, then every other height in
// small steps, nearest two thirds down first. (Shown only while the balls are still, so it never jumps about.)
const TABLE_PROMPT_HEIGHTS = (() => {
  const favourites = [0.65, 0.35, 0.5, 0.8, 0.2, 0.9, 0.1, 0.58, 0.42, 0.72, 0.28];
  let rest = [];
  for (let k = 6; k <= 94; k += 2) {
    if (!favourites.some((f) => Math.abs(f - k / 100) < 0.005)) rest.push(k / 100);
  }
  rest.sort((a, b) => Math.abs(a - 0.65) - Math.abs(b - 0.65));
  return favourites.concat(rest);
})();
function drawTablePrompt(textStr, zs, avoid = []) {
  ctx.save();
  ctx.font = "bold " + Math.floor(22 * zs) + "px 'Archivo', sans-serif";
  let boxWidth = ctx.measureText(textStr).width + 40 * zs;
  let boxHeight = 44 * zs;
  let left = (WIDTH - boxWidth) / 2;
  const covered = (cy) =>
    avoid.filter((c) => {
      let nearX = Math.max(left, Math.min(c.x, left + boxWidth));
      let nearY = Math.max(cy - boxHeight / 2, Math.min(c.y, cy + boxHeight / 2));
      return Math.hypot(c.x - nearX, c.y - nearY) < c.r + 6 * zs;
    }).length;
  let y = HEIGHT * TABLE_PROMPT_HEIGHTS[0];
  let fewest = Infinity;
  for (const share of TABLE_PROMPT_HEIGHTS) {
    let n = covered(HEIGHT * share);
    if (n < fewest) {
      fewest = n;
      y = HEIGHT * share;
    }
    if (n === 0) break;
  }
  ctx.fillStyle = withAlpha(THEME.ink, 0.9);
  ctx.fillRect(left, y - boxHeight / 2, boxWidth, boxHeight);
  ctx.fillStyle = THEME.yellow;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(textStr, WIDTH / 2, y + 2 * zs);
  ctx.restore();
}

// (only while the start is being chosen: once it's picked, the spots go)
function drawBallInHandSpots() {
  if (!isCuePlacementPending() || isModalUIOpen()) return;
  let cue = getBallInHandCue();
  let r = cue.customRadius + BALL_BORDER_PADDING;
  let pulse = 0.5 + 0.5 * Math.sin(performance.now() / 300);

  // (on the dark table, "Blue balls are invisible in the dark", the felt is black, with lit patches of felt color: the
  // spots are drawn in paper white there, their dashes alternating with ink ones, a little bolder, so each one shows
  // on the dark and on a lit patch alike)
  let dark = isLightsOutActive();
  ctx.save();
  getBallInHandSpots().forEach((s) => {
    ctx.beginPath();
    ctx.arc(s.x, s.y, r + 2, 0, Math.PI * 2);
    ctx.fillStyle = withAlpha(dark ? THEME.paper : THEME.ink, (dark ? 0.14 : 0.08) + 0.1 * pulse);
    ctx.fill();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = dark ? 2.5 : 2;
    ctx.strokeStyle = withAlpha(dark ? THEME.paper : THEME.ink, 0.5 + 0.4 * pulse);
    ctx.stroke();
    if (dark) {
      ctx.lineDashOffset = 4;
      ctx.strokeStyle = withAlpha(THEME.ink, 0.5 + 0.4 * pulse);
      ctx.stroke();
      ctx.lineDashOffset = 0;
    }
  });

  // ...and say what to do (the same look as "Tap a pocket to call your shot"), clear of the spots and of every ball
  // (see TABLE TEXT THAT MOVES ASIDE)
  ctx.setLineDash([]);
  let avoid = getBallInHandSpots()
    .map((s) => ({ x: s.x, y: s.y, r: r + 2 }))
    .concat(getTableTextAvoidList());
  drawTablePrompt("Tap a spot to place the cue ball", PhysicsState.zoomScale || 1.0, avoid);
  ctx.restore();
}

// A ball's role, drawn inside it (Bauhaus, option B): cue a small black ring, target a white dot, penalty a white cross
// Overlays on a ball's own shape (the current path), square or round: the explosive cue's red flicker, and the dimming
// of a cue ball (or the white turret) that can't shoot yet
function fillBallOverlays(b, isCue, onCooldown, canShoot) {
  if (PhysicsState.isExplosive && isCue && !onCooldown) {
    ctx.fillStyle = withAlpha(THEME.red, Math.abs(Math.sin(performance.now() / 250)) * 0.7);
    ctx.fill();
  }
  const isTurret = RuleState.isTurretWhite && b.label === "white";
  if ((isCue || isTurret) && !b.isSquare && (!b.isStatic || isTurret) && !canShoot) {
    ctx.fillStyle = withAlpha(THEME.ink, 0.3);
    ctx.fill();
  }
}

// A ball's black outline (thinner on bullets)
function ballOutlineWidth(b) {
  return b.isWeaponBullet ? 1.5 : 2.5;
}

function drawRoleMark(mark, x, y, r) {
  if (!mark) return;
  ctx.save();
  if (mark === "target") {
    ctx.fillStyle = THEME.white;
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.32, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (mark === "penalty") {
    let d = r * 0.4;
    ctx.strokeStyle = THEME.white;
    ctx.lineWidth = Math.max(2, r * 0.2);
    ctx.beginPath();
    ctx.moveTo(x - d, y - d);
    ctx.lineTo(x + d, y + d);
    ctx.moveTo(x + d, y - d);
    ctx.lineTo(x - d, y + d);
    ctx.stroke();
  } else if (mark === "cue") {
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = Math.max(1.5, r * 0.14);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.42, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

// ---- BALLS: drawBalls draws each ball in layers, using the helpers below it: the markers around it (a red ball's
// missile range, a missile's target ring), the auras behind it (repulsion waves, a sticky aura), its body (a mine, a
// square or a round ball, with its outline and role mark), then the marks on top (Resurrect / Absorb, a bounty).
// getBallLook gathers what decides how a ball is drawn this frame, once.
function drawBalls(props, onlyThese = null) {
  let activePlayers = DerivedState.getActiveShooters();
  let canShoot = canTakeShot(activePlayers);

  let isMaxPower = false;
  if (UIState.isDragging && canShoot) {
    let drag = getDragVector();
    if (drag.dist >= BaseConfig.MAX_DRAG_DISTANCE - 0.5) {
      isMaxPower = true;
    }
  }

  const cueWaiting = isCuePlacementPending() ? getBallInHandCue() : null; // (ball in hand: not on the table yet)
  for (let b of PhysicsState.balls) {
    if (b === cueWaiting) continue;
    // (onlyThese: draw just these balls; see captureLitScene. Otherwise, in the dark, blue balls are left out here.)
    if (onlyThese ? !onlyThese(b) : UIState.isDrawingDarkTable && isHiddenInDark(b)) continue;
    const look = getBallLook(b, isMaxPower, canShoot);
    if (look.isGhost) ctx.globalAlpha = 0.4 + 0.2 * Math.sin(performance.now() / 400);

    drawBallMarkers(b, look);
    drawBallAuras(b, look);
    if (!look.isGhost && !b.isSquare && RuleState.isTurretWhite && b.label === "white") drawTurretLegs(look);

    ctx.fillStyle = look.onCooldown ? THEME.inkSoft : b.color;
    ctx.beginPath();
    if (b.label === "mine") drawMineBody(b, look);
    else if (b.isSquare) drawSquareBall(b, look);
    else drawRoundBall(b, look);

    drawWhiteBallPlus(b, look);
    if (b.isBountyMarked && b.label === "blue" && RuleState.isBlueBountyActive && !look.isGhost) {
      drawBountyMark(look.x, look.y, look.r);
    }
    if (look.isGhost) ctx.globalAlpha = 1.0;
  }
}

// What decides how a ball is drawn this frame: where (a cue ball at full power trembles), its size, its roles, whether
// it's a ghost, and whether it's an explosive cue cooling down
function getBallLook(b, isMaxPower, canShoot) {
  const isCue = RuleState.playerRoles.includes(b.label);
  const isTarget = RuleState.targetRoles.includes(b.label);
  const look = {
    isCue,
    isTarget,
    isGhost: RuleState.ghostRoles.includes(b.label),
    r: b.customRadius,
    x: b.position.x,
    y: b.position.y,
    canShoot,
    onCooldown: !!(PhysicsState.isExplosive && isCue && b.nextExplosionTime && simNow() < b.nextExplosionTime),
    // Every ball has a black outline; its ROLE is a mark inside it (see drawRoleMark): cue a small ring, target a white
    // dot, penalty a white cross. (A ball that's both cue and target, like the red under "Red is cue", shows the ring.)
    roleMark: isCue ? "cue" : isTarget ? "target" : RuleState.penaltyRoles.includes(b.label) ? "penalty" : null
  };
  if (b.isWeaponBullet || b.configId === "eight_ball" || b.label === "black" || b.label === "mine") look.roleMark = null;
  if (isCue && isMaxPower && !b.isWeaponBullet) {
    look.x += (Math.random() - 0.5) * 3;
    look.y += (Math.random() - 0.5) * 3;
  }
  return look;
}

// Around a ball: a red ball's missile range (red while a blue ball is in it), and the ring on a missile's target
function drawBallMarkers(b, look) {
  const { x: renderX, y: renderY, r: currentRadius, isGhost } = look;
  if (PhysicsState.isRedMissiles && b.label === "red" && !isGhost) {
    ctx.save();
    let hasTargetInZone = false;
    let aggroRadius = currentRadius * BaseConfig.RED_MISSILE_AGGRO_MULT;
    for (let pb of PhysicsState.balls) {
      if (pb.label === "blue" && !RuleState.ghostRoles.includes("blue")) {
        let dist = Math.hypot(
          b.position.x - pb.position.x,
          b.position.y - pb.position.y
        );
        if (dist <= aggroRadius) {
          hasTargetInZone = true;
          break;
        }
      }
    }

    let pulseAlpha = 0.35 + Math.sin(performance.now() / 200) * 0.05;
    if (hasTargetInZone) {
      ctx.strokeStyle = withAlpha(THEME.red, pulseAlpha + 0.4);
    } else {
      ctx.strokeStyle = withAlpha(THEME.ink, pulseAlpha); // (no blue ball in range)
    }
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.arc(renderX, renderY, aggroRadius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  if (b.isTargeted && !isGhost) {
    ctx.save();
    let pulseAlpha = 0.5 + Math.sin(performance.now() / 150) * 0.3;
    let targetRadius = currentRadius * 1.6;
    ctx.strokeStyle = withAlpha(THEME.red, pulseAlpha);
    ctx.lineWidth = 2.5;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    if (b.isSquare) {
      let hw = targetRadius;
      ctx.translate(renderX, renderY);
      ctx.rotate(b.angle || 0);
      ctx.strokeRect(-hw, -hw, hw * 2, hw * 2);
    } else {
      ctx.arc(renderX, renderY, targetRadius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

}

// Behind a ball: the cue's repulsion waves, and the sticky aura (the cue, or square walls, while things stick)
function drawBallAuras(b, look) {
  const { x: renderX, y: renderY, r: currentRadius, isCue } = look;
  if (PhysicsState.isRepulsive && isCue) {
    let t = performance.now() / 2000;
    ctx.lineWidth = 2;
    for (let j = 0; j < 3; j++) {
      let offset = (t + j / 3) % 1;
      let waveRadius = currentRadius + offset * currentRadius * 6;
      let alpha = 0.6 * (1 - offset);

      ctx.strokeStyle = withAlpha(THEME.blue, alpha);
      ctx.beginPath();
      if (b.isSquare) {
        let hw = waveRadius * 1.1;
        ctx.save();
        ctx.translate(renderX, renderY);
        ctx.rotate(b.angle || 0);
        ctx.strokeRect(-hw, -hw, hw * 2, hw * 2);
        ctx.restore();
      } else {
        ctx.arc(renderX, renderY, waveRadius, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }


  let isStickyAura =
    (PhysicsState.isSticky && isCue) ||
    (PhysicsState.isStickyWalls && b.isSquare);
  if (isStickyAura) {
    ctx.fillStyle = THEME.yellow;
    ctx.beginPath();
    if (b.isSquare) {
      let hw = currentRadius * (b.label === "blue" ? 1.6 : 1.35);
      ctx.save();
      ctx.translate(renderX, renderY);
      ctx.rotate(b.angle || 0);
      ctx.fillRect(-hw, -hw, hw * 2, hw * 2);
      ctx.restore();
    } else {
      ctx.arc(renderX, renderY, currentRadius * 1.35, 0, Math.PI * 2);
      ctx.fill();
    }
  }

}

// The white turret's three legs ("White ball is a turret")
function drawTurretLegs(look) {
  const { x: renderX, y: renderY, r: currentRadius } = look;
  ctx.save();
  ctx.fillStyle = THEME.grey;
  for (let k = 0; k < 3; k++) {
    let a = (k / 3) * Math.PI * 2;
    let legX = renderX + Math.cos(a) * (currentRadius * 0.9);
    let legY = renderY + Math.sin(a) * (currentRadius * 0.9);
    ctx.beginPath();
    ctx.arc(legX, legY, currentRadius * 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// A mine: a black ball with a yellow ring, and a red centre that blinks
function drawMineBody(b, look) {
  const { x: renderX, y: renderY, r: currentRadius } = look;
  // (flat: a black ball with a yellow ring, and a red centre that blinks on and off, faster once it's triggered.
  // It ends where its body does, like every ball.)
  let r = currentRadius + BALL_BORDER_PADDING;
  ctx.fillStyle = THEME.ink;
  ctx.beginPath();
  ctx.arc(renderX, renderY, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = THEME.yellow;
  ctx.lineWidth = Math.max(2, r * 0.14);
  ctx.beginPath();
  ctx.arc(renderX, renderY, r * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  let blinkMs = b.isTriggered ? 120 : 500;
  let isLit = Math.floor(performance.now() / blinkMs) % 2 === 0;
  ctx.fillStyle = isLit ? THEME.red : withAlpha(THEME.red, 0.3);
  ctx.beginPath();
  ctx.arc(renderX, renderY, r * 0.32, 0, Math.PI * 2);
  ctx.fill();
}

// A square ball (blue balls become walls), drawn from its physics outline: jagged while walls split balls
function drawSquareBall(b, look) {
  const { x: renderX, y: renderY, r: currentRadius, isCue, onCooldown, canShoot, roleMark } = look;
  let offsetX = renderX - b.position.x;
  let offsetY = renderY - b.position.y;

  if (RuleState.isWallsSplit) {
    let verts = b.vertices;
    for (let i = 0; i < verts.length; i++) {
      let p1 = { x: verts[i].x + offsetX, y: verts[i].y + offsetY };
      let p2Index = (i + 1) % verts.length;
      let p2 = {
        x: verts[p2Index].x + offsetX,
        y: verts[p2Index].y + offsetY
      };

      if (i === 0) ctx.moveTo(p1.x, p1.y);

      let dx = p2.x - p1.x;
      let dy = p2.y - p1.y;
      let dist = Math.hypot(dx, dy);
      let steps = Math.max(
        3,
        Math.floor(dist / (8 * BaseConfig.CHUNK_SCALE))
      );
      let spikeDepth = Math.min(5 * BaseConfig.CHUNK_SCALE, dist / 5);
      let nx = dy / dist;
      let ny = -dx / dist;

      for (let j = 0; j < steps; j++) {
        let cx2 = p1.x + dx * ((j + 0.5) / steps) + nx * spikeDepth;
        let cy2 = p1.y + dy * ((j + 0.5) / steps) + ny * spikeDepth;
        let cx3 = p1.x + dx * ((j + 1.0) / steps);
        let cy3 = p1.y + dy * ((j + 1.0) / steps);
        ctx.lineTo(cx2, cy2);
        ctx.lineTo(cx3, cy3);
      }
    }
  } else {
    let verts = b.vertices;
    ctx.moveTo(verts[0].x + offsetX, verts[0].y + offsetY);
    for (let j = 1; j < verts.length; j++) {
      ctx.lineTo(verts[j].x + offsetX, verts[j].y + offsetY);
    }
    ctx.closePath();
  }
  ctx.fill();

  let isEqReady =
    isEarthquakeReady();
  // (every wall card triggers on every bounce, so the walls stay armed while any is in play: see WALL CARDS)
  let isWmReady = PhysicsState.isWallMissile;
  let isWbReady = PhysicsState.isWallBullets || RuleState.isWallCashActive || PhysicsState.isWallPocketLightning;

  if (b.label === "blue" && (isEqReady || isWmReady || isWbReady)) {
    let pulseAlpha = ((Math.sin(performance.now() / 300) + 1) / 2) * 0.4;
    ctx.save();
    ctx.fillStyle = withAlpha(THEME.white, pulseAlpha);
    ctx.fill();
    ctx.restore();
  }

  fillBallOverlays(b, isCue, onCooldown, canShoot);

  {
    // (the square is drawn from its physics outline, so its outline goes on the inside: clipped, double width)
    ctx.save();
    ctx.clip();
    ctx.strokeStyle = THEME.ink;
    ctx.lineJoin = "miter";
    ctx.lineWidth = ballOutlineWidth(b) * 2;
    ctx.stroke();
    ctx.restore();
  }
  drawRoleMark(roleMark, renderX, renderY, currentRadius);
}

// A round ball: its body (the split cue's is spiky), the turret's barrel, its outline and role mark, and the 8 ball's 8
function drawRoundBall(b, look) {
  const { x: renderX, y: renderY, r: currentRadius, isCue, isGhost, onCooldown, canShoot, roleMark } = look;
  if (RuleState.isSplitCue && isCue && !b.isWeaponBullet) {
    let numSpikes = 12;
    let spin = b.angle || 0;
    for (let i = 0; i < numSpikes * 2; i++) {
      let r = i % 2 === 0 ? currentRadius * 1.1 : currentRadius * 0.95;
      let a = (i / (numSpikes * 2)) * Math.PI * 2 + spin;
      let px = renderX + Math.cos(a) * r;
      let py = renderY + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  } else {
    // (the physics body is BALL_BORDER_PADDING bigger than the radius: the drawn ball, outline included, ends
    // exactly where the body does, so touching balls look touching)
    ctx.arc(renderX, renderY, currentRadius + BALL_BORDER_PADDING - ballOutlineWidth(b) / 2, 0, Math.PI * 2);
  }

  ctx.fill();

  if (
    !isGhost &&
    RuleState.isTurretWhite &&
    b.label === "white" &&
    UIState.isDragging
  ) {
    let dragDx = UIState.dragStart.x - UIState.smoothedDragPos.x;
    let dragDy = UIState.dragStart.y - UIState.smoothedDragPos.y;
    let aimAngle = Math.atan2(dragDy, dragDx);

    ctx.save();
    ctx.translate(renderX, renderY);
    ctx.rotate(aimAngle);

    ctx.fillStyle = THEME.red;
    ctx.beginPath();
    let tipX = currentRadius * 1.4;
    let tipY = 0;
    let backX = currentRadius * 0.8;
    let backY = currentRadius * 0.4;
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(backX, backY);
    ctx.lineTo(backX, -backY);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  fillBallOverlays(b, isCue, onCooldown, canShoot);

  {
    ctx.strokeStyle = THEME.ink;
    ctx.lineJoin = "miter";
    ctx.lineWidth = ballOutlineWidth(b);
    ctx.stroke();
  }
  // (flat style: no shine; the role is a mark inside the ball)
  drawRoleMark(roleMark, renderX, renderY, currentRadius);

  if (b.configId === "eight_ball" || b.label === "black") {
    ctx.save();
    ctx.translate(renderX, renderY);
    ctx.rotate(b.angle || 0);
    ctx.fillStyle = THEME.white;
    ctx.beginPath();
    ctx.arc(0, 0, currentRadius * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = THEME.ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font =
      "bold " +
      Math.floor(currentRadius * 0.75) +
      "px 'Archivo', sans-serif";
    ctx.fillText("8", 0, currentRadius * 0.05);
    ctx.restore();
  }

}

// The plus on the white ball: black for Resurrect, blue for Absorb, pulsing between them with both
function drawWhiteBallPlus(b, look) {
  const { x: renderX, y: renderY, r: currentRadius, isGhost } = look;
  let hasResurrect = RuleState.canResurrectWhite;
  let hasAbsorb = PhysicsState.isAbsorbBlues;
  if ((hasResurrect || hasAbsorb) && b.label === "white" && !isGhost) {
      ctx.save();

      // (a straight, square-ended plus: black for Resurrect, blue for Absorb, pulsing between them with both)
      let crossColor = THEME.ink;
      if (hasResurrect && hasAbsorb) {
        let t = (Math.sin(performance.now() / 250) + 1) / 2;
        crossColor = mixColors(THEME.ink, THEME.blue, t);
      } else if (hasAbsorb) {
        crossColor = THEME.blue;
      }

      ctx.strokeStyle = crossColor;
      ctx.lineWidth = Math.max(2, currentRadius * 0.28);
      ctx.lineCap = "butt";
      ctx.beginPath();
      let cSize = currentRadius * 0.55;
      ctx.moveTo(renderX - cSize, renderY);
      ctx.lineTo(renderX + cSize, renderY);
      ctx.moveTo(renderX, renderY - cSize);
      ctx.lineTo(renderX, renderY + cSize);
      ctx.stroke();
      ctx.restore();
    }

}

function drawBountyMark(x, y, radius) {
  ctx.save();
  let fontSize = Math.max(10, Math.floor(radius * 0.95));
  ctx.font = "900 " + fontSize + "px 'Archivo', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(2, fontSize * 0.22);
  ctx.strokeStyle = THEME.ink;
  ctx.fillStyle = THEME.yellow;
  let label = "$" + BaseConfig.BLUE_BOUNTY_REWARD;
  ctx.strokeText(label, x, y + 1);
  ctx.fillText(label, x, y + 1);
  ctx.restore();
}

function drawDyingBalls() {
  for (let i = PhysicsState.dyingBalls.length - 1; i >= 0; i--) {
    let db = PhysicsState.dyingBalls[i];

    if (!db.hasPopped) {
      db.hasPopped = true;
      if (db.deathType !== "pocket") {
        AudioSys.playSFX("pop", 0.25, 0.8 + Math.random() * 0.4);
      }
    }

    db.scale += 0.04 * frameScale();
    if (db.scale >= 1.25) {
      db.alpha -= 0.25 * frameScale();
    }

    if (db.alpha <= 0) {
      PhysicsState.dyingBalls.splice(i, 1);
      continue;
    }

    ctx.globalAlpha = db.alpha;
    ctx.fillStyle = db.color;

    let currentRadius = db.radius * db.scale;

    if (db.isSquare) {
      ctx.save();
      ctx.translate(db.x, db.y);
      ctx.rotate(db.angle || 0);
      ctx.beginPath();
      let hw = currentRadius * 1.1;
      ctx.fillRect(-hw, -hw, hw * 2, hw * 2);

      if (db.borderColor) {
        ctx.strokeStyle = db.borderColor;
        ctx.lineWidth = 3 * db.scale;
        ctx.strokeRect(-hw, -hw, hw * 2, hw * 2);
      }
      ctx.restore();
    } else {
      ctx.beginPath();
      ctx.arc(db.x, db.y, currentRadius, 0, Math.PI * 2);
      ctx.fill();

      if (db.borderColor) {
        ctx.strokeStyle = db.borderColor;
        ctx.lineWidth = 3 * db.scale;
        ctx.stroke();
      }
    }
  }
  ctx.globalAlpha = 1.0;
}

function drawRain() {
  if (!DerivedState.isHazardActive("no_fire")) return;

  let zs = PhysicsState.zoomScale || 1.0;
  let time = performance.now() * 0.04;

  ctx.save();
  ctx.strokeStyle = withAlpha(THEME.blue, 0.35);
  ctx.lineWidth = 1.5 * zs;
  ctx.beginPath();

  for (let i = 0; i < 10; i++) {
    let seedX = Math.sin(i * 13.345) * 43758.5453;
    let rX = seedX - Math.floor(seedX);

    let seedY = Math.sin(i * 74.233) * 43758.5453;
    let rY = seedY - Math.floor(seedY);

    let seedS = Math.sin(i * 39.123) * 43758.5453;
    let rSpeed = seedS - Math.floor(seedS);

    let x = rX * WIDTH;
    x = (x - time * 5) % (WIDTH + 100);
    if (x < -50) x += WIDTH + 100;

    let speed = 25 + rSpeed * 20;
    let y = ((rY * HEIGHT + time * speed) % (HEIGHT + 100)) - 50;

    let length = (15 + rSpeed * 15) * zs;
    let dx = -6 * zs;

    ctx.moveTo(x, y);
    ctx.lineTo(x + dx, y + length);
  }
  ctx.stroke();
  ctx.restore();
}

function drawMissiles() {
  ctx.save();

  for (let i = 0; i < PhysicsState.missiles.length; i++) {
    let m = PhysicsState.missiles[i];

    if (!m.targetBall) continue;
    if (!m.originBody && !m.originPos) continue;

    let startX = m.originBody ? m.originBody.position.x : m.originPos.x;
    let startY = m.originBody ? m.originBody.position.y : m.originPos.y;
    let targetX = m.targetBall.position.x;
    let targetY = m.targetBall.position.y;

    if (m.state === "traveling") {
      let t = m.timer / 20.0;
      let currX = startX + (targetX - startX) * t;
      let currY = startY + (targetY - startY) * t;

      let tailT = Math.max(0, t - 0.25);
      let tailX = startX + (targetX - startX) * tailT;
      let tailY = startY + (targetY - startY) * tailT;

      ctx.strokeStyle = `${withAlpha(THEME.ink, 0.8)}`;
      ctx.lineWidth = 8;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      ctx.lineTo(currX, currY);
      ctx.stroke();

      ctx.strokeStyle = THEME.red;
      ctx.lineWidth = 3;
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawPocketMissileZones() {
  if (
    !PhysicsState.pocketMissileZones ||
    PhysicsState.pocketMissileZones.length === 0
  )
    return;
  ctx.save();
  ctx.lineWidth = 2;

  for (const zone of PhysicsState.pocketMissileZones) {
    ctx.setLineDash([8, 8]);
    ctx.strokeStyle = `${withAlpha(THEME.ink, 0.4)}`;
    ctx.beginPath();
    ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
    ctx.stroke();

    if (zone.flashState > 0) {
      ctx.setLineDash([8, 8]);
      ctx.strokeStyle = withAlpha(THEME.red, zone.flashState);
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawLightning() {
  if (UIState.lightningFlashes.length === 0) return;
  ctx.save();
  for (let i = UIState.lightningFlashes.length - 1; i >= 0; i--) {
    let flash = UIState.lightningFlashes[i];
    flash.timer = (flash.timer || 0) + frameScale();

    if (flash.timer <= 4) {
      ctx.strokeStyle = THEME.yellow;
      flash.alpha = 0.33;
    } else {
      flash.alpha -= 0.004 * frameScale();
      ctx.strokeStyle = withAlpha(THEME.yellow, Math.max(0, flash.alpha));
    }

    if (flash.alpha <= 0) {
      UIState.lightningFlashes.splice(i, 1);
      continue;
    }

    ctx.lineWidth = 2.5;
    ctx.lineJoin = "miter";
    ctx.beginPath();
    ctx.moveTo(flash.points[0].x, flash.points[0].y);
    for (let j = 1; j < flash.points.length; j++) {
      ctx.lineTo(flash.points[j].x, flash.points[j].y);
    }
    ctx.stroke();

    if (flash.forks && flash.forks.length > 0) {
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let f = 0; f < flash.forks.length; f++) {
        let fork = flash.forks[f];
        ctx.moveTo(fork[0].x, fork[0].y);
        for (let j = 1; j < fork.length; j++) {
          ctx.lineTo(fork[j].x, fork[j].y);
        }
      }
      ctx.stroke();
    }

    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(flash.points[0].x, flash.points[0].y);
    for (let j = 1; j < flash.points.length; j++) {
      ctx.lineTo(flash.points[j].x, flash.points[j].y);
    }
    ctx.stroke();

    if (flash.forks && flash.forks.length > 0) {
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      for (let f = 0; f < flash.forks.length; f++) {
        let fork = flash.forks[f];
        ctx.moveTo(fork[0].x, fork[0].y);
        for (let j = 1; j < fork.length; j++) {
          ctx.lineTo(fork[j].x, fork[j].y);
        }
      }
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawFire() {
  let hasActive = false;
  for (let i = 0; i < UIState.firePool.length; i++) {
    if (UIState.firePool[i].active) {
      hasActive = true;
      break;
    }
  }
  if (!hasActive) return;

  ctx.save();
  // (drawn normally: an additive blend, from the old glowing fire, washed the flat flames out to white on light tables)

  for (let i = 0; i < UIState.firePool.length; i++) {
    let p = UIState.firePool[i];
    if (!p.active) continue;

    let fs = frameScale();
    p.x += p.vx * fs;
    p.y += p.vy * fs;
    p.life -= p.decay * fs;

    if (p.life <= 0) {
      p.active = false;
      continue;
    }

    // (flat round fire: solid flames, young ones yellow and older ones red, about the size the old glowing sprite was;
    // a flame only fades in the last third of its life)
    ctx.globalAlpha = Math.min(1, p.life * 3) * BaseConfig.FIRE_OPACITY;
    let size = FIRE_SIZE * p.scale * 0.3;
    ctx.fillStyle = p.life > 0.6 ? THEME.yellow : THEME.red;
    ctx.beginPath();
    ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

function drawScorch() {
  if (!UIState.scorchNodes || UIState.scorchNodes.length === 0) return;

  ctx.save();
  ctx.globalCompositeOperation = "source-over";

  for (let i = 0; i < UIState.scorchNodes.length; i++) {
    let node = UIState.scorchNodes[i];
    let alpha = Math.min(1.0, node.life / 300) * BaseConfig.SCORCH_OPACITY;
    ctx.globalAlpha = alpha;

    // (a flat burnt mark: ink, mostly see-through; a fire zone is red, so it reads as fire on the felt)
    ctx.globalAlpha = alpha * (node.isFireZone ? 0.35 : 0.25);
    ctx.fillStyle = node.isFireZone ? THEME.red : THEME.ink;
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.radius * 0.9, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawStormClouds() {
  if (!DerivedState.isLightningActive()) return;

  let zs = PhysicsState.zoomScale || 1.0;
  let time = performance.now() * 0.0005;

  ctx.save();
  ctx.fillStyle = withAlpha(THEME.storm, 0.55);
  ctx.beginPath();

  const numClouds = 32;
  for (let i = 0; i < numClouds; i++) {
    let seed = i * 123.456;
    let r1 = (seed % 10) / 10;
    let r2 = ((seed * 13) % 10) / 10;
    let r3 = ((seed * 17) % 10) / 10;

    let perimeterPos = i / numClouds;
    let cx, cy;

    if (perimeterPos < 0.3) {
      cx = (perimeterPos / 0.3) * WIDTH;
      cy = 0;
    } else if (perimeterPos < 0.5) {
      cx = WIDTH;
      cy = ((perimeterPos - 0.3) / 0.2) * HEIGHT;
    } else if (perimeterPos < 0.8) {
      cx = WIDTH - ((perimeterPos - 0.5) / 0.3) * WIDTH;
      cy = HEIGHT;
    } else {
      cx = 0;
      cy = HEIGHT - ((perimeterPos - 0.8) / 0.2) * HEIGHT;
    }

    let phaseOffset = r1 * Math.PI * 2;
    let wobbleX = Math.cos(time * 0.3 + phaseOffset) * 12 * zs;
    let wobbleY = Math.sin(time * 0.4 + phaseOffset * 1.5) * 12 * zs;

    let baseRadius = (40 + r2 * 35) * zs;
    let pulseRadius =
      baseRadius + Math.sin(time * 0.8 + r3 * Math.PI * 2) * 8 * zs;

    let finalX = cx + wobbleX;
    let finalY = cy + wobbleY;

    ctx.moveTo(finalX + pulseRadius, finalY);
    ctx.arc(finalX, finalY, pulseRadius, 0, Math.PI * 2);
  }

  ctx.fill();
  ctx.restore();
}

function drawClothesline() {
  let reds = PhysicsState.balls.filter(
    (b) => b.label === "red" && !RuleState.ghostRoles.includes(b.label)
  );
  if (reds.length === 0) return;

  let zs = PhysicsState.zoomScale || 1.0;

  ctx.save();

  let brownColor = THEME.ink;

  ctx.strokeStyle = brownColor;
  ctx.lineWidth = 1.5 * zs;
  ctx.lineCap = "round";
  ctx.fillStyle = brownColor;

  if (PhysicsState.isRedClothesline && PhysicsState.clotheslineAnchor) {
    let ax = PhysicsState.clotheslineAnchor.x;
    let ay = PhysicsState.clotheslineAnchor.y;

    for (let red of reds) {
      let bx = red.position.x;
      let by = red.position.y;

      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(ax, ay, 4 * zs, 0, Math.PI * 2);
    ctx.fill();
  }

  if (PhysicsState.isWhiteRedTether) {
    let whites = PhysicsState.balls.filter(
      (b) => b.label === "white" && !RuleState.ghostRoles.includes(b.label)
    );

    for (let white of whites) {
      let ax = white.position.x;
      let ay = white.position.y;

      for (let red of reds) {
        let bx = red.position.x;
        let by = red.position.y;

        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(ax, ay, 4 * zs, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(bx, by, 4 * zs, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  ctx.restore();
}

function drawFelt() {
  ctx.fillStyle = PhysicsState.tableColor;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  drawWinRings(); // (right on the felt, under everything else on the table: see WIN RINGS)

  if (UIState.flashAlpha > 0) {
    ctx.fillStyle = withAlpha(THEME.white, UIState.flashAlpha);
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    UIState.flashAlpha = Math.max(0, UIState.flashAlpha - 0.08 * frameScale());
  }

  if (UIState.lightningScorches && UIState.lightningScorches.length > 0) {
    ctx.save();
    ctx.lineJoin = "miter";
    ctx.lineCap = "round";
    ctx.strokeStyle = withAlpha(THEME.ink, 0.2);

    UIState.lightningScorches.forEach((scorch) => {
      ctx.lineWidth = 4 * (PhysicsState.zoomScale || 1.0);
      ctx.beginPath();
      ctx.moveTo(scorch.points[0].x, scorch.points[0].y);
      for (let j = 1; j < scorch.points.length; j++) {
        ctx.lineTo(scorch.points[j].x, scorch.points[j].y);
      }
      ctx.stroke();

      if (scorch.forks && scorch.forks.length > 0) {
        ctx.lineWidth = 2 * (PhysicsState.zoomScale || 1.0);
        ctx.beginPath();
        for (let f = 0; f < scorch.forks.length; f++) {
          let fork = scorch.forks[f];
          ctx.moveTo(fork[0].x, fork[0].y);
          for (let j = 1; j < fork.length; j++) {
            ctx.lineTo(fork[j].x, fork[j].y);
          }
        }
        ctx.stroke();
      }
    });
    ctx.restore();
  }

  if (PhysicsState.isFrictionless) {
    ctx.save();
    ctx.strokeStyle = withAlpha(THEME.white, 0.03);
    ctx.lineWidth = 25;
    ctx.beginPath();
    for (let i = -HEIGHT; i < WIDTH + HEIGHT; i += 60) {
      ctx.moveTo(i, 0);
      ctx.lineTo(i + HEIGHT, HEIGHT);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawBumpers() {
  ctx.save();

  // (ink, like the rest of the table's frame; red while "Walls are sticky" is in play)
  ctx.fillStyle = PhysicsState.isStickyWalls ? THEME.red : THEME.ink;
  ctx.strokeStyle = ctx.fillStyle;

  ctx.lineWidth = 1;

  let isEqReady =
    isEarthquakeReady();
  // (every wall card triggers on every bounce, so the walls stay armed while any is in play: see WALL CARDS)
  let isWmReady = PhysicsState.isWallMissile;
  let isWbReady = PhysicsState.isWallBullets || RuleState.isWallCashActive || PhysicsState.isWallPocketLightning;
  let isWallTriggerModReady = isEqReady || isWmReady || isWbReady;

  let pulseAlpha = 0;
  if (isWallTriggerModReady) {
    pulseAlpha = ((Math.sin(performance.now() / 300) + 1) / 2) * 0.4;
  }

  for (let w of PhysicsState.walls) {
    if ((w.collisionFilter.category & 0x0002) !== 0 || w.isMontyWall) continue;
    if (w.render && w.render.visible === false) continue; // (e.g. the barrier walls across closed pockets: drawn as barriers instead)

    let parts = w.parts.length > 1 ? w.parts.slice(1) : [w];
    for (let part of parts) {
      ctx.beginPath();
      if (RuleState.isWallsSplit) {
        let verts = part.vertices;
        for (let i = 0; i < verts.length; i++) {
          let p1 = verts[i];
          let p2 = verts[(i + 1) % verts.length];
          if (i === 0) ctx.moveTo(p1.x, p1.y);

          let dx = p2.x - p1.x;
          let dy = p2.y - p1.y;
          let dist = Math.hypot(dx, dy);
          let spikeSpacing = 15 * BaseConfig.CHUNK_SCALE;
          let spikeDepth = 7 * BaseConfig.CHUNK_SCALE;

          if (dist > spikeSpacing * 1.5) {
            let nx = dy / dist;
            let ny = -dx / dist;
            let steps = Math.floor(dist / spikeSpacing);

            for (let j = 0; j < steps; j++) {
              let cx2 = p1.x + dx * ((j + 0.5) / steps) + nx * spikeDepth;
              let cy2 = p1.y + dy * ((j + 0.5) / steps) + ny * spikeDepth;
              let cx3 = p1.x + dx * ((j + 1.0) / steps);
              let cy3 = p1.y + dy * ((j + 1.0) / steps);
              ctx.lineTo(cx2, cy2);
              ctx.lineTo(cx3, cy3);
            }
          } else {
            ctx.lineTo(p2.x, p2.y);
          }
        }
      } else {
        ctx.moveTo(part.vertices[0].x, part.vertices[0].y);
        for (let j = 1; j < part.vertices.length; j++) {
          ctx.lineTo(part.vertices[j].x, part.vertices[j].y);
        }
        ctx.lineTo(part.vertices[0].x, part.vertices[0].y);
      }
      ctx.fill();
      ctx.stroke();

      if (isWallTriggerModReady && pulseAlpha > 0) {
        ctx.save();
        ctx.fillStyle = withAlpha(THEME.ink, pulseAlpha);
        ctx.fill();
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

// Money flyers are page elements on a layer over the whole screen (not canvas drawings), so they can leave the table:
// each starts where the money was earned on the table and arcs to the cash box in the right rail, which bumps when it
// lands (see HUD RAILS).
function getFlyerLayer() {
  let layer = document.getElementById("flyer-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "flyer-layer";
    document.body.appendChild(layer);
  }
  return layer;
}
// A point on the table (table coordinates) in page coordinates
function tableToPage(x, y) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: rect.left + canvas.clientLeft + (x / WIDTH) * canvas.clientWidth,
    y: rect.top + canvas.clientTop + (y / HEIGHT) * canvas.clientHeight
  };
}
// The middle of the cash box in the right rail (or in the top bar, with the hand minimized: see THE MINIMIZED HAND),
// in page coordinates
function getCashBoxPagePoint() {
  for (const box of document.querySelectorAll("#hud-right .hud-cash, #hud-top .hud-cash")) {
    const b = box.getBoundingClientRect();
    if (b.width > 0) return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }
  return tableToPage(WIDTH, 40);
}
function drawCurrencyFlyers() {
  const layer = getFlyerLayer();
  if (!UIState.currencyFlyers || UIState.currencyFlyers.length === 0) {
    if (layer.firstChild) layer.innerHTML = ""; // (flyers cleared elsewhere, like a new table: drop their elements)
    return;
  }
  let now = performance.now();
  let target = getCashBoxPagePoint();

  for (let i = UIState.currencyFlyers.length - 1; i >= 0; i--) {
    let flyer = UIState.currencyFlyers[i];
    let elapsed = now - flyer.startTime;
    let progress = elapsed / flyer.duration;

    if (progress >= 1.0) {
      if (flyer.el) flyer.el.remove();
      UIState.currencyFlyers.splice(i, 1);
      UIState.currencyAnimStart = now;
      continue;
    }
    if (!flyer.el) {
      flyer.el = document.createElement("div");
      flyer.el.className = "money-flyer";
      flyer.el.textContent = `+$${flyer.amount}`;
      layer.appendChild(flyer.el);
    }
    let start = tableToPage(flyer.startX, flyer.startY);
    let ease = progress * progress * (3 - 2 * progress);
    let curX = start.x + (target.x - start.x) * ease;
    let curY = start.y + (target.y - start.y) * ease - Math.sin(progress * Math.PI) * 45; // (a little arc)
    let alpha = progress < 0.15 ? progress / 0.15 : progress > 0.9 ? (1 - progress) / 0.1 : 1.0;
    flyer.el.style.transform = `translate(${curX.toFixed(1)}px, ${curY.toFixed(1)}px) translate(-50%, -50%)`;
    flyer.el.style.opacity = alpha.toFixed(2);
  }
}

// A category's shape (see CARD CATEGORIES) as a path, filled (or, for the cross, stroked) around (cx, cy), g from the
// middle to its edge
function fillCategoryShape(shape, cx, cy, g) {
  ctx.beginPath();
  if (shape === "triangle") {
    ctx.moveTo(cx, cy - g);
    ctx.lineTo(cx + g, cy + g);
    ctx.lineTo(cx - g, cy + g);
    ctx.fill();
  } else if (shape === "circle") {
    ctx.arc(cx, cy, g, 0, Math.PI * 2);
    ctx.fill();
  } else if (shape === "diamond") {
    ctx.moveTo(cx, cy - g);
    ctx.lineTo(cx + g, cy);
    ctx.lineTo(cx, cy + g);
    ctx.lineTo(cx - g, cy);
    ctx.fill();
  } else if (shape === "cross") {
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = g * 0.5;
    ctx.moveTo(cx - g, cy - g);
    ctx.lineTo(cx + g, cy + g);
    ctx.moveTo(cx + g, cy - g);
    ctx.lineTo(cx - g, cy + g);
    ctx.stroke();
  } else {
    ctx.fillRect(cx - g, cy - g, g * 2, g * 2);
  }
}

// ---- SHOP CARDS: the cards for sale lie on the shop's table, each drawn like a card in the hand (see createCardDOM
// and .mod-card in style.css: white with an ink border, the category band with its shape and name, the duration in
// the band's corner, the title), only bigger, tilted and with a hard ink shadow, as if dealt onto the felt (see THE
// SHOP's layout). They're table text, under the pockets and balls (see TABLE LAYERS).
// Only these cards set their title larger than a hand card's (SHOP_CARD_TITLE_PX against 11.5), all at the same size,
// to fill the card: they never show a description, and every title in the game fits at this size. Cards anywhere else
// keep their usual look.
// Drawn in a hand card's own units (SHOP_CARD_W x SHOP_CARD_H: 1 unit = 1 px of a full-size hand card) and scaled up
// to the table. A sold card leaves an empty dashed slot, like an empty hand slot, and its pocket is crossed out.
const SHOP_CARD_W = 115;
const SHOP_CARD_H = 161;
const SHOP_CARD_TITLE_PX = 13;
// pocket (optional): the card's pocket, in the card's own units from its middle ({x, y, r}), for a dead spare shot
// card's note to keep clear of (see below)
function drawShopCard(modState, category, cx, cy, tiltDeg, scale, pocket = null) {
  const cat = CategoryConfig[category] || CategoryConfig.meta;
  const modDef = modState && CardLibrary.find((m) => m.id === modState.id);
  const w = SHOP_CARD_W;
  const h = SHOP_CARD_H;
  const left = -w / 2;
  const top = -h / 2;
  const edge = 3; // (the border: about 2 screen px at the shop's usual size, like a hand card's)
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((tiltDeg * Math.PI) / 180);
  ctx.scale(scale, scale);
  if (!modDef) {
    ctx.strokeStyle = withAlpha(THEME.white, 0.6);
    ctx.lineWidth = edge;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(left + edge / 2, top + edge / 2, w - edge, h - edge);
    ctx.restore();
    return;
  }
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(left + 6.5, top + 6.5, w, h); // (the hard shadow)
  ctx.fillRect(left, top, w, h); // (the border, around the white)
  ctx.fillStyle = THEME.white;
  ctx.fillRect(left + edge, top + edge, w - 2 * edge, h - 2 * edge);

  // the band: the category's color, with an ink edge below it, its shape and its name; the duration in an ink box at
  // its right end
  const x0 = left + edge;
  const y0 = top + edge;
  const innerW = w - 2 * edge;
  const bandH = 20;
  ctx.fillStyle = cat.color;
  ctx.fillRect(x0, y0, innerW, bandH - edge);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(x0, y0 + bandH - edge, innerW, edge);
  const bandMid = y0 + (bandH - edge) / 2;
  ctx.fillStyle = themeTextOn(cat.color);
  fillCategoryShape(cat.shape, x0 + 10, bandMid, 4);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.font = "900 8px 'Archivo', sans-serif";
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0.5px";
  ctx.fillText(cat.name.toUpperCase(), x0 + 18, bandMid + 0.5);
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  ctx.font = "900 12px 'Archivo', sans-serif";
  const ttl = String(modState.ttl);
  const ttlW = Math.max(20, ctx.measureText(ttl).width + 8);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(x0 + innerW - ttlW, y0, ttlW, bandH);
  ctx.fillStyle = THEME.white;
  ctx.textAlign = "center";
  ctx.fillText(ttl, x0 + innerW - ttlW / 2, y0 + bandH / 2 + 0.5);

  // the title, wrapped to the card's width below the band (cut short only if it somehow doesn't fit). A spare shot
  // card that pays nothing (see NO MORE SPARE SHOTS) has its title struck through and a red note under it, as it does
  // in the hand (.dead-card-note in style.css: the note's size, weight and spacing are the same here). The card's
  // pocket sits over one of its bottom corners: under a long title the note would run into it, so there it goes to
  // the card's other side (right-aligned), where the price tag is lower down.
  const padX = 7;
  const lineH = SHOP_CARD_TITLE_PX * 1.12;
  const maxW = innerW - 2 * padX;
  const titleTop = y0 + 26;
  const bottom = top + h - edge - 6;
  const wrapToCard = (text) => {
    let out = [];
    let line = "";
    text.split(" ").forEach((word) => {
      let tryLine = line ? line + " " + word : word;
      if (line && ctx.measureText(tryLine).width > maxW) {
        out.push(line);
        line = word;
      } else {
        line = tryLine;
      }
    });
    if (line) out.push(line);
    return out;
  };
  const isDead = isDeadSpareCard(modState.id);
  const notePx = SHOP_CARD_TITLE_PX * 0.78;
  const noteLineH = notePx * 1.1;
  const noteGap = notePx * 0.3;
  const noteFont = `${DEAD_SPARE_CARD_NOTE_WEIGHT} ${notePx}px 'Archivo', sans-serif`;
  const noteSpacing = (notePx * 0.04).toFixed(2) + "px";
  let noteLines = [];
  if (isDead) {
    ctx.font = noteFont;
    if ("letterSpacing" in ctx) ctx.letterSpacing = noteSpacing;
    noteLines = wrapToCard(DEAD_SPARE_CARD_NOTE.toUpperCase());
    if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  }
  const noteH = noteLines.length ? noteGap + noteLines.length * noteLineH : 0;
  const maxLines = Math.max(1, Math.floor((bottom - noteH - titleTop) / lineH));
  ctx.font = "bold " + SHOP_CARD_TITLE_PX + "px 'Archivo', sans-serif";
  let lines = wrapToCard(parseCardTextPlain(modDef.title, modState));
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(last + "...").width > maxW) last = last.slice(0, -1);
    lines[maxLines - 1] = last.trimEnd() + "...";
  }
  ctx.fillStyle = THEME.ink;
  ctx.textAlign = "left";
  lines.forEach((text, k) => {
    let y = titleTop + lineH * (k + 0.5);
    ctx.fillText(text, x0 + padX, y);
    if (isDead) ctx.fillRect(x0 + padX, y + SHOP_CARD_TITLE_PX * 0.04 - 1, ctx.measureText(text).width, 2); // (the strike)
  });
  if (isDead) {
    ctx.font = noteFont;
    if ("letterSpacing" in ctx) ctx.letterSpacing = noteSpacing;
    ctx.fillStyle = THEME.red;
    let noteTop = titleTop + lineH * lines.length + noteGap;
    let noteW = Math.max(...noteLines.map((text) => ctx.measureText(text).width));
    const leftX = x0 + padX;
    const rightX = x0 + innerW - padX;
    // (how far the note, from x1 to x2, keeps from the pocket's edge: from the nearest point of its box)
    const pocketClearance = (x1, x2) => {
      if (!pocket) return Infinity;
      let nx = Math.max(x1, Math.min(pocket.x, x2));
      let ny = Math.max(noteTop, Math.min(pocket.y, noteTop + noteLines.length * noteLineH));
      return Math.hypot(pocket.x - nx, pocket.y - ny) - pocket.r;
    };
    // (left, as in the hand, unless that comes within 3 of the pocket and the right keeps further away)
    let leftClear = pocketClearance(leftX, leftX + noteW);
    let alignRight = leftClear < 3 && pocketClearance(rightX - noteW, rightX) > leftClear;
    ctx.textAlign = alignRight ? "right" : "left";
    noteLines.forEach((text, k) => ctx.fillText(text, alignRight ? rightX : leftX, noteTop + noteLineH * (k + 0.5)));
    ctx.textAlign = "left";
    if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  }
  ctx.restore();
}

// A price on a yellow tag with an ink edge, like a sticker: centred on (cx, cy), tilted tiltDeg (degrees, clockwise),
// at size 1 for the shop's usual table. Returns the tag's width.
function drawShopTag(text, cx, cy, tiltDeg, size) {
  const px = 16 * size;
  const edge = 2.6 * size;
  ctx.save();
  ctx.font = "900 " + px + "px 'Archivo', sans-serif";
  const w = ctx.measureText(text).width + 18 * size + 2 * edge;
  const h = px * 1.3 + 2 * size + 2 * edge;
  ctx.translate(cx, cy);
  ctx.rotate((tiltDeg * Math.PI) / 180);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(-w / 2, -h / 2, w, h);
  ctx.fillStyle = THEME.yellow;
  ctx.fillRect(-w / 2 + edge, -h / 2 + edge, w - 2 * edge, h - 2 * edge);
  ctx.fillStyle = THEME.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 0, 1 * size);
  ctx.restore();
  return w;
}

// The shop's table text (see THE SHOP's layout): the cards for sale, and every pocket's label and price. Everything is
// placed and sized in the layout's units (shopUnit), not by zs.
function drawShopOverlays(zs) {
  ctx.textBaseline = "alphabetic";
  if (!RuleState.isShopActive) return;

  const pricing = DerivedState.getShopPricing();
  const scrapReward = DerivedState.getScrapReward(true);
  const size = shopUnit(1);
  const u = shopUnit;
  const font = (px, weight = "bold") => weight + " " + px * size + "px 'Archivo', sans-serif";

  ctx.save();

  // The cards, then their price tags over them
  SHOP_LAYOUT.cards.forEach((card) => {
    const modState = CardState.shopMods[SHOP_CARD_CATEGORIES.indexOf(card.category)];
    const scale = SHOP_LAYOUT.cardScale * size;
    // (its pocket in the card's own units, turned with the card: see drawShopCard)
    const a = (-card.tilt * Math.PI) / 180;
    const dx = (card.pocket.x - card.x) / SHOP_LAYOUT.cardScale;
    const dy = (card.pocket.y - card.y) / SHOP_LAYOUT.cardScale;
    const pocket = {
      x: dx * Math.cos(a) - dy * Math.sin(a),
      y: dx * Math.sin(a) + dy * Math.cos(a),
      r: getPocketRadius({ type: shopCardPocketType(card.category) }) / scale
    };
    drawShopCard(modState, card.category, u(card.x), u(card.y), card.tilt, scale, pocket);
  });
  SHOP_LAYOUT.cards.forEach((card) => {
    const modState = CardState.shopMods[SHOP_CARD_CATEGORIES.indexOf(card.category)];
    drawShopTag(modState ? `$${pricing.randomModCost}` : "Sold out", u(card.tag.x), u(card.tag.y), card.tag.tilt, size);
  });

  // The exit's label, beside it
  ctx.fillStyle = THEME.white;
  ctx.font = font(16);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Exit", u(SHOP_LAYOUT.exit.x + 48), u(SHOP_LAYOUT.exit.y));

  // Each service's label, beside its pocket towards the middle, its lines centred on the pocket's height: the name,
  // a small note under some, and the price on a tag
  const labels = {
    shop_top_up: ["Recharge a card", `(to ${getCurrentMaxTtl()})`, `$${pricing.topUpCost}`],
    shop_scrap: ["Sell a card", null, `+$${scrapReward}`],
    // (Endless after Lap 1: out of stock, see NO MORE SPARE SHOTS)
    shop_spare: areSparesClosed()
      ? ["+1 spare shot", "(none after Lap 1)", "Out of stock"]
      : ["+1 spare shot", null, `$${pricing.spareCost}`],
    shop_ban: ["+1 ban slot", `(${RuleState.bannedCards.length} of ${getMaxBans()} used)`, `$${pricing.banSlotCost}`]
  };
  const NAME_LINE = 19.5;
  const NOTE_LINE = 16;
  const TAG_ROW = 33; // (a little gap, then the tag)
  SHOP_LAYOUT.services.forEach((service) => {
    const [name, note, price] = labels[service.type];
    const isLeft = service.x < BaseConfig.BASE_WIDTH / 2;
    const x = u(service.x + (isLeft ? 44 : -44)); // (the label's near edge, just clear of the pocket)
    let y = u(service.y) - u(NAME_LINE + (note ? NOTE_LINE : 0) + TAG_ROW) / 2;
    ctx.textAlign = isLeft ? "left" : "right";
    ctx.fillStyle = THEME.white;
    ctx.font = font(16);
    ctx.fillText(name, x, y + u(NAME_LINE / 2));
    y += u(NAME_LINE);
    if (note) {
      ctx.fillStyle = withAlpha(THEME.white, 0.85);
      ctx.font = font(13, "normal");
      ctx.fillText(note, x, y + u(NOTE_LINE / 2));
      y += u(NOTE_LINE);
    }
    // (the tag lines up with the label's near edge)
    ctx.font = "900 " + 16 * size + "px 'Archivo', sans-serif";
    const tagW = ctx.measureText(price).width + u(18 + 5.2);
    drawShopTag(price, x + (isLeft ? tagW / 2 : -tagW / 2), y + u(5 + 14), service.tagTilt, size);
  });

  ctx.restore();
  ctx.textBaseline = "alphabetic";
}

// Splits text into lines no wider than maxW in the canvas's current font (whole words; a single word too long for a
// line gets a line of its own)
function wrapCanvasText(text, maxW) {
  let lines = [];
  let line = "";
  text.split(" ").forEach((word) => {
    let next = line ? line + " " + word : word;
    if (line && ctx.measureText(next).width > maxW) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  });
  if (line) lines.push(line);
  return lines;
}

function drawGameStats(zs, baseY) {
  // The spare shots, the hazards and "Blue balls left" are in the rails beside the table (see HUD RAILS). Only the
  // "Next hazard" preview, an occasional sentence, stays on the table.
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = withAlpha(THEME.ink, 0.85);
  ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";
  let hazardY = baseY + 26 * zs;
  if (!RuleState.isShopActive) {
    if (RuleState.previewedNextHazard || Array.isArray(RuleState.previewedNextHazards)) {
      let nextHazardStr = "None";
      if (isVaultModeRun() && Array.isArray(RuleState.previewedNextHazards)) {
        // (Vault Mode: the next tier's hazard offers, see VAULT MODE'S HAZARD PICKS)
        nextHazardStr = describeVaultHazardOffers(RuleState.previewedNextHazards, getTierIndex() + 1);
      } else if (Array.isArray(RuleState.previewedNextHazards)) {
        let names = RuleState.previewedNextHazards.filter(Boolean).map(hazardTitleWithBan);
        nextHazardStr = names.length ? names.join(" & ") : "None";
      } else if (RuleState.previewedNextHazard === "Assorted") {
        nextHazardStr = "Assorted, two at a time";
      } else if (RuleState.previewedNextHazard === "None") {
        nextHazardStr = "No more hazards";
      } else {
        nextHazardStr = hazardTitle(RuleState.previewedNextHazard);
      }
      let nextHazardText = `Next hazard${nextHazardStr.includes(" & ") ? "s" : ""}: ${nextHazardStr}`;
      // (one line if it fits; two hazards with long names wrap onto more lines instead of running off the table)
      let lines = wrapCanvasText(nextHazardText, WIDTH - 60 * zs);
      lines.forEach((text, i) => {
        if (i > 0) hazardY += 17 * zs;
        ctx.fillText(text, WIDTH / 2, hazardY);
      });
    }
  }
  UIState.tableTextBottom = hazardY; // (where the hazard lines end, see drawOverlayText)

  if (RuleState.isShopActive) {
    ctx.restore();
    return;
  }

  if (RuleState.isShowInfoActive) {
    ctx.textAlign = "center";
    ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";
    let curY = hazardY + 26 * zs;
    let lineHeight = 18 * zs;
    let maxTextW = WIDTH - 60 * zs;

    const truncate = (str, w) => {
      if (ctx.measureText(str).width <= w) return str;
      let res = str;
      while (ctx.measureText(res + "...").width > w && res.length > 0)
        res = res.slice(0, -1);
      return res + "...";
    };

    const drawLine = (label, val, y) => {
      let shiftX = WIDTH / 2 + 35 * zs;
      ctx.textAlign = "right";
      ctx.fillStyle = withAlpha(THEME.ink, 0.85);
      ctx.fillText(label, shiftX - 6 * zs, y);
      ctx.textAlign = "left";
      ctx.fillStyle = withAlpha(THEME.ink, 0.95);
      ctx.fillText(
        truncate(val.toString(), WIDTH - shiftX - 10 * zs),
        shiftX + 6 * zs,
        y
      );
    };

    let scoreLive = RuleState.currentStage;
    let totalShotsLive = RuleState.shots + RuleState.currentStageShots;
    let avgShotsNum =
      scoreLive > 0 ? (totalShotsLive / scoreLive).toFixed(2) : "0";

    drawLine("Avg shots per tbl (this run):", avgShotsNum, curY);
    curY += lineHeight;

    let avgMs =
      GlobalStats.runsWon > 0
        ? GlobalStats.winningRunTimeMs / GlobalStats.runsWon
        : 0;
    let timeStr = formatRunTime(avgMs);

    let wlRatio =
      GlobalStats.runsLost === 0
        ? GlobalStats.runsWon.toFixed(2)
        : (GlobalStats.runsWon / GlobalStats.runsLost).toFixed(2);

    let allModsWithCounts = CardLibrary.filter(
      (modDef) => modDef.category !== "ban_me"
    ).map((modDef) => ({
      id: modDef.id,
      title: modDef.title,
      count: GlobalStats.globalModPicks[modDef.id] || 0
    }));

    allModsWithCounts.sort((a, b) => b.count - a.count);

    let mostPicked = "None",
      leastPicked = "None";
    if (allModsWithCounts.length > 0 && allModsWithCounts[0].count > 0) {
      mostPicked = `${allModsWithCounts[0].title} (${allModsWithCounts[0].count}x)`;
    }
    if (allModsWithCounts.length > 0) {
      let least = allModsWithCounts[allModsWithCounts.length - 1];
      leastPicked = `${least.title} (${least.count}x)`;
    }

    let winTickEntries = Object.entries(GlobalStats.winningModTicks).sort(
      (a, b) => b[1] - a[1]
    );
    let top3 = winTickEntries.slice(0, 3).map((e) => {
      let def = CardLibrary.find((m) => m.id === e[0]);
      return def ? def.title : e[0];
    });

    drawLine("Avg run time (wins only):", timeStr, curY);
    curY += lineHeight;
    drawLine("Win/Loss ratio:", wlRatio, curY);
    curY += lineHeight;

    let highScoreText =
      GlobalStats.highScore > 0 ? GlobalStats.highScore.toString() : "N/A";
    drawLine("High score:", highScoreText, curY);
    curY += lineHeight;

    drawLine(
      "Most blues destroyed (1 tbl):",
      GlobalStats.maxBluesDestroyedOneTable,
      curY
    );
    curY += lineHeight;

    drawLine(
      "Most cash earned (1 run):",
      `$${GlobalStats.maxCurrencyEarnedOneRun}`,
      curY
    );
    curY += lineHeight;

    drawLine("Largest crystal sold:", `$${GlobalStats.maxCrystalSold}`, curY);
    curY += lineHeight;

    drawLine("Largest crystal grown:", `$${GlobalStats.maxCrystalSeen}`, curY);
    curY += lineHeight;

    let trivPct =
      GlobalStats.triviaAttempts > 0
        ? Math.round(
            (GlobalStats.triviaCorrect / GlobalStats.triviaAttempts) * 100
          )
        : 0;
    drawLine("Trivia correct:", `${trivPct}%`, curY);
    curY += lineHeight;

    let montyPct =
      GlobalStats.montyAttempts > 0
        ? Math.round(
            (GlobalStats.montyCorrect / GlobalStats.montyAttempts) * 100
          )
        : 0;
    drawLine("Monty Hall wins:", `${montyPct}%`, curY);
    curY += lineHeight * 1.5;

    ctx.textAlign = "center";
    ctx.fillStyle = withAlpha(THEME.ink, 0.85);
    ctx.fillText("Most Taken Card:", WIDTH / 2, curY);
    curY += lineHeight;
    ctx.fillStyle = withAlpha(THEME.ink, 0.95);
    ctx.fillText(truncate(mostPicked, maxTextW), WIDTH / 2, curY);
    curY += lineHeight * 1.5;

    ctx.fillStyle = withAlpha(THEME.ink, 0.85);
    ctx.fillText("Least Taken Card:", WIDTH / 2, curY);
    curY += lineHeight;
    ctx.fillStyle = withAlpha(THEME.ink, 0.95);
    ctx.fillText(truncate(leastPicked, maxTextW), WIDTH / 2, curY);
    curY += lineHeight * 1.5;

    ctx.fillStyle = withAlpha(THEME.ink, 0.85);
    ctx.fillText("Top 3 Cards (Winning Runs):", WIDTH / 2, curY);
    curY += lineHeight;
    ctx.fillStyle = withAlpha(THEME.ink, 0.95);

    if (top3.length === 0) {
      ctx.fillText("None", WIDTH / 2, curY);
    } else {
      top3.forEach((t, i) => {
        ctx.fillText(`${i + 1}. ${truncate(t, maxTextW)}`, WIDTH / 2, curY);
        curY += lineHeight;
      });
    }
  }
  ctx.restore();
}

// How wide a line of table text may be: its usual margins, but always clear of the pockets on the side rails
// (larger pockets reach further in), since pockets are drawn over the table text (see TABLE LAYERS)
function tableTextMaxWidth(zs, margins) {
  let reach = 0;
  PhysicsState.activePockets.forEach((p) => {
    const onSideRail = (Math.abs(p.x) < 1 || Math.abs(p.x - WIDTH) < 1) && p.y > 1 && p.y < HEIGHT - 1;
    if (onSideRail && !p.type.startsWith("shop")) reach = Math.max(reach, getPocketRadius(p));
  });
  return Math.min(WIDTH - margins * zs, WIDTH - 2 * (reach + 8 * zs));
}

// ---- HOW TO PLAY: behind the main menu's "How to play" button (see showHowToPlay), a tab for each game mode, in the
// main menu's colors and shapes (MAIN_MENU_MODES): Vault Mode on the left, Classic in the middle (where it opens), and
// Endless on the right. Classic's is what used to be the tutorial printed on tables 1 to 5 (tables 1 to 5 show tips like
// every other table). Vault Mode's and Endless's say how they differ from Classic. Every number is read from the game's
// own values (VAULT_MODE_TIERS, ENDLESS_START, the LAP_ constants...) when the box opens, so changing one changes the
// text. A tab's items: a string is a bullet; { lead } a line above the bullets after it; { tip } a note at the end.
// (v51: Endless's was a single tip, far longer than the others, shown on the tables; and How to play had Classic's
// only. v52: Vault Mode's and Endless's rewritten as how they differ from Classic.)
const HOW_TO_PLAY_TABS = ["vault", "classic", "endless"];
const HOW_TO_PLAY_TAB_NAMES = { vault: "Vault", classic: "Classic", endless: "Endless" };
function getHowToPlay() {
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const signed = (n) => (n >= 0 ? `+${n}` : `${n}`);
  const classicTiers = BaseConfig.FINAL_STAGE / TABLES_PER_TIER;
  const vaultTiers = VAULT_MODE_TIERS.handSlots.length;
  // (a Vault Mode value by tier: the same throughout, a steady climb, or each tier's)
  const vaultClimb = (values) => {
    let steps = values.slice(1).map((v, i) => v - values[i]);
    if (steps.every((d) => d === 0)) return { same: values[0] };
    if (steps.every((d) => d === steps[0])) return { start: values[0], step: steps[0] };
    return { list: values.join(", ") };
  };
  const slots = vaultClimb(VAULT_MODE_TIERS.handSlots);
  const cap = vaultClimb(VAULT_MODE_TIERS.durationCaps);
  const slotsLine = slots.same
    ? `Start with all ${slots.same} hand slots unlocked`
    : slots.step
      ? `Start with ${plural(slots.start, "hand slot")}, ${signed(slots.step)} each Tier`
      : `Hand slots by Tier: ${slots.list}`;
  const capLine = cap.same
    ? `Duration cap stays at ${cap.same}`
    : cap.step
      ? `Duration cap starts at ${cap.start} and goes up by ${signed(cap.step)} each Tier`
      : `Duration cap by Tier: ${cap.list}`;
  // (the lap Endless from the menu starts on, counted from 1: getLapOf counts only during an Endless run)
  const menuLap = Math.floor((ENDLESS_START.table - 1) / TABLES_PER_LAP) + 1;
  const lastChoiceLap = LAP_CHOICE_LAPS + 1;
  return {
    classic: [
      "Drag anywhere to shoot the white cue ball. Pocket the red target ball to win, and avoid pocketing the blue penalty balls.",
      "Each table comes with a new card that changes the rules of the game. Press the Take button to use it with more tables.",
      "Each card has a random duration, which is the number of tables it will stay in your hand before it leaves.",
      "Lots of cards can destroy blue balls, which will earn cash to be spent in the shop.",
      "If you take a shot that doesn't pocket a target ball or destroy a blue ball, it will consume one of your Spare Shots. If you run out, game over.",
      `Win by beating Table ${BaseConfig.FINAL_STAGE}.`
    ],
    vault: [
      { lead: "Same rules as Classic, except the following:" },
      `${vaultTiers} Tiers (${VAULT_MODE_FINAL_STAGE} tables) instead of ${classicTiers} Tiers (${BaseConfig.FINAL_STAGE} tables)`,
      `Bonus slot will be ${STASH_ABILITY_DEFS.vault.name}; you choose the card to put there`,
      "No more Tier rewards",
      slotsLine,
      capLine,
      "You choose the hazards for each Tier"
    ],
    endless: [
      `You can play Endless by finishing a Classic run and choosing "Keep Going" (which counts as Lap 1) or by choosing Endless, which starts from Lap ${menuLap}. A Lap is just Tiers 1 through ${TIERS_PER_LAP}, repeating.`,
      { lead: "Same rules as Classic, except the following:" },
      `The start of each Lap removes your cards and lets you choose 1 new card (out of ${LAP_CARD_CHOICES}) to start with`,
      `You start with ${plural(ENDLESS_START.spares, "spare shot")} and cannot gain more`,
      `You start with $${ENDLESS_START.cash}`,
      `Each Lap raises every Tier's blue ball cap by ${signed(LAP_BLUE_CAP_STEP)}`,
      `Each Lap raises the Shop prices (and the Ban and Take costs) by ${Math.round(LAP_SHOP_PRICE_STEP * 100)}%`,
      `Each Lap adds ${signed(LAP_HAZARD_STEP)} ${LAP_HAZARD_STEP === 1 ? "hazard" : "hazards"} to every Tier`,
      `Each Lap you choose a helpful Perk and your starting Hazards (from Lap ${lastChoiceLap + 1} on, you get +$${LAP_LATE_CASH} instead, and the hazards are random)`,
      { tip: `If you start with Classic and choose "Keep Going", you begin Lap ${menuLap} with all your spares and cash` }
    ]
  };
}

function drawTip(zs, baseY) {
  if (RuleState.isShopActive || RuleState.isShowInfoActive) return;

  if (!RuleState.currentTip) {
    // (Vault Mode: the tips about Classic's tiers are left out, and its own are added, see GAME MODES)
    let tips = isVaultModeRun()
      ? GameTips.filter((t) => !CLASSIC_ONLY_TIP_WORDS.some((w) => t.includes(w))).concat(VAULT_MODE_TIPS)
      : GameTips;
    let selectedTip = tips[Math.floor(Math.random() * tips.length)];

    let metaCount = CardLibrary.filter((m) => m.category === "meta").length;
    let utilityCount = CardLibrary.filter(
      (m) => m.category === "utility"
    ).length;
    let moneyCount = CardLibrary.filter(
      (m) => m.category === "money"
    ).length;
    let antiBlueCount = CardLibrary.filter(
      (m) => m.category === "anti_blue"
    ).length;
    let whiteCount = CardLibrary.filter(
      (m) => m.category === "ban_me"
    ).length;

    selectedTip = selectedTip.replace("{MOD_COUNT}", CardLibrary.length);
    selectedTip = selectedTip.replace("{META_COUNT}", metaCount);
    selectedTip = selectedTip.replace("{UTILITY_COUNT}", utilityCount);
    selectedTip = selectedTip.replace("{MONEY_COUNT}", moneyCount);
    selectedTip = selectedTip.replace("{ANTI_BLUE_COUNT}", antiBlueCount);
    selectedTip = selectedTip.replace("{WHITE_COUNT}", whiteCount);
    selectedTip = selectedTip.replace("{HAZARD_COUNT}", HazardLibrary.length);
    selectedTip = selectedTip.replace("{TIER_BAG}", describeTierRewardBag()); // (see THE TIER REWARD BAG)

    RuleState.currentTip = selectedTip;
  }

  ctx.save();
  ctx.fillStyle = withAlpha(THEME.ink, 0.85);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";

  let maxWidth = tableTextMaxWidth(zs, 60);
  let text = RuleState.currentTip;

  let words = text.split(" ");
  let lines = [];
  let currentLine = words[0] || "";

  for (let j = 1; j < words.length; j++) {
    let word = words[j];
    let width = ctx.measureText(currentLine + " " + word).width;
    if (width < maxWidth) {
      currentLine += " " + word;
    } else {
      lines.push(currentLine);
      currentLine = word;
    }
  }
  if (currentLine) lines.push(currentLine);

  let lineHeight = 20 * zs;
  let totalHeight = (lines.length + 1) * lineHeight;

  let shots = Math.max(0, RuleState.shotsRemaining);
  let maxCols = 9;
  let rows = Math.ceil(shots / maxCols) || 1;
  const isFirstShotFreeActive = DerivedState.isFirstShotFreeActive();
  if (shots === 0 && !isFirstShotFreeActive) rows = 1;
  let scale = rows === 1 ? 1.0 : rows === 2 ? 0.75 : 0.6;
  let spacingY = 12 * zs * scale;
  let startYStats = baseY + 42 * zs - ((rows - 1) * spacingY) / 2;
  let hazardY = startYStats + Math.max(0, rows - 1) * spacingY + 28 * zs;
  hazardY = Math.max(hazardY, (UIState.tableTextBottom || 0) + 10 * zs); // (below where the hazard lines really end)

  let bansY = HEIGHT - 45 * zs;
  let startY = hazardY + (bansY - hazardY) / 2 - totalHeight / 2 + 20 * zs;

  ctx.fillText("Tip:", WIDTH / 2, startY);

  for (let j = 0; j < lines.length; j++) {
    ctx.fillText(lines[j], WIDTH / 2, startY + (j + 1) * lineHeight);
  }

  ctx.restore();
}

// ---- After you take a shot, cards that let you do something while the balls are still moving say so:
// "You can shoot again" (cue ball can be shot again while moving) and "Hold to stop the balls" (tap and hold to stop
// balls). The hint sits in the middle of the table where the tips go (covering them for the moment), printed on the
// felt under the balls so it never hides one.
function getShotHintLines() {
  if (RuleState.isShopActive || UIState.isTransitioning || UIState.isPostWinPlayout) return [];
  if (!PhysicsState.shotInFlight || isTableResting()) return [];
  let lines = [];
  let shooters = DerivedState.getActiveShooters();
  if (
    RuleState.canShootMoving &&
    !UIState.isDragging &&
    shooters.some((s) => s.speed > 0.2) &&
    canTakeShot(shooters)
  ) {
    let left = BaseConfig.MOVING_RESHOTS - (PhysicsState.movingReshotsUsed || 0);
    lines.push(`You can shoot again (${left} left)`);
  }
  if (PhysicsState.isHoldStopAll && !UIState.isPointerDown) {
    lines.push("Hold to stop the balls");
  }
  return lines;
}
function drawShotHint(zs, baseY) {
  let lines = getShotHintLines();
  if (lines.length === 0) return;
  // the same middle spot as the tip: halfway between the hazard line and the bans line
  let shots = Math.max(0, RuleState.shotsRemaining);
  let rows = Math.ceil(shots / 9) || 1;
  if (shots === 0 && !DerivedState.isFirstShotFreeActive()) rows = 1;
  let rowScale = rows === 1 ? 1.0 : rows === 2 ? 0.75 : 0.6;
  let spacingY = 12 * zs * rowScale;
  let startYStats = baseY + 42 * zs - ((rows - 1) * spacingY) / 2;
  let hazardY = startYStats + Math.max(0, rows - 1) * spacingY + 28 * zs;
  hazardY = Math.max(hazardY, (UIState.tableTextBottom || 0) + 10 * zs); // (below where the hazard lines really end)
  let bansY = HEIGHT - 45 * zs;
  let centerY = hazardY + (bansY - hazardY) / 2;

  ctx.save();
  ctx.font = "bold " + Math.floor(16 * zs) + "px 'Archivo', sans-serif";
  let lineH = 22 * zs;
  let padX = 18 * zs;
  let padY = 10 * zs;
  let w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + padX * 2;
  let h = lines.length * lineH + padY * 2;
  let x = WIDTH / 2 - w / 2;
  let y = centerY - h / 2;
  // With the dark-table hazard the table text is drawn above the balls: never let the hint cover a ball there
  if (
    DerivedState.isHazardActive("lights_out") &&
    PhysicsState.balls.some(
      (b) =>
        !b.isWeaponBullet &&
        b.position.x + b.customRadius > x &&
        b.position.x - b.customRadius < x + w &&
        b.position.y + b.customRadius > y &&
        b.position.y - b.customRadius < y + h
    )
  ) {
    ctx.restore();
    return;
  }
  let r = Math.min(h / 2, 16 * zs);
  ctx.fillStyle = withAlpha(THEME.ink, 0.88);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.fill();
  // only the text pulses, gently
  ctx.globalAlpha = 0.6 + 0.4 * (0.5 + 0.5 * Math.sin(performance.now() / 320));
  ctx.fillStyle = THEME.white;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, WIDTH / 2, y + padY + lineH * (i + 0.5)));
  ctx.restore();
}
// (With the hand minimized the rails are hidden and the same numbers are drawn in a bar across the top instead: see
// THE MINIMIZED HAND, after updateHudRails.)
// ---- HUD RAILS: the game's numbers live in two narrow rails beside the table, off the felt (index.pen.html #hud-left
// and #hud-right). Left: the tier (in a square of its table color), the table number, spare shots, and the hazards in
// effect as vertical strips (a slot emptied by a ban shows struck through). Right: cash (with cash banked on this table
// and any income multiplier), bans, blue balls left (the destroy-all-blues card), the trick-shot badge (only after a
// trick shot) and fast-forward. Checked every frame, rebuilt only when something shown changes. What stays on the
// table: notifications, the tip, the shot hint, "Next hazard", prompts, trivia, the shop's cards and
// labels, and the
// crystal with its value (see THE CRYSTAL).
let hudRailsKey = "";
// Tapping a hazard strip opens it in full, like tapping a card: its name, what it does, and whether it's ignored or
// banned on this table
// from: the hazard a shuffle swapped this one in for (see updateHudRails), if it was shuffled
// A hazard's description as shown to players, with its numbers filled in for this run ("The Take button costs cash":
// the keep cost, and its top price, which is Tier 3's in Vault Mode)
function getHazardDescription(id) {
  const def = HazardLibrary.find((h) => h.id === id);
  let tip = def && def.description ? def.description : "";
  if (id === "paid_keeps") {
    const tiers = getRunTierCount();
    tip = tip.replace("$X", `$${DerivedState.getKeepCost()}`);
    // (its top price: the last tier's, which a run with no last table doesn't have)
    if (hasFinalStage()) tip = tip.replace("up to $5 in Tier 5", `up to $${tiers} in Tier ${tiers}`);
  }
  return tip;
}
function showHazardInfo(id, state, from) {
  const modal = document.getElementById("tip-modal");
  const content = document.getElementById("tip-modal-content");
  if (!modal || !content) return;
  const def = HazardLibrary.find((h) => h.id === id);
  let tip = getHazardDescription(id);
  modal.querySelector("h3").textContent = "Hazard";
  modal.querySelector(".dev-menu-header").style.background = state === "active" ? THEME.red : THEME.grey;
  content.innerHTML = "";
  const name = document.createElement("div");
  name.style.cssText = "font-size: 18px; font-weight: 900; line-height: 1.2;";
  name.textContent = hazardTitle(id);
  content.appendChild(name);
  if (tip) {
    const t = document.createElement("div");
    t.style.cssText = `margin-top: 8px; color: ${THEME.grey};`;
    t.innerHTML = tip;
    content.appendChild(t);
  }
  if (state === "active" && from) {
    const st = document.createElement("div");
    st.style.cssText = "margin-top: 10px; font-weight: 900;";
    st.textContent = `Shuffled in for this table, in place of: ${hazardTitle(from)}.`;
    content.appendChild(st);
  }
  if (state !== "active") {
    const st = document.createElement("div");
    st.style.cssText = "margin-top: 10px; font-weight: 900;";
    st.textContent =
      state === "ignored"
        ? "Ignored on this table: it was shuffled away."
        : state === "soaked"
          ? `Ignored on this table: ${STASH_ABILITY_DEFS.sponge.name} soaked it up.`
          : "Banned: it no longer applies.";
    content.appendChild(st);
  }
  modalOverlay.style.display = "block";
  modal.style.display = "flex";
}
document.addEventListener("click", (e) => {
  const strip = e.target.closest && e.target.closest("#hud-left .hud-hazard, #hud-strip .strip-hazard");
  if (strip) showHazardInfo(strip.dataset.hazard, strip.dataset.state, strip.dataset.from);
  const listBtn = e.target.closest && e.target.closest(".hud-list-btn");
  if (listBtn) {
    if (listBtn.dataset.list === "howto") showHowToPlay(); // (the main menu's, see THE MAIN MENU)
    else if (listBtn.dataset.list === "stats") showLifetimeStats(); // (the main menu's too)
    else showRunList(listBtn.dataset.list);
  }
});

// ---- THE RUN'S LISTS: the hazards seen so far this run (banned ones stay on it, marked "(banned)"), the cards banned,
// and the cards destroyed (by "Skipped cards are destroyed", The Shredder, The Breaker...). In the shop they're buttons
// in the rails beside the table, "Hazards so far", "Destroyed cards" (once a card has been destroyed) and "Banned
// cards" (see updateHudRails), each opening its list in the same box as a hazard's.
function getRunHazardLines() {
  let ids = [...RuleState.runHazards, ...RuleState.bannedHazards.filter((id) => !RuleState.runHazards.includes(id))];
  return ids
    .map((id) => HazardLibrary.find((m) => m.id === id))
    .filter(Boolean)
    .map((h) => h.title + (RuleState.bannedHazards.includes(h.id) ? " (banned)" : ""));
}
function getBannedCardLines() {
  return RuleState.bannedCards
    .map((id) => {
      let modDef = CardLibrary.find((m) => m.id === id);
      if (!modDef) return null;
      // (a card that paid out when banned shows the amount it paid)
      let paid = (RuleState.bannedCardValues || {})[id];
      return parseCardTextPlain(modDef.title, paid !== undefined ? { banPaid: paid } : null);
    })
    .filter(Boolean);
}
function getDestroyedCardLines() {
  return (RuleState.deletedMods || [])
    .filter((id, i, all) => all.indexOf(id) === i)
    .map((id) => {
      let modDef = CardLibrary.find((m) => m.id === id);
      return modDef ? parseCardTextPlain(modDef.title, null) : null;
    })
    .filter(Boolean);
}
// Vault Mode: the next tier's hazard offers, once the preview card has shown them (see previewVaultHazards). They aren't
// the run's hazards yet (one is picked on the tier screen), so "Hazards so far" lists them on their own, under the tier
// they're for. (In Classic a previewed hazard is already one of the run's: it's in the list itself.)
function getPreviewedVaultHazards() {
  if (!isVaultModeRun() || !Array.isArray(RuleState.previewedNextHazards)) return null;
  let tier = RuleState.isShopActive ? getTierIndex() : getTierIndex() + 1;
  let ids = RuleState.previewedNextHazards.filter(Boolean);
  if (!ids.length) return null;
  let picks = getVaultHazardPicks(tier, ids.length);
  return {
    heading: `Previewed for Tier ${tier + 1}`,
    note: picks >= ids.length ? "" : `You'll pick ${picks} of these on the tier screen.`,
    lines: ids.map(hazardTitleWithBan)
  };
}
function showRunList(kind) {
  const modal = document.getElementById("tip-modal");
  const content = document.getElementById("tip-modal-content");
  if (!modal || !content) return;
  const LISTS = {
    banned: { title: "Banned cards", head: THEME.ink, lines: getBannedCardLines, none: "No cards banned yet." },
    destroyed: { title: "Destroyed cards", head: THEME.ink, lines: getDestroyedCardLines, none: "No cards destroyed yet." },
    hazards: { title: "Hazards so far", head: THEME.red, lines: getRunHazardLines, none: "No hazards yet." }
  };
  const which = LISTS[kind] || LISTS.hazards;
  let lines = which.lines();
  let previewed = which === LISTS.hazards ? getPreviewedVaultHazards() : null;
  modal.querySelector("h3").textContent = which.title;
  modal.querySelector(".dev-menu-header").style.background = which.head;
  content.innerHTML = "";
  if (lines.length === 0) {
    const none = document.createElement("div");
    none.style.cssText = `color: ${THEME.grey};`;
    none.textContent = which.none;
    content.appendChild(none);
  }
  // (a plain bulleted list)
  if (lines.length > 0) {
    const list = document.createElement("ul");
    list.style.cssText = "margin: 0; padding-left: 20px; list-style: disc; text-align: left;";
    lines.forEach((text, i) => {
      const item = document.createElement("li");
      item.style.cssText = `font-size: 15px; font-weight: 400; line-height: 1.3;${i ? " margin-top: 8px;" : ""}`;
      item.textContent = text;
      list.appendChild(item);
    });
    content.appendChild(list);
  }
  if (previewed) {
    const head = document.createElement("div");
    head.className = "stats-heading";
    head.style.marginTop = "14px";
    head.textContent = previewed.heading;
    content.appendChild(head);
    const list = document.createElement("ul");
    list.style.cssText = "margin: 6px 0 0; padding-left: 20px; list-style: disc; text-align: left;";
    previewed.lines.forEach((text, i) => {
      const item = document.createElement("li");
      item.style.cssText = `font-size: 15px; font-weight: 400; line-height: 1.3;${i ? " margin-top: 8px;" : ""}`;
      item.textContent = text;
      list.appendChild(item);
    });
    content.appendChild(list);
    if (previewed.note) {
      const note = document.createElement("div");
      note.style.cssText = `margin-top: 8px; font-size: 12px; color: ${THEME.grey};`;
      note.textContent = previewed.note;
      content.appendChild(note);
    }
  }
  modalOverlay.style.display = "block";
  modal.style.display = "flex";
}

// The bonus slot's sleeve, tapped: what the slot does, in the same box as a hazard's (see renderBonusSlot)
function showBonusSlotInfo() {
  const modal = document.getElementById("tip-modal");
  const content = document.getElementById("tip-modal-content");
  if (!modal || !content) return;
  const locked = isStashSlotLocked();
  const def = locked ? null : STASH_ABILITY_DEFS[getStashAbility()];
  modal.querySelector("h3").textContent = "Bonus slot";
  modal.querySelector(".dev-menu-header").style.background = THEME.ink;
  content.innerHTML = "";
  const add = (text, css) => {
    const el = document.createElement("div");
    el.style.cssText = css;
    el.textContent = text;
    content.appendChild(el);
  };
  add(locked ? "Locked" : def.name, "font-size: 18px; font-weight: 900; line-height: 1.2;");
  add(
    locked
      ? "It unlocks at the start of Tier 3, when you choose its ability. The ability decides what it does with the card you keep in it."
      : def.rule,
    `margin-top: 8px; color: ${THEME.grey};`
  );
  if (isSpongeSpent()) {
    add(`Used up for now: ${getSpongeLockText().toLowerCase()}.`, "margin-top: 10px; font-weight: 900;");
  } else if (!locked && getStashAbility() === "vault") {
    // (see THE VAULT IS FOR KEEPS)
    add(
      isVaultModeRun()
        ? "Vault Mode: your card is in here for the whole run."
        : "A card goes in on the table setup screen, and never comes out.",
      `margin-top: 10px; font-size: 12px; color: ${THEME.grey};`
    );
  } else if (!locked) {
    add("Cards go in and come out on the table setup screen.", `margin-top: 10px; font-size: 12px; color: ${THEME.grey};`);
  }
  modalOverlay.style.display = "block";
  modal.style.display = "flex";
}
document.addEventListener("click", (e) => {
  if (e.target.closest && e.target.closest("#hold-slot .bonus-sleeve")) showBonusSlotInfo();
});

// Which shop this is, and how many a run has: one after every tenth table but the last (tables 10, 20, 30, 40). While
// in a shop the table count has already moved on (to 11, 21...), so the shop after table 10 is shop 1.
function getShopNumber() {
  return getTierOf(Math.max(1, RuleState.currentStage));
}
function getShopCount() {
  return getFinalTierIndex(); // (Vault Mode's 3 tiers have 2)
}

function updateHudRails() {
  const left = document.getElementById("hud-left");
  const right = document.getElementById("hud-right");
  if (!left || !right) return;
  updateModeLabel();
  const row = document.getElementById("table-row");
  if (row) row.classList.toggle("hud-hidden", !!RuleState.runEnded);
  left.classList.toggle("is-menu", !!UIState.isMainMenu);
  right.classList.toggle("is-menu", !!UIState.isMainMenu);
  // (the main menu's rails are lifetime stats, see THE MAIN MENU)
  if (UIState.isMainMenu) {
    const rails = getMainMenuRails();
    const menuKey = "menu:" + rails.left + rails.right;
    if (menuKey === hudRailsKey) return;
    hudRailsKey = menuKey;
    left.innerHTML = rails.left;
    right.innerHTML = rails.right;
    renderHudBarMenu(); // (the same, for the minimized hand: see THE MINIMIZED HAND)
    return;
  }

  const shop = RuleState.isShopActive;
  const tier = getTierOf(Math.max(1, RuleState.currentStage));
  // (each of this table's hazards as it stands: in effect (or what a shuffle swapped in), or ignored (a shuffle left
  // its slot empty); then any hazard banned this tier)
  let hazards = [];
  if (!shop) {
    let rolled = getRolledHazards();
    let now = RuleState.isHazardShuffled ? getHazardShuffle() : rolled;
    // (the hazard The Sponge soaked up: shown greyed and struck through, like a shuffled-away hazard)
    let soaked = getSpongeSoakedHazard(now);
    rolled.forEach((id, i) => {
      // (a hazard the shuffle swapped in says so, with the shuffle icon before its name: see hazardStateIcon)
      if (now[i]) hazards.push({ id: now[i], state: now[i] === soaked ? "soaked" : "active", from: now[i] !== id ? id : null });
      else if (id) hazards.push({ id, state: "ignored" });
    });
    (RuleState.bannedHazardSlots || []).forEach((id) => {
      if (id && !hazards.some((h) => h.id === id)) hazards.push({ id, state: "banned" });
    });
  }
  const now = performance.now();
  const state = {
    shop,
    tier,
    table: RuleState.currentStage,
    spares: Math.max(0, RuleState.shotsRemaining),
    free: !shop && DerivedState.isFirstShotFreeActive(),
    hazards,
    cash: RuleState.blueCurrency,
    banked: !shop && RuleState.bankedCurrency > 0 ? RuleState.bankedCurrency : 0,
    mult: shop ? 1 : DerivedState.getIncomeMultiplier(),
    bans: RuleState.bannedCards.length,
    maxBans: getMaxBans(),
    seenHazards: shop ? getRunHazardLines().length : 0,
    destroyed: shop ? getDestroyedCardLines().length : 0,
    bluesLeft:
      RuleState.isAltWinBlue && !shop
        ? PhysicsState.balls.filter((b) => b.configId && b.configId.startsWith("blue")).length
        : null,
    trick: !!(UIState.isTransitioning && RuleState.trickShotRewardedThisStage),
    trickWhy: UIState.isTransitioning && RuleState.trickShotRewardedThisStage ? RuleState.trickShotReasons || [] : [],
    ff: isFastForwardActive(),
    lap: isEndlessRun() ? getLapOf(Math.max(1, RuleState.currentStage)) + 1 : 0, // (Endless: see ENDLESS)
    best: isEndlessRun() ? RuleState.endlessBestAtStart || 0 : 0,
    cashBump: now - (UIState.currencyAnimStart || -1e9) < 220,
    spareBump: now - (UIState.spareShotsAnimStart || -1e9) < 220
  };
  const key = JSON.stringify(state);
  if (key === hudRailsKey) return;
  hudRailsKey = key;

  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const label = (t) => `<div class="hud-label">${t}</div>`;
  // (Endless: the best from before this run, under the table: "Best 137", "Your best" on that table, "New best" past it)
  const bestHtml =
    state.best > 0 && !shop
      ? state.table > state.best
        ? `<div class="hud-tag">New best</div>`
        : state.table === state.best
          ? `<div class="hud-tag">Your best</div>`
          : label(`Best ${state.best}`)
      : "";
  left.innerHTML =
    (state.lap ? label(`Lap ${state.lap}`) : "") +
    label(shop ? "Shop" : "Tier") +
    (shop
      ? // (which shop: "Shop 2 of 4", the number in the shop's blue, as a tier's number is in its color)
        `<div class="hud-tier" style="background: ${THEME.shopFelt}; color: ${THEME.white}">${getShopNumber()}</div>` +
        (hasFinalStage() ? label(`of ${getShopCount()}`) : "") // (a run with no last table has no last shop)
      : `<div class="hud-tier" style="background: ${getTierFelt(tier)}">${tier + 1}</div>` +
        label("Table") +
        `<div class="hud-big">${state.table}</div>` +
        bestHtml) +
    label("Spare") +
    `<div class="hud-big${state.spareBump ? " hud-bump" : ""}">${state.spares}</div>` +
    (state.free ? `<div class="hud-tag">Free</div>` : "") +
    // (a single hazard sits at the bottom; two or more share all the room below the numbers)
    (hazards.length > 1 ? "" : `<div class="hud-fill"></div>`) +
    // (in the shop: the hazards so far, behind a button at the bottom, see THE RUN'S LISTS)
    (shop
      ? `<button type="button" class="hud-list-btn" data-list="hazards" aria-label="Hazards so far: ${state.seenHazards}">` +
        `<span>Hazards so far (${state.seenHazards})</span></button>`
      : "") +
    // (the strips share the room evenly; with two or more, each name stays on one line and is cut short with "...")
    (hazards.length
      ? label("Hazard") +
        `<div class="hud-hazards${hazards.length > 1 ? " is-several" : ""}">` +
        hazards
          .map(
            (h) =>
              `<button type="button" class="hud-hazard is-${h.state}" data-hazard="${h.id}" data-state="${h.state}" ` +
              (h.from ? `data-from="${h.from}" ` : "") +
              `aria-label="Hazard: ${h.from ? "shuffled: " : ""}${esc(hazardTitle(h.id))} (${h.state === "active" ? "tap to read" : h.state})">` +
              (h.state === "active"
                ? `<span>${esc(hazardTitle(h.id))}</span>` + (h.from ? hazardStateIcon("shuffled") : "")
                : `<span><s>${esc(hazardTitle(h.id))}</s></span>` + hazardStateIcon(h.state)) +
              `</button>`
          )
          .join("") +
        `</div>`
      : "");
  right.innerHTML =
    label("Cash") +
    `<div class="hud-cash${state.cashBump ? " hud-bump" : ""}">$${state.cash}</div>` +
    (state.banked ? `<div class="hud-small">+$${state.banked}</div>` : "") +
    (state.mult > 1 ? `<div class="hud-tag">x${state.mult}</div>` : "") +
    (shop ? "" : label("Bans") + `<div class="hud-mid">${state.bans}/${state.maxBans}</div>`) +
    (state.bluesLeft !== null ? label("Blues") + `<div class="hud-mid">${state.bluesLeft}</div>` : "") +
    // (the trick-shot badge appears only after a winning trick shot)
    (state.trick
      ? label("Trick") +
        `<div class="hud-trick" title="Trick shot">` +
        `<svg width="14" height="12" viewBox="0 0 14 12" aria-hidden="true"><path d="M1 6 L5 10 L13 1" stroke="${THEME.white}" stroke-width="2.4" fill="none"></path></svg></div>` +
        // (what made it a trick shot: Combo, No touch, Bank, Long, Multi, see TRICK SHOT NAMES)
        state.trickWhy.map((name) => `<div class="hud-trick-why">${esc(name)}</div>`).join("")
      : "") +
    `<div class="hud-fill"></div>` +
    // (in the shop: the destroyed cards, once there are any, and the banned cards, behind buttons at the bottom, see
    // THE RUN'S LISTS)
    (shop && state.destroyed
      ? `<button type="button" class="hud-list-btn" data-list="destroyed" aria-label="Destroyed cards: ${state.destroyed}">` +
        `<span>Destroyed cards (${state.destroyed})</span></button>`
      : "") +
    (shop
      ? `<button type="button" class="hud-list-btn" data-list="banned" aria-label="Banned cards: ${state.bans}">` +
        `<span>Banned cards (${state.bans})</span></button>`
      : "") +
    (state.ff
      ? `<div class="hud-ff"><svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">` +
        `<polygon points="0,0 8,6 0,12" fill="${THEME.white}"></polygon><polygon points="8,0 16,6 8,12" fill="${THEME.white}"></polygon></svg>` +
        `x${BaseConfig.POST_WIN_FAST_FORWARD}</div>`
      : "");
  renderHudBar(state); // (the same numbers, for the minimized hand: see THE MINIMIZED HAND)
}

// ================= THE MINIMIZED HAND =================
// A button in the bottom right corner (#hand-toggle-btn: "Hide", then "Show" in the same spot) folds the hand away so
// the table can be as wide as the screen. It's a setting (Settings.handMinimized), kept between runs and visits, and
// the body's hand-min class switches the layout (style.css, THE MINIMIZED HAND):
// - the rails' numbers move to a bar across the top (#hud-top, with the rails' small tags under their number), and
//   under it one line (#hud-strip) holds the hazards: each an equal share, its name cut short with "...", tappable to
//   read it, the banned, ignored and soaked-up ones grey and narrower. In the shop it holds the run's lists instead,
//   and at the main menu How to play and Lifetime stats. With none of those (a table with no hazard) it's hidden.
//   (After a winning trick shot, what made it one shows in a banner over the top of the table: #trick-banner.)
// - the table's frame touches both edges of the screen: on a 400px-wide phone it's 42% wider than between the rails.
// - the New Card, the action buttons and the bonus slot shrink to one short row: the card's text cut short after two
//   lines, the buttons' short labels (see THE ACTION BUTTONS' LABELS), the slot card's band over the slot's sleeve.
// - the hand becomes a strip of icons (#hand-strip), in the hand's order: each card's category color and shape, its
//   duration in the corner (red on its last table, "X" when it's going), grey if it's recharging, going or at 0; then
//   the empty slots (dashed) and the locked ones. Tapping the strip shows the hand.
// The game itself doesn't change: the table keeps its own coordinates (taps are read from wherever it is on screen,
// see getCanvasPos), so it can grow or shrink at any moment, even mid-shot. Cards still zoom when tapped, at their
// usual size. Cash flies to whichever cash box is showing (see getCashBoxPagePoint).
function isHandMinimized() {
  return Settings.handMinimized === true;
}
function applyHandMinimizedLook() {
  const min = isHandMinimized();
  document.body.classList.toggle("hand-min", min);
  const btn = document.getElementById("hand-toggle-btn");
  if (btn) {
    btn.innerHTML =
      `<span>${min ? "Show" : "Hide"}</span>` +
      `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="${min ? "M2 8 L6 4 L10 8" : "M2 4 L6 8 L10 4"}" ` +
      `fill="none" stroke="currentColor" stroke-width="2.4"></path></svg>`;
    btn.setAttribute("aria-label", min ? "Show your hand" : "Hide your hand");
    btn.setAttribute("aria-expanded", min ? "false" : "true");
  }
}
function setHandMinimized(on) {
  if (isHandMinimized() === !!on) return;
  Settings.handMinimized = !!on;
  saveSettings();
  // (a zoomed card goes back first: it may be one of the cards being folded away)
  document.querySelectorAll(".mod-card.expanded").forEach((card) => card.classList.remove("expanded"));
  applyHandMinimizedLook();
  hudRailsKey = null;
  renderUI();
  updateHudRails();
  renderScaleStale = true; // (the table changed size: see SHARP DRAWING)
}
// (for the bar's and strips' markup)
function escHudText(t) {
  return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}
// One number in the top bar: its label, its value (the rails' own classes: hud-big, hud-tier, hud-cash...), and any
// small tags under it
// (attrs: any more attributes for it, like the Endless best's data-dev-hold)
function hudBarStat(label, valueHtml, tags = [], attrs = "") {
  return (
    `<div class="ht-stat"${attrs ? " " + attrs : ""}><div class="hud-label">${label}</div><div class="ht-value">${valueHtml}</div>` +
    (tags.length ? `<div class="ht-tags">${tags.map((t) => `<span class="hud-tag">${t}</span>`).join("")}</div>` : "") +
    `</div>`
  );
}
// (text: the button's words; label: what a screen reader says, when the words are cut short)
function hudStripListButton(list, text, label = text) {
  return `<button type="button" class="hud-list-btn" data-list="${list}" aria-label="${escHudText(label)}"><span>${escHudText(text)}</span></button>`;
}
// A hazard on the strip, as its rail strip would be (h: as in updateHudRails' hazards list). only: the table's one
// hazard, which says "Hazard" before its name.
function hudStripHazard(h, only) {
  const title = escHudText(hazardTitle(h.id));
  const aria = `Hazard: ${h.from ? "shuffled: " : ""}${title} (${h.state === "active" ? "tap to read" : h.state})`;
  let inner =
    h.state === "active"
      ? (h.from ? hazardStateIcon("shuffled") : "") + `<span class="strip-name">${title}</span>`
      : hazardStateIcon(h.state) + `<span class="strip-name"><s>${title}</s></span>`;
  if (only) inner = `<span class="strip-kicker">Hazard</span><span class="strip-dot"></span>` + inner;
  return (
    `<button type="button" class="strip-hazard is-${h.state}${only ? " is-only" : ""}" data-hazard="${h.id}" ` +
    `data-state="${h.state}" ${h.from ? `data-from="${h.from}" ` : ""}aria-label="${aria}">${inner}</button>`
  );
}
function setHudStrip(strip, kind, html) {
  strip.className = kind ? "has-items " + kind : "";
  strip.innerHTML = html;
}
// The top bar and the strip under it, on a table or in the shop (state: updateHudRails')
function renderHudBar(state) {
  const top = document.getElementById("hud-top");
  const strip = document.getElementById("hud-strip");
  if (!top || !strip) return;
  const shop = state.shop;
  let items = [];
  if (state.lap) items.push(hudBarStat("Lap", `<span class="hud-big">${state.lap}</span>`));
  if (shop) {
    items.push(
      hudBarStat(
        "Shop",
        `<span class="hud-tier" style="background: ${THEME.shopFelt}; color: ${THEME.white}">${getShopNumber()}</span>`,
        hasFinalStage() ? [`of ${getShopCount()}`] : []
      )
    );
  } else {
    items.push(hudBarStat("Tier", `<span class="hud-tier" style="background: ${getTierFelt(state.tier)}">${state.tier + 1}</span>`));
    // (Endless: the best from before this run, as in the rail)
    const best =
      state.best > 0 ? [state.table > state.best ? "New best" : state.table === state.best ? "Your best" : `Best ${state.best}`] : [];
    items.push(hudBarStat("Table", `<span class="hud-big">${state.table}</span>`, best));
  }
  items.push(
    hudBarStat("Spare", `<span class="hud-big${state.spareBump ? " hud-bump" : ""}">${state.spares}</span>`, state.free ? ["Free"] : [])
  );
  let cashTags = [];
  if (state.banked) cashTags.push(`+$${state.banked}`);
  if (state.mult > 1) cashTags.push(`x${state.mult}`);
  items.push(hudBarStat("Cash", `<span class="hud-cash${state.cashBump ? " hud-bump" : ""}">$${state.cash}</span>`, cashTags));
  if (!shop) items.push(hudBarStat("Bans", `<span class="hud-mid">${state.bans}/${state.maxBans}</span>`));
  if (state.bluesLeft !== null) items.push(hudBarStat("Blues", `<span class="hud-mid">${state.bluesLeft}</span>`));
  if (state.ff) {
    items.push(
      hudBarStat(
        "Speed",
        `<span class="hud-ff"><svg width="14" height="10" viewBox="0 0 16 12" aria-hidden="true">` +
          `<polygon points="0,0 8,6 0,12" fill="${THEME.white}"></polygon><polygon points="8,0 16,6 8,12" fill="${THEME.white}"></polygon></svg>` +
          `x${BaseConfig.POST_WIN_FAST_FORWARD}</span>`
      )
    );
  }
  top.className = items.length > 6 ? "is-crowded" : "";
  top.innerHTML = items.join("");

  // (after a winning trick shot, while the table plays out: what made it one, as the rail's badge says, in a banner
  // hung over the top edge of the table, #trick-banner, so nothing moves to make room for it. Until v45 it took the
  // hazards' line, which pushed the table down when there were no hazards.)
  const banner = document.getElementById("trick-banner");
  if (banner) {
    if (state.trick) {
      banner.innerHTML =
        `<svg width="12" height="10" viewBox="0 0 14 12" aria-hidden="true"><path d="M1 6 L5 10 L13 1" ` +
        `stroke="currentColor" stroke-width="2.6" fill="none"></path></svg><span>Trick shot${state.trickWhy.length ? ":" : ""}</span>` +
        (state.trickWhy.length ? `<span class="trick-why">${state.trickWhy.map(escHudText).join(" · ")}</span>` : "");
    }
    banner.classList.toggle("is-shown", !!state.trick); // (its words stay as it fades out)
  }
  if (shop) {
    setHudStrip(
      strip,
      "is-lists",
      // (the rails' "Hazards so far", "Destroyed cards" and "Banned cards", shortened to fit three across)
      hudStripListButton("hazards", `Hazards (${state.seenHazards})`, `Hazards so far: ${state.seenHazards}`) +
        (state.destroyed
          ? hudStripListButton("destroyed", `Destroyed (${state.destroyed})`, `Destroyed cards: ${state.destroyed}`)
          : "") +
        hudStripListButton("banned", `Banned (${state.bans})`, `Banned cards: ${state.bans}`)
    );
  } else if (state.hazards.length) {
    setHudStrip(strip, "is-hazards", state.hazards.map((h) => hudStripHazard(h, state.hazards.length === 1)).join(""));
  } else {
    setHudStrip(strip, "", "");
  }
  // (the end screens fill the table: the bar would show stale numbers, as the rails would)
  top.classList.toggle("hud-hidden", !!RuleState.runEnded);
  strip.classList.toggle("hud-hidden", !!RuleState.runEnded);
}
// The main menu's: the lifetime stats in the bar, How to play and Lifetime stats on the strip (see getMainMenuRails)
function renderHudBarMenu() {
  const top = document.getElementById("hud-top");
  const strip = document.getElementById("hud-strip");
  if (!top || !strip) return;
  const vaultCards = getVaultModeCards();
  top.className = "is-menu";
  top.innerHTML = [
    hudBarStat("Best classic", `<span class="hud-big">${GlobalStats.classicBest > 0 ? GlobalStats.classicBest : "—"}</span>`),
    hudBarStat("Runs", `<span class="hud-big">${GlobalStats.runsCompleted}</span>`),
    hudBarStat("Wins", `<span class="hud-big">${GlobalStats.runsWon}</span>`),
    hudBarStat("Vault runs", `<span class="hud-big">${countVaultCardsBeaten(vaultCards)}</span>`, [`of ${vaultCards.length}`]),
    hudBarStat(
      "Best endless",
      `<span class="hud-big">${GlobalStats.endlessBest > 0 ? GlobalStats.endlessBest : "—"}</span>`,
      GlobalStats.endlessBest > 0 ? ["tables"] : [],
      'data-dev-hold="endless-best"' // (see RESETTING THE ENDLESS BEST)
    )
  ].join("");
  setHudStrip(strip, "is-lists", hudStripListButton("howto", "How to play") + hudStripListButton("stats", "Lifetime stats"));
}
// The hand, folded down to icons (see above). totalLocked: the hand's count, as its label has it (renderUI).
function renderHandStrip(totalLocked) {
  const strip = document.getElementById("hand-strip");
  if (!strip) return;
  const cards = [...CardState.activeCards].reverse(); // (the hand's order: see renderHandRows)
  let icons = cards.map((mod) => {
    const def = CardLibrary.find((m) => m.id === mod.id);
    const cat = (def && CategoryConfig[def.category]) || { class: "cat-meta" };
    const going = !!mod.queuedForRemoval;
    const paused = !going && !!mod.isPaused;
    const dim = going || paused || mod.ttl === 0;
    const last = !going && !paused && mod.ttl === 1;
    const title = def ? parseCardTextPlain(def.title, mod).replace(/<[^>]*>/g, "") : "";
    return (
      `<span class="hs-card ${cat.class}${dim ? " is-dim" : ""}${paused ? " is-paused" : ""}" title="${escHudText(title)}">` +
      `<span class="hs-shape"></span><span class="hs-ttl${last ? " is-last" : ""}">${going ? "X" : mod.ttl}</span></span>`
    );
  });
  for (let i = cards.length; i < getHandSlotCount(); i++) {
    icons.push(i >= getHandSize() ? `<span class="hs-slot is-locked">${LOCK_ICON_HTML}</span>` : `<span class="hs-slot"></span>`);
  }
  strip.innerHTML =
    `<div class="hs-count"><span class="hs-label">Hand</span><span class="hs-num">${totalLocked}/${getHandSize()}</span></div>` +
    `<button type="button" class="hs-cards" aria-label="Your hand: ${totalLocked} of ${getHandSize()}. Show it">${icons.join("")}</button>`;
}

// ================= GAME MODES =================
// Classic: the game as it's always been, 5 tiers, 50 tables. Vault Mode: a shorter run built around one card. It starts
// with the bonus slot already unlocked as The Vault, holding the card the player picked in the main menu's Vault Mode
// box (see openVaultPicker); the card stays in The Vault all run, as any Vault card does (see THE VAULT IS FOR KEEPS).
// The run is 3 tiers (30 tables) with a fixed climb: hand slots, duration cap and blue balls set by the tier. Instead
// of the tier picks, the player picks the tier's hazards (none, then 1 of 2, then 2 of 3, all new). See VAULT MODE'S
// TIERS, by BaseConfig. There's no ability pick. A won Vault Mode run keeps its final score as that card's best
// (GlobalStats.vaultBest, see recordRunEnd), shown in the box, so every card is a run to beat, and to beat again.
// Every rule that depends on the run's length asks getFinalStage / getFinalTierIndex, never FINAL_STAGE directly.
// Endless: a run with no last table, in laps of 50, with a lap screen between them (see ENDLESS).
// The mode is saved with the run (billiards_run_mode, billiards_vault_card) and named in the play log (mode=).
// Vault Mode offers every card but the Ban Me cards and the few that would do nothing from The Vault:
const VAULT_MODE_EXCLUDED = ["replace_mod", "hazard_preview", "crystal_mod", "investment_mod", "scrap_for_shots"];
const VAULT_PICKER_COLORS = ["meta", "utility", "money", "anti_blue"]; // (the box's tabs, in this order)
const VAULT_PICKER_INTRO = `It starts in your Vault and stays there all run. Beat Table ${VAULT_MODE_FINAL_STAGE} with it to set its best score.`;
function isVaultModeRun() {
  return RuleState.runMode === "vault";
}
function isEndlessRun() {
  return RuleState.runMode === "endless";
}
// ---- The run's length, and the per-tier values that differ in Vault Mode (see VAULT MODE'S TIERS)
function getFinalStage() {
  return getRunRules().finalStage();
}
// The last tier (Endless: of a lap, which has no last table)
function getFinalTierIndex() {
  return isEndlessRun() ? TIERS_PER_LAP - 1 : getTierOf(getFinalStage());
}
function getRunTierCount() {
  return getFinalTierIndex() + 1;
}
// (a Vault Mode tier's value; past the last tier, the last tier's)
function vaultTierValue(list, tier) {
  return list[Math.max(0, Math.min(list.length - 1, tier))];
}
// The most blue balls a table can have in this tier (each table rolls 1 to this)
function getBlueCap(tier) {
  return getRunRules().blueCap(tier);
}
// Which of Classic's tiers this tier looks like: its table color (its music: see TIER SONG POOLS)
function getTierLook(tier) {
  return getRunRules().look(tier);
}
function getTierFelt(tier) {
  return THEME.tierFelts[Math.min(getTierLook(tier), THEME.tierFelts.length - 1)];
}
function getRunModeLogName() {
  if (isEndlessRun()) return RuleState.endlessFromClassic ? "classic>endless" : "endless"; // (see KEEP GOING)
  return isVaultModeRun() ? "vault:" + (RuleState.vaultModeCard || "?") : "classic";
}
function getVaultModeCards() {
  return CardLibrary.filter((d) => d.category !== "ban_me" && !VAULT_MODE_EXCLUDED.includes(d.id));
}
function hasVaultBest(id) {
  return Object.prototype.hasOwnProperty.call(GlobalStats.vaultBest, id);
}
function countVaultCardsBeaten(cards = getVaultModeCards()) {
  return cards.filter((d) => hasVaultBest(d.id)).length;
}
// (a card's name in the box, before any run: its placeholders left as they're written, "X bullet(s)...", since there's
// no run to fill them in from)
function vaultCardName(def) {
  return def.title.replace(/\[(.*?)\]/g, "$1");
}

// ================= THE MAIN MENU =================
// The opening table. It's shown only when no run is in progress: the first time the game is opened, and after a run
// ends (the end screen's "Main menu") or is reset ("Hold to reset run"). Opening the game with a run in progress always goes
// straight back into the run (see hasRunInProgress). A run started from the menu is saved straight away, before its
// first table (see startRun), so reopening the game on its first screens starts that same run again.
// It's a table like the shop: drawn and played with the game's own pieces (the felt, cushions, pockets of type
// "shop_menu_<mode>" drawn and caught like the shop's, the cue ball on its spot), with everything around the table as
// it is in a run (the empty hand, the locked bonus slot...). Its table text is "WELCOME TO POOLHAUS" and the three
// modes as cards dealt in a fan, each with its pocket over the middle of its bottom edge: Vault Mode on the left,
// Classic in the middle (on top), Endless on the right (its corner shows the Endless best). Shooting the cue ball into
// Classic or Endless starts that run; into Vault Mode, it opens the Vault Mode box (the ball goes back to its spot, as
// it does off the table). (A mode marked locked in MAIN_MENU_MODES is drawn dimmed, "Coming soon".)
// The rails beside the table show lifetime stats instead of the run's, and the How to play button (see
// getMainMenuRails). While the menu is up (UIState.isMainMenu) nothing is saved or logged, and shots cost nothing.
// Positions are in the shop's layout units (see shopUnit).
const MAIN_MENU = {
  felt: THEME.green,
  // (drawn in this order: Classic last, on top)
  cards: [
    { mode: "vault", x: 106, y: 452, tilt: -7 },
    { mode: "endless", x: 414, y: 452, tilt: 7 },
    { mode: "classic", x: 260, y: 424, tilt: 0 }
  ],
  cardScale: 1.32,
  cue: { x: 260, y: 745 }
};
const MAIN_MENU_MODES = {
  classic: { name: "Classic", band: THEME.yellow, shape: "triangle" },
  vault: { name: "Vault Mode", band: THEME.red, shape: "square" },
  endless: { name: "Endless", band: THEME.blue, shape: "circle" }
};
const MAIN_MENU_START_MS = 450; // (Classic's run starts once its ball has dropped in)
function getMainMenuPockets() {
  return MAIN_MENU.cards.map((c) => {
    let a = (c.tilt * Math.PI) / 180;
    let d = (SHOP_CARD_H / 2) * MAIN_MENU.cardScale;
    return { x: shopUnit(c.x - Math.sin(a) * d), y: shopUnit(c.y + Math.cos(a) * d), type: "shop_menu_" + c.mode };
  });
}
// A run is in progress: one saved with its table (the usual save), or one started from the menu whose first table
// hasn't been saved yet (only its mode and seed are, see startRun). A finished run counts until its end screen is
// left (by either of its buttons), so reopening the game on an end screen shows it again.
function hasRunInProgress() {
  return SaveStore.get("billiards_saved_state_exists") === "true" || !!SaveStore.get("billiards_run_mode");
}
function openMainMenu() {
  UIState.isMainMenu = true;
  ["action-mod-menu", "dev-mod-menu", "tip-modal", "ban-confirm", "decision-warning"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });
  UIState.isTransitioning = false;
  UIState.isPostWinPlayout = false;
  UIState.isFastForwarding = false;
  UIState.isCallingShot = false;
  UIState.ballInHandSpots = null;
  UIState.lightningScorches = [];
  UIState.winRings = [];
  UIState.scorchNodes = [];
  PhysicsState.shotInFlight = false;
  applyCardEffects(); // (the menu's table: see the top of applyCardEffects)
  buildTableGeometry();
  instantiateTable([
    { id: "cue", x: shopUnit(MAIN_MENU.cue.x), y: shopUnit(MAIN_MENU.cue.y), label: "white", color: THEME.white }
  ]);
  UIState.hasStarted = false;
  UIState.isTableFrozen = true;
  engine.timing.timeScale = 0;
  renderUI();
  AudioSys.playProceduralStageMusic();
}
// The cue ball went into a mode's pocket (see collectPocketingEvents)
function chooseMainMenuMode(mode) {
  AudioSys.buttonPress();
  if (mode === "classic" || mode === "endless") {
    UIState.isTransitioning = true; // (no more shots while the ball drops in)
    setTimeout(() => startRun(mode), MAIN_MENU_START_MS);
  } else if (mode === "vault") {
    UIState.isTableFrozen = true;
    engine.timing.timeScale = 0;
    openVaultPicker();
  }
}
// Leaves the menu and starts a run: Classic, or Vault Mode with its card already in The Vault (see GAME MODES)
function startRun(mode, vaultCardId = null) {
  const menu = document.getElementById("action-mod-menu");
  const playBtn = document.getElementById("action-play-btn");
  if (menu) menu.style.display = "none";
  if (playBtn) {
    playBtn.innerText = "PLAY";
    playBtn.disabled = false;
    playBtn.style.opacity = "";
  }
  UIState.isMainMenu = false;
  UIState.isTransitioning = false;
  RuleState.runMode = mode === "vault" || mode === "endless" ? mode : "classic";
  RuleState.vaultModeCard = mode === "vault" ? vaultCardId : null;
  // (Endless: the best from before this run, for the left rail's "Best" and "New best", see ENDLESS)
  RuleState.endlessBestAtStart = mode === "endless" ? GlobalStats.endlessBest || 0 : 0;
  RuleState.shotsRemaining = getStartingShots();
  const rules = getRunRules();
  if (rules.startingHandSize) RuleState.handSize = rules.startingHandSize();
  if (rules.startingDurationCap) RuleState.durationCap = rules.startingDurationCap();
  if (mode === "endless") {
    // (Endless from the menu starts at Lap 2, with a typical Classic win's spares and cash: see ENDLESS_START)
    RuleState.currentStage = ENDLESS_START.table;
    RuleState.blueCurrency = ENDLESS_START.cash;
    RuleState.endlessFromClassic = false;
  }
  RuleState.runSeed = Math.floor(Math.random() * 9999999);
  RuleState.colorTaxHazardColor = rollColorTaxColor(RuleState.runSeed); // (see COLOR_TAX_COLORS)
  if (mode === "vault") {
    RuleState.stashAbility = "vault";
    CardState.heldCard = { id: vaultCardId, ttl: RuleState.durationCap }; // (its duration is never used: it never counts down)
    // (it counts as a card taken this run, as it would have been in Classic: see the final score)
    RuleState.modUsageTracker[vaultCardId] = (RuleState.modUsageTracker[vaultCardId] || 0) + 1;
    GlobalStats.vaultLastCard = vaultCardId;
    saveGlobalStats();
  }
  // Saved before the first table, so reopening the game on the run's first screens (the Tier 1 pick, the first New
  // Card) starts this same run again: same seed, mode and card (see hasRunInProgress)
  try {
    SaveStore.writeAll({
      billiards_run_mode: RuleState.runMode,
      billiards_vault_card: RuleState.vaultModeCard || "",
      billiards_endless_best_start: String(RuleState.endlessBestAtStart || 0),
      billiards_run_seed: String(RuleState.runSeed),
      billiards_shots_remaining: String(RuleState.shotsRemaining),
      // (Endless starts at Lap 2 with its own cash, hand slots and duration cap: see ENDLESS_START)
      billiards_stage: String(RuleState.currentStage),
      billiards_currency: String(RuleState.blueCurrency),
      billiards_hand_size: String(RuleState.handSize),
      billiards_duration_cap: String(RuleState.durationCap),
      billiards_color_tax: RuleState.colorTaxHazardColor,
      billiards_stash_ability: RuleState.stashAbility,
      billiards_held_mod: JSON.stringify(CardState.heldCard),
      billiards_mod_usage: JSON.stringify(RuleState.modUsageTracker)
    });
  } catch (err) {}
  // (the menu's table goes; the run's first table is dealt once its first screens are done)
  instantiateTable([]);
  applyCardEffects();
  buildTableGeometry();
  renderUI();
  // The run's own music starts now, over its first screens, in place of the menu's (a song from Tier 1's pool, picked
  // with the menu's own seed). Left to the first table's deal, the menu's song played on into Table 1 and the run's
  // came in partway through it, once it had downloaded. The deal asks for the same song, so nothing changes there.
  AudioSys.playProceduralStageMusic();
  generateStage();
}

// ---- The menu's table text: the title, then the mode cards (see THE MAIN MENU)
function drawMainMenu() {
  const U = shopUnit;
  const font = (px, weight = "900") => `${weight} ${U(px)}px 'Archivo', sans-serif`;
  const spacing = (px) => {
    if ("letterSpacing" in ctx) ctx.letterSpacing = px + "px";
  };
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.white;
  ctx.font = font(17);
  spacing(U(5));
  ctx.fillText("WELCOME TO", U(262), U(88)); // (a touch right of centre: the letter spacing trails after the last letter)
  spacing(0);
  // (POOLHAUS as large as fits, up to 66 units)
  ctx.font = font(66);
  let titleW = ctx.measureText("POOLHAUS").width;
  if (titleW > U(440)) ctx.font = font((66 * U(440)) / titleW);
  ctx.fillText("POOLHAUS", U(260), U(136));

  const vaultCards = getVaultModeCards();
  const corners = {
    classic: String(BaseConfig.FINAL_STAGE), // (its tables)
    vault: `${countVaultCardsBeaten(vaultCards)}/${vaultCards.length}`, // (the cards beaten)
    endless: GlobalStats.endlessBest > 0 ? String(GlobalStats.endlessBest) : "—" // (its best: the furthest table)
  };
  MAIN_MENU.cards.forEach((c) => {
    const m = MAIN_MENU_MODES[c.mode];
    drawMainMenuCard(m, corners[c.mode], U(c.x), U(c.y), c.tilt, U(MAIN_MENU.cardScale));
    if (m.locked) {
      // (dimmed, with a "Coming soon" tag across it)
      const s = U(MAIN_MENU.cardScale);
      ctx.save();
      ctx.translate(U(c.x), U(c.y));
      ctx.rotate((c.tilt * Math.PI) / 180);
      ctx.fillStyle = withAlpha(THEME.ink, 0.45);
      ctx.fillRect((-SHOP_CARD_W / 2) * s, (-SHOP_CARD_H / 2) * s, SHOP_CARD_W * s, SHOP_CARD_H * s);
      ctx.restore();
      drawShopTag("Coming soon", U(c.x + 4), U(c.y - 6), -8, U(1.05));
    }
  });

  ctx.fillStyle = withAlpha(THEME.white, 0.9);
  ctx.font = font(14, "700");
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("Shoot the cue ball into a pocket to pick a mode", U(260), U(812));
  ctx.restore();
  ctx.textBaseline = "alphabetic";
}
// A mode's card, drawn like the shop's cards (see drawShopCard): the colored band with the mode's shape and "MODE", a
// black corner box (corner), the name, and the shape again, large
function drawMainMenuCard(m, corner, cx, cy, tiltDeg, scale) {
  const w = SHOP_CARD_W;
  const h = SHOP_CARD_H;
  const left = -w / 2;
  const top = -h / 2;
  const edge = 3;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((tiltDeg * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.fillStyle = THEME.ink; // (the card's shadow, then its border)
  ctx.fillRect(left + 6.5, top + 6.5, w, h);
  ctx.fillRect(left, top, w, h);
  ctx.fillStyle = THEME.white;
  ctx.fillRect(left + edge, top + edge, w - 2 * edge, h - 2 * edge);
  const x0 = left + edge;
  const y0 = top + edge;
  const innerW = w - 2 * edge;
  const bandH = 20;
  ctx.fillStyle = m.band;
  ctx.fillRect(x0, y0, innerW, bandH - edge);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(x0, y0 + bandH - edge, innerW, edge);
  const bandMid = y0 + (bandH - edge) / 2;
  ctx.fillStyle = themeTextOn(m.band);
  fillCategoryShape(m.shape, x0 + 10, bandMid, 4);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.font = "900 8px 'Archivo', sans-serif";
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0.5px";
  ctx.fillText("MODE", x0 + 18, bandMid + 0.5);
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  ctx.font = "900 12px 'Archivo', sans-serif";
  const cornerW = Math.max(20, ctx.measureText(corner).width + 8);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(x0 + innerW - cornerW, y0, cornerW, bandH);
  ctx.fillStyle = THEME.white;
  ctx.textAlign = "center";
  ctx.fillText(corner, x0 + innerW - cornerW / 2, y0 + bandH / 2 + 0.5);
  // (the name, a word a line)
  ctx.fillStyle = THEME.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.font = "900 19px 'Archivo', sans-serif";
  m.name.split(" ").forEach((word, k) => ctx.fillText(word, x0 + 7, y0 + 27 + k * 21));
  // (the shape, large, in the lower half, clear of the pocket over the bottom edge)
  const sy = 18;
  const g = 22;
  ctx.fillStyle = m.band;
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "miter";
  ctx.beginPath();
  if (m.shape === "triangle") {
    ctx.moveTo(0, sy - g);
    ctx.lineTo(g * 1.1, sy + g * 0.9);
    ctx.lineTo(-g * 1.1, sy + g * 0.9);
    ctx.closePath();
  } else if (m.shape === "circle") {
    ctx.arc(0, sy, g, 0, Math.PI * 2);
  } else {
    ctx.rect(-g * 0.9, sy - g * 0.9, g * 1.8, g * 1.8);
  }
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

// ---- THE MODE LABEL: the run's mode in white on the table's bottom wall (its ink frame), "CLASSIC" or "VAULT MODE",
// for the whole run, end screens included. Not on the main menu, whose table shows the modes. (Placed by #mode-label
// in style.css; it's in the table's row, and taps go through it to the table.)
function updateModeLabel() {
  let label = document.getElementById("mode-label");
  if (!label) {
    const row = document.getElementById("table-row");
    if (!row) return;
    label = document.createElement("div");
    label.id = "mode-label";
    row.appendChild(label);
  }
  const text = UIState.isMainMenu ? "" : isVaultModeRun() ? "Vault Mode" : isEndlessRun() ? "Endless" : "Classic";
  if (label.dataset.text === text) return;
  label.dataset.text = text;
  label.textContent = text;
  label.style.display = text ? "" : "none";
}

// ---- The menu's rails: lifetime stats. Left: the best Classic score, runs finished in every mode, and wins (Classic and
// Vault Mode: Endless runs are counted on their own, see recordEndlessRunEnd), then How to play. Right: the Vault Mode
// cards beaten out of all of them, and the furthest Endless table (a dash before any), then Lifetime stats (all of
// them: see showLifetimeStats).
function getMainMenuRails() {
  const label = (t) => `<div class="hud-label">${t}</div>`;
  const vaultCards = getVaultModeCards();
  return {
    left:
      label("Best classic") +
      `<div class="hud-mid">${GlobalStats.classicBest > 0 ? GlobalStats.classicBest : "—"}</div>` +
      label("Runs") +
      `<div class="hud-big">${GlobalStats.runsCompleted}</div>` +
      label("Wins") +
      `<div class="hud-big">${GlobalStats.runsWon}</div>` +
      `<div class="hud-fill"></div>` +
      `<button type="button" class="hud-list-btn" data-list="howto" aria-label="How to play"><span>How to play</span></button>`,
    right:
      label("Vault runs") +
      `<div class="hud-big">${countVaultCardsBeaten(vaultCards)}</div>` +
      label(`of ${vaultCards.length}`) +
      // (held down, it offers to reset the best: see RESETTING THE ENDLESS BEST)
      `<div data-dev-hold="endless-best" style="display: flex; flex-direction: column; align-items: center">` +
      label("Best endless") +
      `<div class="hud-big">${GlobalStats.endlessBest > 0 ? GlobalStats.endlessBest : "—"}</div>` +
      label("tables") +
      `</div>` +
      `<div class="hud-fill"></div>` +
      `<button type="button" class="hud-list-btn" data-list="stats" aria-label="Lifetime stats"><span>Lifetime stats</span></button>`
  };
}

// ---- How to play (the main menu's left rail): a tab for each mode (see HOW TO PLAY), each its getHowToPlay list, in the
// same box as a hazard's. It opens on Classic. The three lists sit in the same spot, only the open one showing, so the
// box is as tall as the longest and doesn't change size from tab to tab. The tabs stay at the top while a long list
// scrolls (style.css).
function showHowToPlay(tab = "classic") {
  const modal = document.getElementById("tip-modal");
  const content = document.getElementById("tip-modal-content");
  if (!modal || !content) return;
  modal.querySelector("h3").textContent = "How to play";
  modal.querySelector(".dev-menu-header").style.background = THEME.ink;
  content.innerHTML = "";
  const tabs = document.createElement("div");
  tabs.className = "howto-tabs";
  tabs.setAttribute("role", "tablist");
  const panels = document.createElement("div");
  panels.className = "howto-panels";
  const howTo = getHowToPlay();
  HOW_TO_PLAY_TABS.forEach((mode) => {
    const panel = document.createElement("div");
    panel.className = "howto-list";
    panel.dataset.mode = mode;
    panel.setAttribute("role", "tabpanel");
    panel.style.setProperty("--mode-color", MAIN_MENU_MODES[mode].band);
    // (bullets in a list each; a lead line or a tip between or after them: see HOW TO PLAY)
    let list = null;
    howTo[mode].forEach((entry) => {
      if (typeof entry === "string") {
        if (!list) list = panel.appendChild(document.createElement("ul"));
        const item = document.createElement("li");
        item.textContent = entry;
        list.appendChild(item);
        return;
      }
      list = null;
      const line = document.createElement("p");
      line.className = entry.tip ? "howto-tip" : "howto-lead";
      if (entry.tip) {
        const label = document.createElement("b");
        label.textContent = "Tip: ";
        line.appendChild(label);
      }
      line.appendChild(document.createTextNode(entry.tip || entry.lead));
      panel.appendChild(line);
    });
    panels.appendChild(panel);
  });
  const show = (mode) => {
    tabs.querySelectorAll(".howto-tab").forEach((b) => {
      let on = b.dataset.mode === mode;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    panels.querySelectorAll(".howto-list").forEach((l) => {
      let on = l.dataset.mode === mode;
      l.classList.toggle("is-active", on);
      l.setAttribute("aria-hidden", on ? "false" : "true");
    });
    content.scrollTop = 0;
  };
  HOW_TO_PLAY_TABS.forEach((mode) => {
    const m = MAIN_MENU_MODES[mode];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "howto-tab";
    btn.dataset.mode = mode;
    btn.setAttribute("role", "tab");
    btn.style.setProperty("--tab-bg", m.band);
    btn.style.setProperty("--tab-fg", themeTextOn(m.band));
    btn.innerHTML = `${howToPlayShapeSvg(m.shape)}<span>${HOW_TO_PLAY_TAB_NAMES[mode]}</span>`;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      show(mode);
    });
    tabs.appendChild(btn);
  });
  content.appendChild(tabs);
  content.appendChild(panels);
  show(HOW_TO_PLAY_TABS.includes(tab) ? tab : "classic");
  modalOverlay.style.display = "block";
  modal.style.display = "flex";
}
// A mode's shape on its tab (the main menu's: see MAIN_MENU_MODES), filled with the mode's color (style.css)
function howToPlayShapeSvg(shape) {
  const body =
    shape === "triangle"
      ? '<polygon points="6,1 11,11 1,11" />'
      : shape === "square"
        ? '<rect x="1.5" y="1.5" width="9" height="9" />'
        : '<circle cx="6" cy="6" r="4.75" />';
  return `<svg class="howto-shape" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">${body}</svg>`;
}

// ---- LIFETIME STATS (the main menu's right rail): every lifetime stat the game keeps (GlobalStats), in the same box as
// How to play, as rows of a name and its value under a few headings. (Most of these were once on the retired "Show
// stats" card's table text.)
function getLifetimeStatSections() {
  const G = GlobalStats;
  const dash = "—";
  const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}% (${a} of ${b})` : dash);
  const cardName = (id) => {
    const def = CardLibrary.find((d) => d.id === id);
    return def ? vaultCardName(def) : id;
  };
  const vaultScores = Object.values(G.vaultBest || {});
  const vaultCards = getVaultModeCards();
  const picks = CardLibrary.filter((d) => d.category !== "ban_me")
    .map((d) => ({ id: d.id, count: G.globalModPicks[d.id] || 0 }))
    .sort((a, b) => b.count - a.count);
  const most = picks.length && picks[0].count > 0 ? `${cardName(picks[0].id)} (${picks[0].count}x)` : dash;
  const leastPick = picks.length ? picks[picks.length - 1] : null;
  const least = leastPick && picks[0].count > 0 ? `${cardName(leastPick.id)} (${leastPick.count}x)` : dash;
  const winners = Object.entries(G.winningModTicks || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map((e, i) => `${i + 1}. ${cardName(e[0])}`);
  return [
    {
      heading: "Runs",
      rows: [
        ["Runs played", G.runsCompleted],
        ["Wins", G.runsWon],
        ["Losses", G.runsLost],
        ["Win rate", G.runsCompleted > 0 ? `${Math.round((G.runsWon / G.runsCompleted) * 100)}%` : dash],
        ["Time played", G.totalRunTimeMs > 0 ? formatRunTime(G.totalRunTimeMs) : dash],
        ["Average winning run", G.runsWon > 0 ? formatRunTime(G.winningRunTimeMs / G.runsWon) : dash]
      ]
    },
    {
      heading: "Bests",
      rows: [
        ["Best Classic score", G.classicBest > 0 ? G.classicBest : dash],
        ["Best Vault Mode score", vaultScores.length ? Math.max(...vaultScores) : dash],
        ["Vault Mode cards beaten", `${countVaultCardsBeaten(vaultCards)} of ${vaultCards.length}`],
        ["Furthest table reached", G.bestStageReached > 0 ? G.bestStageReached : dash],
        ["Most spare shots in a win", G.runsWon > 0 ? G.maxSpareShots : dash],
        ["Most blues destroyed (1 table)", G.maxBluesDestroyedOneTable],
        ["Most cash earned (1 run)", `$${G.maxCurrencyEarnedOneRun}`],
        ["Largest crystal grown", `$${G.maxCrystalSeen}`],
        ["Largest crystal sold", `$${G.maxCrystalSold}`]
      ]
    },
    {
      // (Endless runs aren't in the runs, wins and losses above: they can't be won, see recordEndlessRunEnd)
      heading: "Endless",
      rows: [
        ["Endless runs", G.endlessRuns || 0],
        ["Furthest table", G.endlessBest > 0 ? `${G.endlessBest} (Lap ${G.endlessBestLap || getLapOfTable(G.endlessBest)})` : dash]
      ]
    },
    {
      heading: "Games of chance",
      rows: [
        ["Trivia answered right", pct(G.triviaCorrect, G.triviaAttempts)],
        ["Monty Hall won", pct(G.montyCorrect, G.montyAttempts)],
        ["Monty Hall switches won", pct(G.montySwitchWins, G.montySwitches)]
      ]
    },
    {
      heading: "Cards",
      rows: [
        ["Most taken", most],
        ["Least taken", least],
        ["Most played in wins", winners.length ? winners.join("\n") : dash]
      ],
      stacked: true // (card names are long: each value goes under its name)
    }
  ];
}
function showLifetimeStats() {
  const modal = document.getElementById("tip-modal");
  const content = document.getElementById("tip-modal-content");
  if (!modal || !content) return;
  modal.querySelector("h3").textContent = "Lifetime stats";
  modal.querySelector(".dev-menu-header").style.background = THEME.ink;
  content.innerHTML = "";
  getLifetimeStatSections().forEach((section, i) => {
    const head = document.createElement("div");
    head.className = "stats-heading";
    if (i) head.style.marginTop = "14px";
    head.textContent = section.heading;
    content.appendChild(head);
    section.rows.forEach(([name, value]) => {
      const row = document.createElement("div");
      row.className = "stats-row" + (section.stacked ? " is-stacked" : "");
      const n = document.createElement("span");
      n.className = "stats-name";
      n.textContent = name;
      const v = document.createElement("span");
      v.className = "stats-value";
      v.textContent = String(value);
      row.appendChild(n);
      row.appendChild(v);
      content.appendChild(row);
    });
  });
  content.scrollTop = 0;
  modalOverlay.style.display = "block";
  modal.style.display = "flex";
}

// ---- THE VAULT MODE BOX (the main menu's Vault Mode pocket): pick the card for a Vault Mode run, one color at a time.
// At the top, the picked card shown whole (as the setup screen shows its New Card), with what it does and its best
// score; under it a tab for each color (its symbol), with how many of its cards are beaten; then that color's cards
// as rows under its name, each
// with its best score on a yellow tag (a dash until it's beaten). Tapping a row picks it. It opens on the card last
// played, or on nothing picked yet ("Start vault run" waits for a pick). Closing it leaves the cue ball on its spot.
function openVaultPicker() {
  const menu = document.getElementById("action-mod-menu");
  const title = document.getElementById("action-menu-title");
  const top = document.getElementById("action-new-mod-section");
  const list = document.getElementById("action-mod-list");
  const playBtn = document.getElementById("action-play-btn");
  const closeBtn = document.getElementById("action-close-btn");
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  list.classList.remove("is-setup-list"); // (see openActionMenu)
  const cards = getVaultModeCards();
  const ofColor = (cat) =>
    cards.filter((d) => d.category === cat).sort((a, b) => vaultCardName(a).localeCompare(vaultCardName(b)));
  const scoreTag = (id) =>
    hasVaultBest(id)
      ? `<span class="vault-score">${GlobalStats.vaultBest[id]}</span>`
      : `<span class="vault-score is-none" aria-label="Not beaten yet">—</span>`;
  let pick = cards.some((d) => d.id === GlobalStats.vaultLastCard) ? GlobalStats.vaultLastCard : null;
  let tab = pick ? cards.find((d) => d.id === pick).category : VAULT_PICKER_COLORS[0];

  // (the setup screen's extras stay hidden here)
  ["action-playlog-row", "action-reset-run-btn", "action-countdown-text"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });
  title.innerText = `Vault Mode · ${countVaultCardsBeaten(cards)}/${cards.length} beaten`;
  closeBtn.style.display = "block";
  closeBtn.onclick = () => {
    menu.style.display = "none";
    AudioSys.buttonPress();
  };
  playBtn.parentElement.style.display = "block";
  playBtn.onclick = () => {
    if (!pick) return;
    AudioSys.buttonPress();
    startRun("vault", pick);
  };

  const render = () => {
    // The picked card
    top.style.display = "block";
    top.innerHTML = "";
    const row = document.createElement("div");
    row.className = "setup-new-card-row";
    const holder = document.createElement("div");
    holder.className = "setup-new-card";
    const text = document.createElement("div");
    text.className = "setup-new-card-text";
    const def = pick ? cards.find((d) => d.id === pick) : null;
    if (def) {
      const cardEl = createCardDOM({ id: def.id, ttl: 0 }, "proposed");
      cardEl.querySelector(".mod-card-title").textContent = vaultCardName(def);
      // (a lock where its duration would be: in The Vault it never counts down)
      cardEl.querySelector(".mod-ttl").innerHTML = lockIcon(THEME.white, 'width="11" height="11" aria-label="Never counts down"');
      holder.appendChild(cardEl);
      text.innerHTML =
        `<div class="setup-new-card-label"><span class="setup-new-card-eyebrow">In the vault:</span> ${esc(vaultCardName(def))}</div>` +
        `<div class="setup-new-card-tip">${parseCardTextHTML(def.description || "")}</div>` +
        `<div class="vault-pick-best">Best score ${scoreTag(def.id)}</div>`;
    } else {
      holder.innerHTML = `<div class="mod-card empty-slot">?</div>`;
      text.innerHTML =
        `<div class="setup-new-card-label"><span class="setup-new-card-eyebrow">Vault Mode</span> Pick a card</div>` +
        `<div class="setup-new-card-tip">${VAULT_PICKER_INTRO}</div>`;
    }
    row.appendChild(holder);
    row.appendChild(text);
    top.appendChild(row);

    // The color tabs
    const tabs = document.createElement("div");
    tabs.className = "vault-tabs";
    tabs.setAttribute("role", "tablist");
    VAULT_PICKER_COLORS.forEach((cat) => {
      const colorCards = ofColor(cat);
      const b = document.createElement("button");
      b.type = "button";
      b.className = `vault-tab ${CategoryConfig[cat].class}`;
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", cat === tab ? "true" : "false");
      // (the color's symbol and its count: the name is the list's heading, and too long for a tab on a phone)
      const beaten = countVaultCardsBeaten(colorCards);
      b.setAttribute("aria-label", `${CategoryConfig[cat].name}: ${beaten} of ${colorCards.length} beaten`);
      b.title = CategoryConfig[cat].name;
      b.innerHTML = `<span class="setup-chip"></span><span class="vault-tab-count">${beaten}/${colorCards.length}</span>`;
      b.onclick = () => {
        if (tab === cat) return;
        tab = cat;
        AudioSys.buttonPress();
        render();
        list.scrollTop = 0;
      };
      tabs.appendChild(b);
    });
    top.appendChild(tabs);

    // That color's cards, under its name
    list.innerHTML = "";
    const heading = document.createElement("div");
    heading.className = "vault-list-heading";
    heading.textContent = `${CategoryConfig[tab].name} cards:`;
    list.appendChild(heading);
    ofColor(tab).forEach((d) => {
      const r = document.createElement("button");
      r.type = "button";
      r.className = `dev-mod-item setup-row vault-pick-row ${CategoryConfig[d.category].class}` + (d.id === pick ? " is-picked" : "");
      r.setAttribute("aria-pressed", d.id === pick ? "true" : "false");
      r.innerHTML = `<span class="setup-chip"></span><span class="setup-row-title">${esc(vaultCardName(d))}</span>` + scoreTag(d.id);
      r.onclick = () => {
        if (pick === d.id) return;
        pick = d.id;
        AudioSys.buttonPress();
        const scroll = list.scrollTop;
        render();
        list.scrollTop = scroll;
      };
      list.appendChild(r);
    });

    playBtn.innerText = "Start vault run";
    playBtn.disabled = !pick;
    playBtn.style.opacity = pick ? "" : "0.5";
  };
  render();
  menu.style.display = "flex";
}

// The end screens of a Vault Mode run: one line naming its card, and (on a win) a note after it in red, "New best!" or
// the card's best. Shrunk to fit the width if the card's name is long. (See drawEndGame.)
function drawEndScreenVaultLine(y, zs, note) {
  const def = CardLibrary.find((d) => d.id === RuleState.vaultModeCard);
  if (!def) return;
  ctx.save();
  ctx.textBaseline = "middle";
  const text = `Vault Mode: ${parseCardTextPlain(def.title, CardState.heldCard)}`;
  let px = 13 * zs;
  const fontOf = (weight) => `${weight} ${px}px 'Archivo', sans-serif`;
  ctx.font = fontOf("bold");
  let textW = ctx.measureText(text).width;
  ctx.font = fontOf("900");
  let noteW = note ? ctx.measureText(note).width : 0;
  if (textW + noteW > WIDTH * 0.88) {
    px *= (WIDTH * 0.88) / (textW + noteW);
    textW *= px / (13 * zs);
    noteW *= px / (13 * zs);
  }
  const left = WIDTH / 2 - (textW + noteW) / 2;
  ctx.textAlign = "left";
  ctx.fillStyle = THEME.ink;
  ctx.font = fontOf("bold");
  ctx.fillText(text, left, y);
  if (note) {
    ctx.fillStyle = THEME.red;
    ctx.font = fontOf("900");
    ctx.fillText(note, left + textW, y);
  }
  ctx.restore();
}

// ---- THE CRYSTAL: while a crystal is growing, it sits in the table's top-right corner with its value beside it, and
// grows as its value does (RuleState.crystalSize). It's the project's crystal.png, its own lines only (no outline
// added around them), in ink or white, whichever reads better on the felt it's on (see inkOnFelt): ink on the tier
// felts, white on the shop's blue. Its value and the line under it take the same color. If the image hasn't loaded,
// a drawn crystal in the same lines stands in for it.
const crystalImg = new Image();
let crystalInk = null; // (the image's lines in ink)
let crystalWhite = null; // (the image's lines in white)
function tintCrystal(color) {
  const c = document.createElement("canvas");
  c.width = crystalImg.width;
  c.height = crystalImg.height;
  const cx = c.getContext("2d");
  cx.drawImage(crystalImg, 0, 0);
  cx.globalCompositeOperation = "source-in";
  cx.fillStyle = color;
  cx.fillRect(0, 0, c.width, c.height);
  return c;
}
crystalImg.onload = () => {
  crystalInk = tintCrystal(THEME.ink);
  crystalWhite = tintCrystal(THEME.white);
};
crystalImg.src = "crystal.png"; // (next to index.html; relative, so it works in any folder)

function drawCrystal(zs) {
  if (!RuleState.isCrystalGrowing) return;
  let cSize = RuleState.crystalSize * zs;
  let valText = `$${RuleState.crystalValue}`;
  let lineColor = inkOnFelt(PhysicsState.tableColor);
  ctx.save();
  ctx.font = "900 " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";
  let rightWidth = ctx.measureText(valText).width + cSize + 6 * zs;
  let left = WIDTH - 40 * zs - rightWidth;
  let midY = 40 * zs + 7.5 * zs;

  ctx.fillStyle = lineColor; // (the line under the crystal and its value)
  ctx.fillRect(left, 58 * zs, rightWidth, 2 * zs);
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillText(valText, WIDTH - 40 * zs, 40 * zs);

  let x = left;
  let y = midY - cSize / 2;
  let lines = lineColor === THEME.white ? crystalWhite : crystalInk;
  if (lines) {
    ctx.drawImage(lines, x, y, cSize, cSize);
  } else {
    // (no image: an angular crystal's outline and facet lines)
    let cx = x + cSize / 2;
    let h = cSize / 2;
    ctx.beginPath();
    ctx.moveTo(cx, midY - h);
    ctx.lineTo(cx + h * 0.6, midY - h * 0.3);
    ctx.lineTo(cx + h * 0.38, midY + h);
    ctx.lineTo(cx - h * 0.38, midY + h);
    ctx.lineTo(cx - h * 0.6, midY - h * 0.3);
    ctx.closePath();
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = "miter";
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - h * 0.6, midY - h * 0.3);
    ctx.lineTo(cx + h * 0.6, midY - h * 0.3);
    ctx.moveTo(cx, midY - h);
    ctx.lineTo(cx, midY + h);
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  ctx.restore();
}

function drawOverlayText() {
  // (the main menu's table text is its own: the title and the mode cards, see THE MAIN MENU)
  if (UIState.isMainMenu) {
    drawMainMenu();
    return;
  }
  let zs = PhysicsState.zoomScale || 1.0;
  // (set by drawGameStats to where the hazard lines end this frame; the tip and shot hint go below it)
  UIState.tableTextBottom = 0;

  let baseY = HEIGHT / 3 - 40 * zs;
  if (RuleState.isShowInfoActive) {
    baseY -= 20 * zs;
  }

  // (cash, bans, the tier and table, spare shots and the hazards are in the rails beside the table: see HUD RAILS)
  drawShopOverlays(zs);
  drawGameStats(zs, baseY);
  // while the shot hint is showing it takes the place of the tip (it comes back once the table stops)
  let isShotHintShowing = getShotHintLines().length > 0;
  if (!isShotHintShowing) drawTip(zs, baseY);
  drawShotHint(zs, baseY);
  drawCrystal(zs);
}

// ---- The end-of-run screen's buttons only take taps once it has been up for a moment, so a stray tap, or a finger
// still on the table from the last shot, doesn't leave the results before they're read. They show from the start,
// faded until then (they used to appear only after 2.5s, which looked like the game had stuck).
const END_SCREEN_TAP_DELAY_MS = 1000;
function isEndScreenTapReady() {
  return (
    !!UIState.endScreenShownAt &&
    performance.now() - UIState.endScreenShownAt >= END_SCREEN_TAP_DELAY_MS
  );
}
// ---- END SCREEN BUTTONS: two buttons side by side at the bottom of the end screen. "Retry" ("Play again" after a
// Vault Mode win) starts a new run of the same mode straight away (Vault Mode: with the same card in The Vault); a won
// Classic run has "Keep going" there instead, which carries the run on into Endless (see KEEP GOING); "Main menu" goes
// back to the menu. A tap anywhere else does nothing. They're drawn on the canvas with the rest of the end screen; their
// boxes (table units, as getCanvasPos gives taps) are kept in UIState.endScreenButtons for the taps (see pointerdown).
function drawEndScreenButtons(zs, centerY) {
  const ready = isEndScreenTapReady();
  const w = 156 * zs;
  const h = 46 * zs;
  const gap = 16 * zs;
  const first = canKeepGoing()
    ? { id: "keep", label: "Keep going" }
    : { id: "retry", label: RuleState.runWon ? "Play again" : "Retry" };
  const buttons = [
    { ...first, x: WIDTH / 2 - gap / 2 - w, fill: THEME.yellow },
    { id: "menu", label: "Main menu", x: WIDTH / 2 + gap / 2, fill: THEME.white }
  ].map((b) => ({ ...b, y: centerY - h / 2, w, h }));
  UIState.endScreenButtons = ready ? buttons : null; // (taps: only once ready)
  // (faded, without their shadow, until they can be tapped; then they pop up into place)
  const age = performance.now() - UIState.endScreenShownAt - END_SCREEN_TAP_DELAY_MS;
  const pop = !ready ? 0.96 : age < 220 ? 0.96 + 0.04 * Math.sin((Math.min(1, age / 220) * Math.PI) / 2) : 1;
  ctx.save();
  ctx.globalAlpha = ready ? 1 : 0.35;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "900 " + Math.floor(17 * zs) + "px 'Archivo', sans-serif";
  buttons.forEach((b) => {
    ctx.save();
    ctx.translate(b.x + w / 2, b.y + h / 2);
    ctx.scale(pop, pop);
    if (ready) {
      ctx.fillStyle = THEME.ink; // (a hard shadow, as the cards have)
      ctx.fillRect(-w / 2 + 4 * zs, -h / 2 + 4 * zs, w, h);
    }
    ctx.fillStyle = b.fill;
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 3 * zs;
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.fillStyle = THEME.ink;
    ctx.fillText(b.label.toUpperCase(), 0, 1 * zs);
    ctx.restore();
  });
  ctx.restore();
}
// The end screen's button under a tap, if any (with a little slack around each, for fingers)
function getEndScreenButtonAt(pos) {
  const slack = 6 * (PhysicsState.zoomScale || 1);
  return (UIState.endScreenButtons || []).find(
    (b) => pos.x >= b.x - slack && pos.x <= b.x + b.w + slack && pos.y >= b.y - slack && pos.y <= b.y + b.h + slack
  );
}
// "Retry" / "Play again": a new run of the mode just played, as if it had been picked on the menu (Vault Mode: the same
// card again, if it can still be picked; an Endless run that a Classic win kept going: Classic)
function retryRun() {
  const mode = RuleState.runMode;
  const card = RuleState.vaultModeCard;
  const fromClassic = !!RuleState.endlessFromClassic;
  clearRunState();
  openMainMenu();
  if (mode === "vault" && card && getVaultModeCards().some((d) => d.id === card)) startRun("vault", card);
  // (a run that kept going after a Classic win started as Classic: its Retry is a Classic run, to win and keep going
  // again. See KEEP GOING.)
  else startRun(mode === "endless" && !fromClassic ? "endless" : "classic");
}
// ---- KEEP GOING: a won Classic run can carry on into Endless from its end screen ("Keep going", in place of "Play
// again"). The win stays counted (lifetime stats, Classic's best). The run becomes an Endless run whose Lap 1 was that
// Classic run, and goes on with everything it has (spare shots, cash, hand slots, duration cap, the bonus slot's
// ability): the lap screen comes next, as at any lap's end (its options, the hand and bonus slot emptied),
// then Table 51. So a strong Classic run is a better start than Endless from the menu (see ENDLESS_START). Its play
// time so far went into the lifetime stats with the win, so the Endless end adds only the time since (keepGoingPlayMs).
// Nothing is saved until Table 51 is dealt: reopening the game before then shows the win again, with its button.
function canKeepGoing() {
  return RuleState.runEnded && RuleState.runWon && RuleState.runMode === "classic" && RuleState.progression !== "legacy";
}
function keepGoingIntoEndless() {
  if (!canKeepGoing()) return;
  PlayLog.keepGoing(); // (the play log's entry for the run goes on: see the LEGEND's KEEP GOING)
  RuleState.runMode = "endless";
  RuleState.endlessFromClassic = true;
  RuleState.keepGoingPlayMs = getRunPlayMs();
  RuleState.endlessBestAtStart = GlobalStats.endlessBest || 0;
  RuleState.runEnded = false;
  RuleState.runWon = false;
  RuleState.finalScore = 0;
  UIState.endScreenShownAt = 0;
  UIState.endScreenButtons = null;
  UIState.endGameAnimStart = 0;
  // (what the end of the last table skips when the run ends there: see processStageAdvancement)
  RuleState.lastActiveHazardIds = getActiveHazards();
  RuleState.lastActiveHazardId = RuleState.lastActiveHazardIds[0] || null;
  soakSponge();
  countDownHourglass();
  countDownBreaker();
  // (no shop after a lap's last table: the lap screen comes instead. A won run reopened on its end screen has its shop
  // set up behind it, as the win had made it the next thing: that goes too.)
  RuleState.isShopNext = false;
  RuleState.isShopActive = false;
  RuleState.currentStage++;
  RuleState.currentStageShots = 0;
  AudioSys.playProceduralStageMusic(); // (the win faded the music out)
  generateStage();
  UIState.isTransitioning = false;
}
// A run's play time as the end screens show it: "4m 12s", or "1h 4m 12s"
function formatRunTime(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  return h > 0 ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`;
}

// ---- THE END SCREEN'S GRAPH: cash, spare shots and shots per table where each tier ended, from the run's start to its
// end. Classic and Vault Mode show every tier ("Tier 3"). An Endless run, whose tiers can run to dozens, shows its start,
// its end and, between them, every 2nd, 3rd... tier, as few as keep it to ENDLESS_GRAPH_MAX_POINTS points in all: the
// shape of the run is still there, and each point's numbers stay readable. Its points are named by table ("Table 100"),
// since Tier 3 comes round every lap. (Points saved before v39 have no table: it comes from their name, "Tier 2" being
// Table 20 and "Lap 2" Table 100, as they only counted from Table 1.)
const ENDLESS_GRAPH_MAX_POINTS = 7;
function getEndGraphPoints() {
  const fromMenu = isEndlessRun() && !RuleState.endlessFromClassic;
  let start = {
    label: "Start",
    table: fromMenu ? ENDLESS_START.table - 1 : 0,
    ratio: 1.0,
    spares: getStartingShots(), // (every mode's: a run that kept going from Classic started as Classic)
    money: fromMenu ? ENDLESS_START.cash : BaseConfig.STARTING_CURRENCY
  };
  const tableOf = (p) => {
    if (p.table) return p.table;
    let m = /^(Tier|Lap) (\d+)$/.exec(p.label || "");
    if (m) return Number(m[2]) * (m[1] === "Lap" ? TABLES_PER_LAP : TABLES_PER_TIER);
    return RuleState.currentStage;
  };
  let points = (RuleState.tierRatioHistory || []).map((p) => ({ ...p, table: tableOf(p), spares: Math.max(0, p.spares || 0) }));
  if (!isEndlessRun()) {
    return [start, ...points].map((p) => ({ ...p, display: String(p.label).replace(/^T(\d+)$/, "Tier $1") }));
  }
  let end = points.filter((p) => p.label === "End");
  let tiers = points.filter((p) => p.label !== "End");
  let room = ENDLESS_GRAPH_MAX_POINTS - 1 - end.length; // (for the tiers: all but the start and the end)
  let every = Math.max(1, Math.ceil(tiers.length / Math.max(1, room)));
  let kept = tiers.filter((p, i) => (i + 1) % every === 0);
  return [start, ...kept, ...end].map((p) => ({
    ...p,
    display: p.label === "Start" || p.label === "End" ? p.label : `Table ${p.table}`
  }));
}
// The Endless end screen's lines under "Reached Table ...": the best (a new one, or the one to beat), then what cost the
// last spare shot and the hazards on that table (see onSpareShotLost)
function drawEndScreenEndlessLines(y, zs) {
  const before = RuleState.endlessBestAtStart || 0;
  const best = Math.max(GlobalStats.endlessBest || 0, RuleState.currentStage);
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = RuleState.currentStage > before ? THEME.red : THEME.ink;
  ctx.font = "900 " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";
  ctx.fillText(
    RuleState.currentStage > before
      ? before > 0
        ? `New best! (it was Table ${before})`
        : "Your first Endless best"
      : `Best: Table ${best} (Lap ${GlobalStats.endlessBestLap || getLapOfTable(best)})`,
    WIDTH / 2,
    y
  );
  const loss = RuleState.lastSpareLoss;
  ctx.fillStyle = THEME.ink;
  ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";
  ctx.fillText(`Out of spare shots: the last went on ${loss ? loss.cause : "a missed shot"}`, WIDTH / 2, y + 19 * zs);
  if (loss && loss.hazards && loss.hazards.length) {
    // (the table's hazards, one to a line: a hazard's name can be a whole sentence, and each one shrinks to fit the width
    // if it has to. As many lines as fit above the graph's key (drawn 12 above the graph, see drawEndGame), up to 3, at
    // least 1; the last one says "+N more" for any left out.)
    ctx.fillStyle = THEME.grey;
    const firstY = y + 36 * zs;
    const step = 15 * zs;
    const lastY = HEIGHT * 0.48 - 28 * zs;
    const room = Math.max(1, Math.min(3, Math.floor((lastY - firstY) / step) + 1));
    let lines = loss.hazards.slice(0, room).map(hazardTitle);
    if (loss.hazards.length > room) lines[room - 1] += ` (+${loss.hazards.length - room} more)`;
    lines.forEach((name, i) => {
      let text = (i === 0 ? "Hazards: " : "") + name;
      let size = 12;
      ctx.font = "bold " + Math.floor(size * zs) + "px 'Archivo', sans-serif";
      while (size > 8 && ctx.measureText(text).width > WIDTH * 0.9) {
        size--;
        ctx.font = "bold " + Math.floor(size * zs) + "px 'Archivo', sans-serif";
      }
      ctx.fillText(text, WIDTH / 2, firstY + i * step);
    });
  }
  ctx.restore();
}
function drawEndGame() {
  if (!RuleState.runEnded) return;
  if (!UIState.endScreenShownAt) UIState.endScreenShownAt = performance.now();

  let zs = PhysicsState.zoomScale || 1.0;
  ctx.save();

  // Bauhaus end screens: a paper page with a band across the top carrying the big title (black for game over, yellow
  // for a win) and a red shape beside it; everything below is ink on paper
  ctx.fillStyle = THEME.paper;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  let bandH = HEIGHT * (RuleState.runWon ? 0.2 : 0.3);
  ctx.fillStyle = RuleState.runWon ? THEME.yellow : THEME.ink;
  ctx.fillRect(0, 0, WIDTH, bandH);
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(0, bandH, WIDTH, 4 * zs);
  ctx.fillStyle = THEME.red;
  ctx.strokeStyle = RuleState.runWon ? THEME.ink : THEME.white;
  ctx.lineWidth = 3 * zs;
  ctx.beginPath();
  if (RuleState.runWon) ctx.arc(WIDTH - 52 * zs, bandH * 0.62, 26 * zs, 0, Math.PI * 2);
  else ctx.rect(WIDTH - 78 * zs, bandH * 0.62 - 26 * zs, 52 * zs, 52 * zs);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // (the time actually played, see RUN TIME: shown on both end screens, above the title)
  const runTimeStr = formatRunTime(getRunPlayMs());
  if (RuleState.runWon) {
    ctx.fillStyle = THEME.ink;
    ctx.font = "bold " + Math.floor(14 * zs) + "px 'Archivo', sans-serif";
    ctx.fillText(`Run time: ${runTimeStr}`, WIDTH / 2, HEIGHT * 0.15 - 35 * zs);

    ctx.fillStyle = THEME.ink;
    ctx.font = "900 " + Math.floor(48 * zs) + "px 'Archivo', sans-serif";
    ctx.fillText("YOU WIN!", WIDTH / 2, HEIGHT * 0.15);

    let startY = HEIGHT * 0.24;
    let lh = 20 * zs;

    let t = UIState.endGameAnimStart
      ? performance.now() - UIState.endGameAnimStart
      : 2500;

    let sparesScore = Math.max(0, RuleState.shotsRemaining) * 10;
    let moneyScore = RuleState.blueCurrency;
    let uniqueMods = Object.keys(RuleState.modUsageTracker).length;
    let avgShotsNum =
      RuleState.currentStage > 0 ? RuleState.shots / RuleState.currentStage : 1;
    let efficiencyBonus = Math.floor(
      BaseConfig.EFFICIENCY_BONUS_BASE / Math.max(1, avgShotsNum)
    );

    let finalScore =
      RuleState.finalScore ||
      sparesScore + moneyScore + uniqueMods * 5 + efficiencyBonus;

    ctx.font = "bold " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";

    let xOffset = 75 * zs;

    const drawLine = (label, val, y, delay) => {
      if (t > delay) {
        let pop =
          t - delay < 200
            ? 1 + 0.1 * Math.sin(((t - delay) / 200) * Math.PI)
            : 1;
        ctx.save();
        ctx.translate(WIDTH / 2 + xOffset, y);
        ctx.scale(pop, pop);

        ctx.textAlign = "right";
        ctx.fillStyle = THEME.ink;
        ctx.fillText(label, -5 * zs, 0);

        ctx.textAlign = "left";
        ctx.fillStyle = THEME.ink;
        ctx.fillText(val.toString(), 5 * zs, 0);
        ctx.restore();
      }
    };

    drawLine(
      `Spare shots left (${Math.max(0, RuleState.shotsRemaining)} x10):`,
      sparesScore,
      startY,
      500
    );
    drawLine(
      `Unique cards taken (${uniqueMods} x5):`,
      uniqueMods * 5,
      startY + lh,
      1000
    );
    drawLine(
      `Shot ratio bonus (${BaseConfig.EFFICIENCY_BONUS_BASE}/${avgShotsNum.toFixed(2)}):`,
      efficiencyBonus,
      startY + lh * 2,
      1500
    );
    drawLine(`Leftover cash:`, moneyScore, startY + lh * 3, 2000);

    if (t > 2500) {
      ctx.strokeStyle = THEME.ink;
      ctx.lineWidth = 2 * zs;
      ctx.beginPath();
      let lineY = startY + lh * 3.8;
      ctx.moveTo(WIDTH * 0.15, lineY);
      ctx.lineTo(WIDTH * 0.85, lineY);
      ctx.stroke();

      ctx.textAlign = "right";
      ctx.fillStyle = THEME.ink;
      ctx.font = "900 " + Math.floor(20 * zs) + "px 'Archivo', sans-serif";
      ctx.fillText(
        "Final score:",
        WIDTH / 2 + xOffset - 5 * zs,
        lineY + 20 * zs
      );

      let displayScore = finalScore;
      if (t < 4500) {
        let ease = (t - 2500) / 2000;
        ease = 1 - Math.pow(1 - ease, 3);
        displayScore = Math.floor(finalScore * ease);
      }

      ctx.textAlign = "left";
      ctx.fillStyle = THEME.red;
      ctx.fillText(
        displayScore.toString(),
        WIDTH / 2 + xOffset + 5 * zs,
        lineY + 20 * zs
      );
    }
    // (Vault Mode: the run's card, and whether this is its best score, in the gap between the final score and the
    // graph, see GAME MODES)
    if (isVaultModeRun() && t > 4500) {
      let best = GlobalStats.vaultBest[RuleState.vaultModeCard];
      let note = best === undefined ? "" : finalScore >= best ? " · New best!" : ` · Best: ${best}`;
      let gapTop = startY + lh * 3.8 + 34 * zs;
      let gapBottom = HEIGHT * 0.48 - 22 * zs;
      drawEndScreenVaultLine((gapTop + gapBottom) / 2, zs, note);
    }
  } else {
    ctx.fillStyle = THEME.white;
    ctx.font = "bold " + Math.floor(14 * zs) + "px 'Archivo', sans-serif";
    ctx.fillText(`Run time: ${runTimeStr}`, WIDTH / 2, HEIGHT * 0.22 - 35 * zs);

    ctx.fillStyle = THEME.white;
    ctx.font = "900 " + Math.floor(48 * zs) + "px 'Archivo', sans-serif";
    ctx.fillText("GAME OVER", WIDTH / 2, HEIGHT * 0.22);

    ctx.fillStyle = THEME.ink;
    ctx.font = "900 " + Math.floor(20 * zs) + "px 'Archivo', sans-serif";
    // (Vault Mode's is shorter, "Reached Table 12/30", to sit on one line with its card under it)
    ctx.fillText(
      isVaultModeRun()
        ? `Reached Table ${RuleState.currentStage}/${getFinalStage()}`
        : isEndlessRun()
          ? `Reached Table ${RuleState.currentStage} · Lap ${getLapOf(RuleState.currentStage) + 1}`
          : `Reached Table ${RuleState.currentStage} out of ${BaseConfig.FINAL_STAGE}`,
      WIDTH / 2,
      HEIGHT * 0.32
    );
    if (isVaultModeRun()) drawEndScreenVaultLine(HEIGHT * 0.32 + 30 * zs, zs, "");
    if (isEndlessRun()) drawEndScreenEndlessLines(HEIGHT * 0.32 + 25 * zs, zs);
  }

  if (RuleState.tierRatioHistory && RuleState.tierRatioHistory.length > 0) {
    let graphW = WIDTH * 0.8;
    let graphH = HEIGHT * 0.23;
    let graphX = (WIDTH - graphW) / 2;
    let graphY = HEIGHT * 0.48;

    ctx.font = "bold " + Math.floor(12 * zs) + "px 'Archivo', sans-serif";
    let legY = graphY - 12 * zs;

    ctx.fillStyle = THEME.green;
    ctx.textAlign = "right";
    ctx.fillText("Cash", WIDTH / 2 - 50 * zs, legY);

    ctx.fillStyle = THEME.ink;
    ctx.textAlign = "center";
    ctx.fillText("Spare shots", WIDTH / 2, legY);

    ctx.fillStyle = THEME.blue;
    ctx.textAlign = "left";
    ctx.fillText("Shots per table", WIDTH / 2 + 50 * zs, legY);

    ctx.fillStyle = THEME.white;
    ctx.fillRect(graphX, graphY, graphW, graphH);
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 2 * zs;
    ctx.strokeRect(graphX, graphY, graphW, graphH);

    let history = getEndGraphPoints();

    const getMinMax = (key) => {
      let min = Math.min(...history.map((d) => d[key] || 0));
      let max = Math.max(...history.map((d) => d[key] || 0));
      let range = max - min;

      if (range === 0) {
        min -= 1;
        max += 1;
        range = 2;
      } else {
        min -= range * 0.2;
        max += range * 0.2;
        range = max - min;
      }
      return { min, max, range };
    };

    let statsR = getMinMax("ratio");
    let statsS = getMinMax("spares");
    let statsM = getMinMax("money");

    let stepX = history.length > 1 ? graphW / (history.length - 1) : graphW / 2;

    const drawLine = (key, stats, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 3 * zs;
      ctx.lineJoin = "round";
      ctx.beginPath();

      history.forEach((point, i) => {
        let val = point[key] || 0;
        let px = history.length === 1 ? graphX + stepX : graphX + i * stepX;
        let py = graphY + graphH - ((val - stats.min) / stats.range) * graphH;

        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    };

    drawLine("money", statsM, THEME.green);
    drawLine("spares", statsS, THEME.ink);
    drawLine("ratio", statsR, THEME.blue);

    const drawDots = (key, stats, color) => {
      history.forEach((point, i) => {
        let val = point[key] || 0;
        let px = history.length === 1 ? graphX + stepX : graphX + i * stepX;
        let py = graphY + graphH - ((val - stats.min) / stats.range) * graphH;

        ctx.beginPath();
        ctx.rect(px - 4 * zs, py - 4 * zs, 8 * zs, 8 * zs); // (square markers)
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = THEME.ink;
        ctx.lineWidth = 2 * zs;
        ctx.stroke();
      });
    };

    drawDots("money", statsM, THEME.green);
    drawDots("spares", statsS, THEME.ink);
    drawDots("ratio", statsR, THEME.blue);

    ctx.textAlign = "center";

    // (the names under the points: an Endless run's are tables, "Table 100", as many as fit at a size; if even the
    // smallest is too wide for the gap between points, just the numbers)
    let labelSize = 12;
    let widest = (size) => {
      ctx.font = "bold " + Math.floor(size * zs) + "px 'Archivo', sans-serif";
      return Math.max(...history.map((p) => ctx.measureText(p.display).width));
    };
    while (labelSize > 10 && widest(labelSize) > stepX * 0.92) labelSize--;
    if (widest(labelSize) > stepX * 0.92) history.forEach((p) => (p.display = p.display.replace(/^Table /, "")));

    history.forEach((point, i) => {
      let px = history.length === 1 ? graphX + stepX : graphX + i * stepX;

      ctx.fillStyle = THEME.grey;
      ctx.font = "bold " + Math.floor(labelSize * zs) + "px 'Archivo', sans-serif";
      let startDataY = graphY + graphH + 18 * zs;
      ctx.fillText(point.display, px, startDataY);

      ctx.fillStyle = THEME.green;
      ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";
      ctx.fillText(`$${point.money || 0}`, px, startDataY + 16 * zs);

      ctx.fillStyle = THEME.ink;
      ctx.fillText(`${point.spares || 0}`, px, startDataY + 30 * zs);

      ctx.fillStyle = THEME.blue;
      ctx.fillText((point.ratio || 0).toFixed(2), px, startDataY + 44 * zs);
    });

    drawEndScreenButtons(zs, HEIGHT * 0.885);
  } else {
    drawEndScreenButtons(zs, HEIGHT * 0.65);
  }

  ctx.restore();
}

// which: "bumper" draws the pockets in the table's edge (drawn under the table text), "holes" draws the holes in the
// middle of the table (drawn over the table text, under the balls: see BLUE HOLES)
function drawPockets(which = "bumper") {
  for (let p of PhysicsState.activePockets) {
    if (!!p.isHole !== (which === "holes")) continue;
    let currentPocketRadius = getPocketRadius(p);

    if (p.type.startsWith("shop")) {
      let disabled = !isShopPocketAvailable(p);

      ctx.fillStyle = disabled ? withAlpha(THEME.ink, 0.4) : THEME.ink;
      ctx.beginPath();
      ctx.arc(p.x, p.y, currentPocketRadius, 0, Math.PI * 2);
      ctx.fill();

      if (disabled) {
        ctx.strokeStyle = withAlpha(THEME.white, 0.7); // (a cross: this pocket can't be used right now)
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(p.x - 10, p.y - 10);
        ctx.lineTo(p.x + 10, p.y + 10);
        ctx.moveTo(p.x + 10, p.y - 10);
        ctx.lineTo(p.x - 10, p.y + 10);
        ctx.stroke();
      } else {
        ctx.strokeStyle = THEME.white; // (a white ring: black alone is faint on the shop's blue table)
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(p.x, p.y, currentPocketRadius, 0, Math.PI * 2);
        ctx.stroke();
      }
      continue;
    }

    let isHungry = p.isSafe === false;

    ctx.fillStyle = isHungry ? THEME.red : THEME.ink;
    if (isHoleInactive(p)) ctx.globalAlpha = 0.3; // (a ghost hole: drawn faintly, see BLUE HOLES)
    ctx.beginPath();
    if (p.isHole && p.isSquare) {
      ctx.rect(p.x - currentPocketRadius, p.y - currentPocketRadius, currentPocketRadius * 2, currentPocketRadius * 2);
    } else {
      ctx.arc(p.x, p.y, currentPocketRadius, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.globalAlpha = 1;

    if (PhysicsState.isBlackHole && !p.isMontyClosed) {
      let t = (performance.now() % 1500) / 1500;
      let expandedRadius = currentPocketRadius * 2.0;

      let outRadius =
        currentPocketRadius + (expandedRadius - currentPocketRadius) * t;
      let outAlpha = 0.6 * (1 - t);
      ctx.strokeStyle = withAlpha(THEME.ink, outAlpha);
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, outRadius, 0, Math.PI * 2);
      ctx.stroke();

      let inRadiusRed =
        expandedRadius - (expandedRadius - currentPocketRadius) * t;
      let inAlphaRed = 0.6 * (1 - t);
      ctx.strokeStyle = withAlpha(THEME.red, inAlphaRed);
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, inRadiusRed, 0, Math.PI * 2);
      ctx.stroke();

      let tBlue = (t + 0.5) % 1.0;
      let inRadiusBlue =
        expandedRadius - (expandedRadius - currentPocketRadius) * tBlue;
      let inAlphaBlue = 0.6 * (1 - tBlue);
      ctx.strokeStyle = withAlpha(THEME.blue, inAlphaBlue);
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, inRadiusBlue, 0, Math.PI * 2);
      ctx.stroke();
    }

    // (closed pockets show a barrier: see drawPocketBarriers. Monty Hall's marks go on every pocket it hasn't closed
    // itself, even one that's shut for now by something else, such as the "Pockets are locked" hazard: the barrier says
    // the pocket is shut until it opens, the mark that it's still in the game.)
    let exclusions = [];
    if (!p.isMontyClosed && !p.type.startsWith("shop")) {
      if (p.isMontyTested) {
        exclusions.push({ color: THEME.yellow, type: "check" });
      } else if (RuleState.isMontyHallActive) {
        exclusions.push({ color: THEME.yellow, type: "question" });
      }
    }

    if (UIState.isCallingShot && !p.type.startsWith("shop")) {
      let t = (performance.now() % 1000) / 1000;
      let expandedRadius = currentPocketRadius * 1.8;
      let outRadius =
        currentPocketRadius + (expandedRadius - currentPocketRadius) * t;
      let outAlpha = 0.8 * (1 - t);
      // (black with a white ring inside, so it shows on every table color)
      ctx.strokeStyle = withAlpha(THEME.ink, outAlpha);
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(p.x, p.y, outRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = withAlpha(THEME.white, outAlpha);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1, outRadius - 3), 0, Math.PI * 2);
      ctx.stroke();
    }

    if (exclusions.length > 0) {
      let inX = p.x === 0 ? 1 : p.x === WIDTH ? -1 : 0;
      let inY = p.y === 0 ? 1 : p.y === HEIGHT ? -1 : 0;

      const drawMark = (offsetX, offsetY, mark) => {
        let cx = p.x + offsetX;
        let cy = p.y + offsetY;

        if (mark.type === "x") {
          const drawCross = () => {
            ctx.beginPath();
            ctx.moveTo(cx - 5, cy - 5);
            ctx.lineTo(cx + 5, cy + 5);
            ctx.moveTo(cx + 5, cy - 5);
            ctx.lineTo(cx - 5, cy + 5);
            ctx.stroke();
          };
          ctx.strokeStyle = mark.color;
          ctx.lineWidth = 5; // (thick enough to read inside the black pocket on its own)
          drawCross();
        } else if (mark.type === "question") {
          ctx.fillStyle = mark.color;
          ctx.font = "bold 16px 'Archivo', sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("?", cx, cy + 1);
        } else if (mark.type === "check") {
          ctx.fillStyle = mark.color;
          ctx.font = "bold 16px 'Archivo', sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("✓", cx, cy + 1);
        }
      };

      exclusions.forEach((ex, idx) => {
        let offsetX, offsetY;
        if (inY === 0) {
          offsetX = inX * 14;
          offsetY =
            exclusions.length === 1
              ? 0
              : exclusions.length === 2
                ? idx === 0
                  ? -12
                  : 12
                : idx === 0
                  ? -12
                  : idx === 1
                    ? 0
                    : 12;
        } else {
          if (exclusions.length === 1) {
            offsetX = inX * 12;
            offsetY = inY * 12;
          } else if (exclusions.length === 2) {
            offsetX = inX * (idx === 0 ? 8 : 22);
            offsetY = inY * (idx === 0 ? 22 : 8);
          } else {
            offsetX = inX * (idx === 0 ? 6 : idx === 1 ? 14 : 22);
            offsetY = inY * (idx === 0 ? 22 : idx === 1 ? 14 : 6);
          }
        }
        // (a side pocket with a barrier across its mouth: the mark sits out in front of the line, in the part of the
        // pocket on the felt's side, so the line doesn't run through it. A corner pocket's barrier cuts across the
        // corner well in front of its mark.)
        if ((inX === 0 || inY === 0) && isEdgePocket(p) && getPocketBarriers(p).length > 0) {
          let front = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE + 9;
          if (inY === 0) offsetX = inX * front;
          else offsetY = inY * front;
        }
        drawMark(offsetX, offsetY, ex);
      });
    }
  }
}

// ---- Pocket barriers, drawn (see CLOSED POCKETS: BARRIERS). A closed pocket gets a straight line across its mouth (see
// getPocketMouthLine): its front edge is where balls bounce. More than one barrier on a pocket: the lines stack side by
// side, front to back, like the rings of "Pockets attract target & penalty balls". A hole in the middle of the table
// gets rings inside its edge instead (balls kept out roll over it). The look says who's kept out:
//   "all"    red: closed to every ball (Pockets are locked, Call your shots, Monty Hall)
//   "white"  white: closed to the white ball (White ball can't be pocketed)
//   "blue"   blue: closed to blue balls (Blue balls can't be pocketed)
// When a barrier goes (a locked pocket opens, a called pocket...), its line fades out (BARRIER_DROP_MS).
const BARRIER_DROP_MS = 350;
const BARRIER_LINE = 3.5; // (each line's thickness, before CHUNK_SCALE: three fit in the cushion's depth)
function getPocketBarriers(p) {
  if (p.type.startsWith("shop") || isHoleInactive(p)) return [];
  let kinds = [];
  if (isPocketLocked(p)) kinds.push("all");
  if (RuleState.isWhiteIgnore) kinds.push("white");
  if (RuleState.isBlueIgnore) kinds.push("blue");
  return kinds;
}
function drawPocketBarriers() {
  const now = performance.now();
  ctx.save();
  for (let p of PhysicsState.activePockets) {
    if (p.type.startsWith("shop")) continue;
    let kinds = getPocketBarriers(p);
    let before = p.barrierKinds || kinds; // (first frame: nothing fades)
    // a barrier that went fades out in the place it had
    before.forEach((k, slot) => {
      if (!kinds.includes(k)) (p.barrierDrops = p.barrierDrops || []).push({ kind: k, slot, start: now });
    });
    p.barrierKinds = kinds;
    kinds.forEach((k, slot) => drawBarrierLine(p, k, slot));
    if (p.barrierDrops) {
      p.barrierDrops = p.barrierDrops.filter((drop) => now - drop.start < BARRIER_DROP_MS && !kinds.includes(drop.kind));
      p.barrierDrops.forEach((drop) => {
        ctx.globalAlpha = 1 - (now - drop.start) / BARRIER_DROP_MS;
        drawBarrierLine(p, drop.kind, drop.slot);
        ctx.globalAlpha = 1;
      });
    }
  }
  ctx.restore();
}
// One barrier line, in its slot (0 = the front line, where balls bounce; each next one sits behind it)
// ("all", closed to every ball, is a gate of the three ball colors: red, white and blue, one after another)
const BARRIER_ALL_COLORS = [THEME.red, THEME.white, THEME.blue];
function drawBarrierLine(p, kind, slot) {
  const unit = BaseConfig.CHUNK_SCALE;
  const t = BARRIER_LINE * unit;
  const colors = kind === "white" ? [THEME.white] : kind === "blue" ? [THEME.blue] : BARRIER_ALL_COLORS;
  if (p.isHole) {
    // (rings just inside the hole's edge, the first one outermost; a gate's ring in three equal arcs of its colors)
    let r = getPocketRadius(p) - t * (slot + 0.5);
    if (r <= t / 2) return;
    const ring = () => {
      ctx.beginPath();
      if (p.isSquare) ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
      else ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    };
    ctx.lineWidth = t;
    const perimeter = p.isSquare ? 8 * r : 2 * Math.PI * r;
    const seg = perimeter / colors.length;
    colors.forEach((color, i) => {
      ctx.setLineDash(colors.length > 1 ? [seg, perimeter - seg] : []);
      ctx.lineDashOffset = -i * seg;
      ctx.strokeStyle = color;
      ring();
      ctx.stroke();
    });
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
    return;
  }
  const d = BaseConfig.CUSHION_DEPTH * BaseConfig.CHUNK_SCALE;
  const line = getPocketMouthLine(p, d);
  if (!line) return;
  // the strip between depths v1 (front) and v0 (back), its ends on the jaws
  const v1 = d - slot * t * line.depthPerUnit;
  const v0 = v1 - t * line.depthPerUnit;
  if (v0 < -0.5) return; // (no room left in the mouth)
  const [A1, B1] = line.ends(v1);
  const [A0, B0] = line.ends(v0);
  const lerp = (P, Q, f) => ({ x: P.x + (Q.x - P.x) * f, y: P.y + (Q.y - P.y) * f });
  // (the strip from fraction f0 to f1 of the way across the mouth)
  const strip = (f0 = 0, f1 = 1) => {
    ctx.beginPath();
    let a1 = lerp(A1, B1, f0);
    let b1 = lerp(A1, B1, f1);
    let b0 = lerp(A0, B0, f1);
    let a0 = lerp(A0, B0, f0);
    ctx.moveTo(a1.x, a1.y);
    ctx.lineTo(b1.x, b1.y);
    ctx.lineTo(b0.x, b0.y);
    ctx.lineTo(a0.x, a0.y);
    ctx.closePath();
  };
  // (a gate's colors in equal parts across the mouth; each part gets a thin ink edge, so a white one still shows on
  // the lightest felt)
  colors.forEach((color, i) => {
    strip(i / colors.length, (i + 1) / colors.length);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 1 * unit;
    ctx.stroke();
  });
}

function drawShockwaves() {
  const totalDurationMs = 300;
  const colors = [THEME.ink, THEME.yellow, THEME.red, THEME.red, THEME.ink];
  const numLayers = colors.length;
  const maxStaggerMs = totalDurationMs * 0.4;
  const staggerStepMs = maxStaggerMs / (numLayers - 1);
  const ringDurationMs = totalDurationMs - maxStaggerMs;
  const expandMs = ringDurationMs * 0.7;
  const fadeMs = ringDurationMs * 0.3;

  for (let i = PhysicsState.shockwaves.length - 1; i >= 0; i--) {
    let sw = PhysicsState.shockwaves[i];

    if (sw.alpha !== undefined) {
      sw.radius += 8 * frameScale();
      sw.alpha -= 0.04 * frameScale();
      if (sw.alpha <= 0) {
        PhysicsState.shockwaves.splice(i, 1);
        continue;
      }
      ctx.globalAlpha = Math.max(0, sw.alpha);
      ctx.strokeStyle = THEME.ink;
      ctx.lineWidth = 4 * sw.alpha;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1.0;
      continue;
    }

    let elapsed = performance.now() - sw.startTime;

    if (elapsed > totalDurationMs) {
      PhysicsState.shockwaves.splice(i, 1);
      continue;
    }

    ctx.save();

    const props = getDynamicProperties();
    const baseRadius = props.ballRadius * 1.5;
    const maxRadius = props.ballRadius * 7.5;

    colors.forEach((color, index) => {
      let delayMs = index * staggerStepMs;
      let ringElapsed = elapsed - delayMs;

      if (ringElapsed > 0 && ringElapsed < ringDurationMs) {
        let progress = Math.min(1, ringElapsed / expandMs);

        let currentRadius = baseRadius + (maxRadius - baseRadius) * progress;
        let alpha = 1.0;

        if (ringElapsed > expandMs) {
          let fadeProgress = (ringElapsed - expandMs) / fadeMs;
          alpha = Math.max(0, 1.0 - fadeProgress);
        }

        ctx.strokeStyle = color;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 2.5 * BaseConfig.CHUNK_SCALE;
        ctx.beginPath();
        ctx.arc(sw.x, sw.y, currentRadius, 0, Math.PI * 2);
        ctx.stroke();
      }
    });

    ctx.restore();
  }
}

function rayVsAABB(px, py, dx, dy, bounds, padding) {
  let minX = bounds.min.x - padding;
  let maxX = bounds.max.x + padding;
  let minY = bounds.min.y - padding;
  let maxY = bounds.max.y + padding;

  let invDx = 1 / (dx === 0 ? 1e-10 : dx);
  let invDy = 1 / (dy === 0 ? 1e-10 : dy);

  let t1 = (minX - px) * invDx;
  let t2 = (maxX - px) * invDx;
  let t3 = (minY - py) * invDy;
  let t4 = (maxY - py) * invDy;

  let tminX = Math.min(t1, t2);
  let tmaxX = Math.max(t1, t2);
  let tminY = Math.min(t3, t4);
  let tmaxY = Math.max(t3, t4);

  let tmin = Math.max(tminX, tminY);
  let tmax = Math.min(tmaxX, tmaxY);

  if (tmax < 0 || tmin > tmax) return null;

  let dist = tmin < 0 ? 0.1 : tmin;

  let nx = 0,
    ny = 0;
  if (tmin === t1) nx = -1;
  else if (tmin === t2) nx = 1;
  else if (tmin === t3) ny = -1;
  else if (tmin === t4) ny = 1;
  else if (tmin < 0) {
    nx = -dx;
    ny = -dy;
  }

  return { distance: dist, normal: { x: nx, y: ny } };
}

function rayVsLineSegment(px, py, dx, dy, ax, ay, bx, by) {
  let v1x = px - ax;
  let v1y = py - ay;
  let v2x = bx - ax;
  let v2y = by - ay;
  let v3x = -dy;
  let v3y = dx;
  let dot = v2x * v3x + v2y * v3y;
  if (Math.abs(dot) < 0.000001) return null;
  let t1 = (v2x * v1y - v2y * v1x) / dot;
  let t2 = (v1x * v3x + v1y * v3y) / dot;
  if (t1 >= 0 && t2 >= 0 && t2 <= 1) {
    return { distance: t1, normal: { x: -v2y, y: v2x } };
  }
  return null;
}

function rayVsPolygon(px, py, dx, dy, vertices, padding) {
  let minDist = Infinity;
  let hitNormal = null;

  for (let i = 0; i < vertices.length; i++) {
    let p1 = vertices[i];
    let p2 = vertices[(i + 1) % vertices.length];

    let edgeDx = p2.x - p1.x;
    let edgeDy = p2.y - p1.y;
    let edgeLen = Math.hypot(edgeDx, edgeDy);
    if (edgeLen === 0) continue;

    let nx = edgeDy / edgeLen;
    let ny = -edgeDx / edgeLen;

    if (dx * nx + dy * ny > 0) {
      continue;
    }

    let ax = p1.x + nx * padding;
    let ay = p1.y + ny * padding;
    let bx = p2.x + nx * padding;
    let by = p2.y + ny * padding;

    let hit = rayVsLineSegment(px, py, dx, dy, ax, ay, bx, by);
    if (hit && hit.distance > 0.1 && hit.distance < minDist) {
      minDist = hit.distance;
      let nLen = Math.hypot(hit.normal.x, hit.normal.y);
      hitNormal = { x: hit.normal.x / nLen, y: hit.normal.y / nLen };
    }

    let cx = p1.x;
    let cy = p1.y;
    let ocx = cx - px;
    let ocy = cy - py;
    let t = ocx * dx + ocy * dy;
    if (t > 0) {
      let projX = px + t * dx;
      let projY = py + t * dy;
      let distSq = (cx - projX) * (cx - projX) + (cy - projY) * (cy - projY);
      if (distSq <= padding * padding) {
        let impactT = t - Math.sqrt(padding * padding - distSq);
        if (impactT > 0.1 && impactT < minDist) {
          minDist = impactT;
          let hitPointX = px + dx * impactT;
          let hitPointY = py + dy * impactT;
          let cnx = hitPointX - cx;
          let cny = hitPointY - cy;
          let clen = Math.hypot(cnx, cny);
          hitNormal = { x: cnx / (clen || 1), y: cny / (clen || 1) };
        }
      }
    }
  }

  if (minDist === Infinity) return null;
  return { distance: minDist, normal: hitNormal };
}

function getSpherecastDistance(
  startX,
  startY,
  dirX,
  dirY,
  maxDist,
  ballRadius,
  ignoreBodies
) {
  let minDist = maxDist;
  let hitBody = null;
  let hitNormal = null;

  for (let b of PhysicsState.balls) {
    if (ignoreBodies.includes(b)) continue;
    if (RuleState.ghostRoles.includes(b.label)) continue;

    if (b.isSquare) {
      let cos = Math.cos(-b.angle);
      let sin = Math.sin(-b.angle);

      let relX = startX - b.position.x;
      let relY = startY - b.position.y;

      let localStartX = relX * cos - relY * sin;
      let localStartY = relX * sin + relY * cos;

      let localDirX = dirX * cos - dirY * sin;
      let localDirY = dirX * sin + dirY * cos;

      let halfWidth = (b.customRadius * 2.2 + 3) / 2;
      let localBounds = {
        min: { x: -halfWidth, y: -halfWidth },
        max: { x: halfWidth, y: halfWidth }
      };

      let expandedDist = rayVsAABB(
        localStartX,
        localStartY,
        localDirX,
        localDirY,
        localBounds,
        ballRadius
      );

      if (
        expandedDist !== null &&
        expandedDist.distance > 0.1 &&
        expandedDist.distance < minDist
      ) {
        minDist = expandedDist.distance;
        hitBody = b;

        let revCos = Math.cos(b.angle);
        let revSin = Math.sin(b.angle);
        hitNormal = {
          x: expandedDist.normal.x * revCos - expandedDist.normal.y * revSin,
          y: expandedDist.normal.x * revSin + expandedDist.normal.y * revCos
        };
      }
    } else {
      let combinedRadius = b.customRadius + 1.5 + ballRadius;
      let dx = b.position.x - startX;
      let dy = b.position.y - startY;
      let distSq = dx * dx + dy * dy;
      let radiusSq = combinedRadius * combinedRadius;

      if (distSq < radiusSq) {
        if (0.1 < minDist) {
          minDist = 0.1;
          hitBody = b;
          let len = Math.hypot(dx, dy);
          hitNormal = { x: -dx / (len || 1), y: -dy / (len || 1) };
        }
        continue;
      }

      let t = dx * dirX + dy * dirY;

      if (t > 0) {
        let projX = startX + t * dirX;
        let projY = startY + t * dirY;
        let distToLineSq =
          Math.pow(b.position.x - projX, 2) + Math.pow(b.position.y - projY, 2);

        if (distToLineSq <= radiusSq) {
          let impactT = t - Math.sqrt(radiusSq - distToLineSq);
          if (impactT > 0.1 && impactT < minDist) {
            minDist = impactT;
            hitBody = b;

            let hitPointX = startX + dirX * impactT;
            let hitPointY = startY + dirY * impactT;
            let nx = hitPointX - b.position.x;
            let ny = hitPointY - b.position.y;
            let len = Math.hypot(nx, ny);
            hitNormal = { x: nx / (len || 1), y: ny / (len || 1) };
          }
        }
      }
    }
  }

  let baseIgnoreBody = ignoreBodies[0];
  for (let w of PhysicsState.walls) {
    if (
      baseIgnoreBody &&
      (baseIgnoreBody.collisionFilter.mask & w.collisionFilter.category) === 0
    )
      continue;

    let parts = w.parts && w.parts.length > 1 ? w.parts.slice(1) : [w];
    for (let part of parts) {
      let expandedDist = rayVsPolygon(
        startX,
        startY,
        dirX,
        dirY,
        part.vertices,
        ballRadius
      );
      if (
        expandedDist !== null &&
        expandedDist.distance > 0.1 &&
        expandedDist.distance < minDist
      ) {
        minDist = expandedDist.distance;
        hitBody = w;
        hitNormal = expandedDist.normal;
      }
    }
  }

  return { distance: minDist, body: hitBody, normal: hitNormal };
}

// Whether a point is over an open pocket (one that takes balls: not closed), by the game's own pocket lookup. The enhanced
// aim draws no bounce off a wall hit there: that's the rail behind a pocket's mouth, and the ball would drop in. (A barrier
// across a closed pocket is a real bounce.)
function isOverOpenPocket(x, y) {
  const p = getPocketAt(x, y);
  return !!p && !isPocketLocked(p) && !isHoleInactive(p);
}

function drawDragVector() {
  // (on the dark table the aim lines are drawn light, like the table text there, so they show over the darkness)
  const aimInk = isLightsOutActive() ? THEME.paper : THEME.ink;
  let shooters = DerivedState.getActiveShooters();

  if (UIState.isDragging && shooters.length > 0 && canTakeShot(shooters)) {
    let drag = getDragVector();

    if (drag.isValid) {
      let rawDx = UIState.dragStart.x - UIState.smoothedDragPos.x;
      let rawDy = UIState.dragStart.y - UIState.smoothedDragPos.y;
      let rawDist = Math.hypot(rawDx, rawDy);

      let dirX = rawDx / (rawDist || 1);
      let dirY = rawDy / (rawDist || 1);

      let standardDist = Math.min(rawDist, drag.scaledMaxDrag);
      let normalizedDist = standardDist / drag.scaledMaxDrag;
      let powerRatio = Math.pow(normalizedDist, 2);

      let hue = 120 * (1 - powerRatio);
      let fillColor = `hsla(${hue}, 100%, 50%, 0.5)`;

      let extendedDist = 2000;

      shooters.forEach((player) => {
        let startX = player.position.x;
        let startY = player.position.y;

        let isTurret = RuleState.isTurretWhite && player.label === "white";
        let bulletRadius = player.customRadius * 0.5;
        let rayThickness = isTurret ? bulletRadius : player.customRadius + 1.5;

        let ignoredBodies = [player];
        if (player.stuckTo) {
          player.stuckTo.forEach((b) => ignoredBodies.push(b));
        }

        let castResult = getSpherecastDistance(
          startX,
          startY,
          dirX,
          dirY,
          extendedDist,
          rayThickness,
          ignoredBodies
        );

        let hitDist = castResult.distance;
        let hitBody = castResult.body;
        let hitNormal = castResult.normal;

        let endX = startX + dirX * hitDist;
        let endY = startY + dirY * hitDist;

        if (isTurret) {
          ctx.save();
          ctx.lineWidth = 3.5; // (the aim lines: thick enough to notice)
          ctx.strokeStyle = withAlpha(aimInk, 0.5);
          ctx.setLineDash([8, 6]);
          ctx.beginPath();
          ctx.moveTo(startX, startY);
          ctx.lineTo(endX, endY);
          ctx.stroke();

          ctx.fillStyle = withAlpha(aimInk, 0.25);
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(endX, endY, rayThickness, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          // (the standard aim line: a thin dashed line, like the Advanced aim card's, to where the ball will touch, and a
          // dashed outline of the ball there; the card adds the predictions after the hit)
          ctx.save();
          ctx.lineWidth = 3.5; // (the aim lines: thick enough to notice)
          ctx.strokeStyle = withAlpha(aimInk, 0.7);
          ctx.setLineDash([8, 6]);
          ctx.beginPath();
          ctx.moveTo(startX, startY);
          ctx.lineTo(endX, endY);
          ctx.stroke();
          ctx.lineWidth = 2.5;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(endX, endY, player.customRadius + BALL_BORDER_PADDING, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        let centerEndX = startX + dirX * hitDist;
        let centerEndY = startY + dirY * hitDist;

        let willDestroyBlue = isTurret && hitBody && hitBody.label === "blue";

        // (Advanced aim works for the white turret's bullet too: where a ball it hits is pushed, and its rebound off a
        // wall. A blue ball it hits is destroyed instead, and there's no cue ball to follow after a bullet's hit.)
        if (
          RuleState.isThickAim &&
          hitBody &&
          PhysicsState.balls.includes(hitBody) &&
          !hitBody.isSquare &&
          !hitBody.isStatic &&
          !willDestroyBlue
        ) {
          let tx = hitBody.position.x - centerEndX;
          let ty = hitBody.position.y - centerEndY;
          let tDist = Math.hypot(tx, ty);

          if (tDist > 0) {
            let tDirX = tx / tDist;
            let tDirY = ty / tDist;
            let trajLength = 2000;

            ctx.save();
            ctx.lineWidth = 3.5; // (the aim lines: thick enough to notice)
            ctx.strokeStyle = withAlpha(aimInk, 0.5);
            ctx.setLineDash([8, 6]);
            ctx.beginPath();
            ctx.moveTo(hitBody.position.x, hitBody.position.y);
            ctx.lineTo(
              hitBody.position.x + tDirX * trajLength,
              hitBody.position.y + tDirY * trajLength
            );
            ctx.stroke();
            ctx.restore();

            // Short dotted hint of where the cue ball heads after the hit
            let cuePath = isTurret ? null : getCuePathAfterImpact(
              player,
              hitBody,
              dirX,
              dirY,
              tDirX,
              tDirY
            );
            if (cuePath) {
              ctx.save();
              ctx.lineWidth = 5;
              ctx.lineCap = "round";
              ctx.strokeStyle = withAlpha(THEME.blue, 0.9);
              ctx.setLineDash([0.1, 10]);
              ctx.beginPath();
              ctx.moveTo(centerEndX, centerEndY);
              ctx.lineTo(
                centerEndX + cuePath.dirX * cuePath.length,
                centerEndY + cuePath.dirY * cuePath.length
              );
              ctx.stroke();
              ctx.restore();
            }
          }
        } else if (
          RuleState.isThickAim &&
          hitBody &&
          (PhysicsState.walls.includes(hitBody) || hitBody.isSquare) &&
          hitNormal &&
          !isOverOpenPocket(centerEndX, centerEndY)
        ) {
          let dot = dirX * hitNormal.x + dirY * hitNormal.y;
          let rx = dirX - 2 * dot * hitNormal.x;
          let ry = dirY - 2 * dot * hitNormal.y;
          let trajLength = 2000;

          ctx.save();
          ctx.lineWidth = 3.5; // (the aim lines: thick enough to notice)
          ctx.strokeStyle = withAlpha(aimInk, 0.5);
          ctx.setLineDash([8, 6]);
          ctx.beginPath();
          ctx.moveTo(centerEndX, centerEndY);
          ctx.lineTo(
            centerEndX + rx * trajLength,
            centerEndY + ry * trajLength
          );
          ctx.stroke();
          ctx.restore();
        }
      });

      let uiScale = WIDTH / BaseConfig.BASE_WIDTH;
      let baseRadius = standardDist * 0.5;

      let numSpikes = 10;
      let maxSpikeDepth = baseRadius * 0.15;
      let spinSpeed = performance.now() * 0.0005;

      ctx.save();
      ctx.fillStyle = fillColor;
      ctx.strokeStyle = aimInk;
      ctx.lineWidth = 2.0 * uiScale;
      ctx.lineJoin = "round";

      ctx.beginPath();
      for (let i = 0; i <= 360; i += 2) {
        let angle = (i * Math.PI) / 180;

        let currentRadius =
          baseRadius > 0
            ? baseRadius +
              Math.sin(angle * numSpikes) * (maxSpikeDepth * powerRatio)
            : 0;
        currentRadius = Math.max(0, currentRadius);

        let px =
          UIState.dragStart.x + Math.cos(angle + spinSpeed) * currentRadius;
        let py =
          UIState.dragStart.y + Math.sin(angle + spinSpeed) * currentRadius;

        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = withAlpha(aimInk, 0.4);
      ctx.lineWidth = 2.0 * uiScale;
      ctx.setLineDash([4 * uiScale, 4 * uiScale]);
      ctx.beginPath();
      ctx.moveTo(UIState.dragStart.x, UIState.dragStart.y);
      ctx.lineTo(UIState.smoothedDragPos.x, UIState.smoothedDragPos.y);
      ctx.stroke();
      ctx.restore();
    }
  }
}

function drawRedHints() {
  if (!UIState.isDragging || !RuleState.isRedHintsActive) return;

  let drag = getDragVector();
  if (!drag.isValid) return;

  let elapsed =
    UIState.dragHistory.length > 0
      ? performance.now() - UIState.dragHistory[0].time
      : 0;
  let animProgress = Math.min(1, Math.max(0, elapsed / 250));

  let whiteAlpha = 0.65 * animProgress;
  let blueAlpha = 0.95 * animProgress;

  if (whiteAlpha <= 0) return;

  ctx.save();
  ctx.lineWidth = 2;

  let reds = PhysicsState.balls.filter((b) => b.label === "red");
  let blues = PhysicsState.balls.filter((b) => b.label === "blue");

  let cueBall = PhysicsState.balls.find((b) =>
    RuleState.playerRoles.includes(b.label)
  );
  let cueRadius = cueBall
    ? cueBall.customRadius
    : getRadiusForClass(
        Math.max(1, Math.min(4, 2 + RuleState.globalSizeClassOffset))
      );

  ctx.strokeStyle = withAlpha(THEME.ink, whiteAlpha);
  ctx.setLineDash([6, 6]);

  for (let b of reds) {
    for (let p of PhysicsState.activePockets) {
      if (p.isSafe === false) continue;
      // (a closed pocket isn't a target, but one locked by "Pockets are locked" is only shut for a shot, so it still gets
      // its line: see CLOSED POCKETS: BARRIERS)
      if (isPocketShutForGood(p) || isHoleInactive(p)) continue;

      let targetX, targetY;

      if (p.type.startsWith("shop")) {
        targetX = p.x;
        targetY = p.y;
      } else {
        let safeRad = b.customRadius + 1.5;
        let targetPt = getPocketTargetPoint(p, safeRad);
        targetX = targetPt.x;
        targetY = targetPt.y;
      }

      let dx = targetX - b.position.x;
      let dy = targetY - b.position.y;
      let targetDist = Math.hypot(dx, dy);

      if (targetDist > 0) {
        let dirX = dx / targetDist;
        let dirY = dy / targetDist;

        let castResult = getSpherecastDistance(
          b.position.x,
          b.position.y,
          dirX,
          dirY,
          targetDist + 10,
          b.customRadius,
          [b]
        );

        let drawDist = targetDist;
        if (castResult.distance < targetDist) {
          drawDist = castResult.distance;
        }

        let backOffset = b.customRadius + cueRadius;
        let backX = b.position.x - dirX * backOffset;
        let backY = b.position.y - dirY * backOffset;

        ctx.beginPath();
        ctx.moveTo(backX, backY);
        ctx.lineTo(
          b.position.x + dirX * drawDist,
          b.position.y + dirY * drawDist
        );
        ctx.stroke();

        ctx.save();
        ctx.setLineDash([]);

        ctx.fillStyle = withAlpha(THEME.ink, whiteAlpha);
        ctx.beginPath();
        ctx.arc(backX, backY, 6, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = withAlpha(THEME.red, whiteAlpha);
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(backX - 5, backY);
        ctx.lineTo(backX + 5, backY);
        ctx.moveTo(backX, backY - 5);
        ctx.lineTo(backX, backY + 5);
        ctx.stroke();

        ctx.restore();
      }
    }
  }

  ctx.strokeStyle = withAlpha(THEME.blue, blueAlpha);
  ctx.setLineDash([3, 8]);
  ctx.lineCap = "round";

  for (let b of reds) {
    for (let blue of blues) {
      let dx = blue.position.x - b.position.x;
      let dy = blue.position.y - b.position.y;
      let targetDist = Math.hypot(dx, dy);

      let backOffset = blue.customRadius + b.customRadius;

      if (targetDist > 0) {
        let dirX = dx / targetDist;
        let dirY = dy / targetDist;

        let castResult = getSpherecastDistance(
          b.position.x,
          b.position.y,
          dirX,
          dirY,
          targetDist,
          b.customRadius,
          [b, blue]
        );

        let dotDistFromRed = targetDist + backOffset;
        let isClear = castResult.distance >= targetDist;
        let drawDist = isClear ? dotDistFromRed : castResult.distance;

        let endX = b.position.x + dirX * drawDist;
        let endY = b.position.y + dirY * drawDist;

        ctx.beginPath();
        ctx.moveTo(b.position.x, b.position.y);
        ctx.lineTo(endX, endY);
        ctx.stroke();

        if (isClear) {
          ctx.save();
          ctx.setLineDash([]);

          ctx.fillStyle = withAlpha(THEME.blue, blueAlpha);
          ctx.beginPath();
          ctx.arc(endX, endY, 6, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = withAlpha(THEME.blue, blueAlpha);
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.moveTo(endX - 5, endY);
          ctx.lineTo(endX + 5, endY);
          ctx.moveTo(endX, endY - 5);
          ctx.lineTo(endX, endY + 5);
          ctx.stroke();

          ctx.restore();
        }
      }
    }
  }

  ctx.restore();
}

// Notifications sit just below the band at the top of the table (cash, the trick-shot badge and its icons, the
// fast-forward badge), so they never cover it, and at most NOTIFICATIONS_SHOWN are on screen at once (the rest wait
// their turn), so the stack never reaches the table's title and hazard lines.
const NOTIFICATIONS_TOP = 22; // (just clear of the top cushion and its corner pockets: nothing else sits above them since the rails)
const NOTIFICATIONS_SHOWN = 2;
function drawNotifications() {
  let zs = PhysicsState.zoomScale || 1.0;
  let currentYOffset = NOTIFICATIONS_TOP * zs;
  let shown = 0;

  for (let i = 0; i < UIState.notifications.length; i++) {
    let n = UIState.notifications[i];
    if (!n.exiting && shown >= NOTIFICATIONS_SHOWN) continue; // (waiting for a free spot)

    ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";
    let w = WIDTH * 0.85;
    let maxTextWidth = w - 24 * zs;
    let words = n.text.split(" ");
    let lines = [];
    let currentLine = words[0] || "";

    for (let j = 1; j < words.length; j++) {
      let word = words[j];
      let width = ctx.measureText(currentLine + " " + word).width;
      if (width < maxTextWidth) {
        currentLine += " " + word;
      } else {
        lines.push(currentLine);
        currentLine = word;
      }
    }
    if (currentLine) lines.push(currentLine);

    let lineHeight = 18 * zs;
    let h = 24 * zs + lines.length * lineHeight;
    let x = (WIDTH - w) / 2;

    if (n.exiting) {
      n.y -= 4 * zs * frameScale();
      if (n.y < -h - 20 * zs) {
        UIState.notifications.splice(i, 1);
        i--;
        continue;
      }
    } else {
      shown++;
      let targetY = currentYOffset;
      n.y += (targetY - n.y) * frameLerp(0.15);
      n.life -= frameScale();
      if (n.life <= 0) n.exiting = true;

      currentYOffset += h + 8 * zs;
    }

    // (Bauhaus, like the dialogs: a paper box with a thick black border and a hard black offset shadow, a color
    // block down its left edge (see addNotification), bold black text)
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, (n.y + h) / (50 * zs)));
    let shadow = 5 * zs;
    ctx.fillStyle = THEME.ink;
    ctx.fillRect(x + shadow, n.y + shadow, w, h);
    ctx.fillStyle = THEME.paper;
    ctx.fillRect(x, n.y, w, h);
    let blockW = 12 * zs;
    ctx.fillStyle = NOTIFICATION_KIND_COLORS[n.kind] || THEME.yellow; // (green money, red bad news, else yellow)
    ctx.fillRect(x, n.y, blockW, h);
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 3 * zs;
    ctx.strokeRect(x, n.y, w, h);
    ctx.beginPath();
    ctx.moveTo(x + blockW, n.y);
    ctx.lineTo(x + blockW, n.y + h);
    ctx.stroke();

    ctx.fillStyle = THEME.ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    let textStartY = n.y + 12 * zs + lineHeight / 2;
    for (let j = 0; j < lines.length; j++) {
      ctx.fillText(lines[j], WIDTH / 2 + blockW / 2, textStartY + j * lineHeight);
    }

    ctx.restore();

    n.bounds = { x, y: n.y, w, h };
  }
}

function drawTrivia() {
  if (!RuleState.isTriviaActive || !RuleState.currentTrivia) return;

  let zs = PhysicsState.zoomScale || 1.0;

  ctx.save();

  let boxWidth = WIDTH * 0.85;
  let boxX = (WIDTH - boxWidth) / 2;

  ctx.font = "bold " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";
  let maxWidth = boxWidth - 24 * zs;

  let rawWords = RuleState.currentTrivia.question.split(" ");
  let words = [];

  for (let i = 0; i < rawWords.length; i++) {
    let word = rawWords[i];
    if (ctx.measureText(word).width > maxWidth) {
      let tempChunk = "";
      for (let c = 0; c < word.length; c++) {
        let char = word[c];
        if (
          ctx.measureText(tempChunk + char + "-").width > maxWidth &&
          tempChunk.length > 0
        ) {
          words.push(tempChunk + "-");
          tempChunk = char;
        } else {
          tempChunk += char;
        }
      }
      if (tempChunk) words.push(tempChunk);
    } else {
      words.push(word);
    }
  }

  let lines = [];
  let currentLine = "";

  for (let i = 0; i < words.length; i++) {
    let spacer = words[i].endsWith("-") ? "" : " ";
    let testLine = currentLine + words[i] + spacer;
    if (ctx.measureText(testLine).width > maxWidth && currentLine.length > 0) {
      lines.push(currentLine.trim());
      currentLine = words[i] + spacer;
    } else {
      currentLine = testLine;
    }
  }
  if (currentLine) lines.push(currentLine.trim());

  let lineHeight = 20 * zs;
  let boxHeight = lines.length * lineHeight + 24 * zs;
  const stripH = 16 * zs;

  let boxY = getTriviaBoxY(boxX, boxWidth, boxHeight, stripH, zs); // (see TABLE TEXT THAT MOVES ASIDE)

  // (a flat block, like the notifications and the tier screen's offers: white, a thick ink border, a hard offset
  // shadow, and a strip across the top in the trivia card's color with its name)
  const triviaDef = CardLibrary.find((c) => c.id === "play_trivia");
  const stripColor = (CategoryConfig[triviaDef && triviaDef.category] || CategoryConfig.money).color;
  const shadow = 4 * zs;
  const top = boxY - stripH;
  ctx.fillStyle = THEME.ink;
  ctx.fillRect(boxX + shadow, top + shadow, boxWidth, boxHeight + stripH);
  ctx.fillStyle = THEME.white;
  ctx.fillRect(boxX, top, boxWidth, boxHeight + stripH);
  ctx.fillStyle = stripColor;
  ctx.fillRect(boxX, top, boxWidth, stripH);
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = 2.5 * zs;
  ctx.strokeRect(boxX, top, boxWidth, boxHeight + stripH);
  ctx.beginPath();
  ctx.moveTo(boxX, boxY);
  ctx.lineTo(boxX + boxWidth, boxY);
  ctx.stroke();
  ctx.font = "900 " + Math.floor(10 * zs) + "px 'Archivo', sans-serif";
  ctx.fillStyle = themeTextOn(stripColor);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("TRIVIA", boxX + 8 * zs, top + stripH / 2);

  ctx.font = "bold " + Math.floor(15 * zs) + "px 'Archivo', sans-serif";
  ctx.fillStyle = THEME.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let textStartY = boxY + 12 * zs + lineHeight / 2;
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], WIDTH / 2, textStartY + i * lineHeight);
  }

  ctx.font = "bold " + Math.floor(13 * zs) + "px 'Archivo', sans-serif";

  PhysicsState.activePockets.forEach((p) => {
    if (p.triviaAnswer) {
      let inX = p.x === 0 ? 1 : p.x === WIDTH ? -1 : 0;
      let inY = p.y === 0 ? 1 : p.y === HEIGHT ? -1 : 0;

      let tw = ctx.measureText(p.triviaAnswer).width + 16 * zs;
      let h = 24 * zs;

      let textX = p.x + inX * 55 * zs;
      let textY = p.y + inY * 55 * zs;
      // (a pocket in the middle of a rail: its tag sits just clear of it, whatever its size, since pockets are drawn
      // over the table text: see TABLE LAYERS)
      const clear = getPocketRadius(p) + 6 * zs;
      if (inX === 0) textY = p.y === 0 ? p.y + clear + h / 2 : p.y - clear - h / 2;
      if (inY === 0) textX = p.x === 0 ? p.x + clear + tw / 2 : p.x - clear - tw / 2;
      let bx = textX - tw / 2;
      let by = textY - h / 2;

      if (bx < 8 * zs) bx = 8 * zs;
      if (bx + tw > WIDTH - 8 * zs) bx = WIDTH - 8 * zs - tw;
      textX = bx + tw / 2;

      ctx.fillStyle = THEME.white;
      ctx.fillRect(bx, by, tw, h);
      ctx.strokeStyle = THEME.ink;
      ctx.lineWidth = 2 * zs;
      ctx.strokeRect(bx, by, tw, h);

      ctx.fillStyle = THEME.ink;
      ctx.fillText(p.triviaAnswer, textX, textY);
    }
  });

  ctx.restore();
}

// Where the trivia question's box goes (its top, under its strip: boxY): near the bottom of the table, unless a ball is
// there, then the nearest height that covers no ball (or the fewest), keeping clear of the answers' tags at the
// pockets (see TABLE TEXT THAT MOVES ASIDE). Picked again only while the balls are still, so the box doesn't jump about
// during a shot (UIState.triviaBox: where it went, and for what question and size of box).
function getTriviaBoxY(boxX, boxW, boxH, stripH, zs) {
  const home = HEIGHT - boxH - 65 * zs;
  const key = `${Math.round(boxH)}|${RuleState.currentTrivia && RuleState.currentTrivia.question}`;
  const kept = UIState.triviaBox;
  if (kept && kept.key === key && !isTableResting()) return kept.y;
  // (the answers' tags, about where drawTrivia puts them: the corners' 55 in from them, the side pockets' just clear)
  const tags = PhysicsState.activePockets
    .filter((p) => p.triviaAnswer)
    .map((p) => {
      let inY = p.y === 0 ? 1 : p.y === HEIGHT ? -1 : 0;
      let y = inY === 0 ? p.y : p.y + inY * 55 * zs;
      if (p.x !== 0 && p.x !== WIDTH) y = p.y === 0 ? p.y + getPocketRadius(p) + 18 * zs : p.y - getPocketRadius(p) - 18 * zs;
      return { top: y - 16 * zs, bottom: y + 16 * zs };
    });
  const balls = getTableTextAvoidList();
  const fits = (y) => !tags.some((t) => y - stripH < t.bottom && y + boxH > t.top);
  const covered = (y) =>
    balls.filter((c) => {
      let nearX = Math.max(boxX, Math.min(c.x, boxX + boxW));
      let nearY = Math.max(y - stripH, Math.min(c.y, y + boxH));
      return Math.hypot(c.x - nearX, c.y - nearY) < c.r + 6 * zs;
    }).length;
  let best = home;
  let fewest = covered(home);
  for (let y = home - 10 * zs; fewest > 0 && y > stripH + 70 * zs; y -= 10 * zs) {
    if (!fits(y)) continue;
    let n = covered(y);
    if (n < fewest) {
      fewest = n;
      best = y;
    }
  }
  UIState.triviaBox = { key, y: best };
  return best;
}

// ---- Draw-time animations (fading, drifting, growing...) are written as steps per 60Hz frame. The screen can run
// faster or slower than that (120Hz phones draw twice as often), so each step is scaled by how many 60Hz frames the
// current screen frame stands for. Without this, every animation ran twice as fast on a 120Hz screen.
function frameScale() {
  return UIState.frameScale || 1;
}
// The same for "move k of the way there each frame" easing: the share that adds up to the same speed at any frame rate
function frameLerp(k) {
  return 1 - Math.pow(1 - k, frameScale());
}
// ---- THE LOOPS KEEP GOING: the drawing loop (draw) and the physics loop (startFixedStepPhysics) each ask for their next
// frame whatever happens in this one. An error in a frame used to stop that loop for good (a frozen picture, or balls
// that never stop, with nothing able to start it again); now it's noted in the play log and the next frame carries on.
function noteLoopError(where, err) {
  console.error(`Error in the ${where} loop`, err);
  try {
    PlayLog.noteError(`${where}: ${(err && err.message) || err}`);
  } catch (e) {}
}
function draw() {
  try {
    drawFrame();
  } catch (err) {
    noteLoopError("draw", err);
    // (a frame cut short can leave the canvas's settings changed: put them back for the next one)
    try {
      if (typeof ctx.reset === "function") ctx.reset();
      else ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    } catch (e) {}
  }
  requestAnimationFrame(draw);
}
function drawFrame() {
  updateHudRails(); // (the numbers beside the table: see HUD RAILS)
  keepButtonsInStep(); // (see TAKE AND BAN)
  let frameNow = performance.now();
  let frameMs = UIState.lastDrawTime ? frameNow - UIState.lastDrawTime : 1000 / 60;
  countPlayTime(frameMs); // (see RUN TIME)
  UIState.lastDrawTime = frameNow;
  // (capped, so a long pause, like the game being in the background, doesn't jump every animation to its end)
  UIState.frameScale = Math.max(0, Math.min(4, frameMs / (1000 / 60)));

  // (the drawing's scale, see SHARP DRAWING: new pixels if the table changed size on screen, then the base scale, which
  // also puts right a frame that was cut short)
  if (renderScaleStale) {
    renderScaleStale = false;
    if (getWantedRenderScale() !== RENDER_SCALE) sizeCanvas();
  }
  ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  ctx.clearRect(0, 0, WIDTH, HEIGHT);

  if (UIState.isDragging) {
    let smoothFactor = frameLerp(BaseConfig.AIM_SMOOTHING);
    UIState.smoothedDragPos.x = lerp(
      UIState.smoothedDragPos.x,
      UIState.dragCurrent.x,
      smoothFactor
    );
    UIState.smoothedDragPos.y = lerp(
      UIState.smoothedDragPos.y,
      UIState.dragCurrent.y,
      smoothFactor
    );
  }

  ctx.save();
  if (UIState.shakeEndTime) {
    let now = performance.now();
    if (now < UIState.shakeEndTime) {
      let intensity = ((UIState.shakeEndTime - now) / 400) * 8;
      let dx = (Math.random() - 0.5) * intensity;
      let dy = (Math.random() - 0.5) * intensity;
      ctx.translate(dx, dy);
    } else {
      UIState.shakeEndTime = 0;
    }
  }

  // Dark-table hazard ("Blue balls are invisible in the dark"): the darkness covers the table and the balls. All
  // lightning and fire, explosions, the HUD text, trivia and aiming aids are
  // drawn on top of it instead, so they stay visible in the dark. A lightning
  // strike's flash also lifts the darkness for a moment, like it lights the table.
  const lightsOut = isLightsOutActive();
  const lightningFlash = UIState.flashAlpha; // drawFelt fades it as it draws

  // ---- TABLE LAYERS. The TABLE TEXT (the tip, the main menu's title and cards, "Next hazard", the shot hint, the shop's cards and labels, the crystal,
  // trivia: drawOverlayText and drawTrivia) is the BOTTOM layer: drawn straight onto the felt, before pockets, holes,
  // effects and balls, so they always cover it. NEVER draw table text later in the frame than this: anything drawn
  // after it lands on top of it, and table text must never cover a ball or anything else on the table. On the dark
  // table the text is also drawn over the darkness, in paper color, so it can be read there, and then the lit spots
  // of the table (balls over text) go back on top of that (see captureLitScene / drawLitScene). Page-level overlays
  // (notifications, the "Tap..." prompts, the end screens) are not table text: they go on top, at the end.
  // tLayers.js checks this, by the pixels, on a normal and a dark table.
  // The only things under the table text are part of the felt itself (drawFelt): the win rings (see WIN RINGS), which
  // ripple across the felt under everything on the table, and the lightning footprints.
  drawFelt();
  drawOverlayText();
  drawTrivia();
  drawPockets();
  drawPockets("holes"); // (holes sit over the table text; the balls go over both)
  if (!lightsOut) drawLightning();
  drawPocketMissileZones();
  drawBumpers();
  drawPocketBarriers(); // (over the cushions' jaws, under everything moving: see CLOSED POCKETS: BARRIERS)
  drawStormClouds();
  const props = getDynamicProperties();
  drawMissiles();
  if (!lightsOut) drawDragVector();
  drawDyingBalls();
  drawScorch();
  if (!lightsOut) drawFire();
  if (!lightsOut) drawRedHints();
  UIState.isDrawingDarkTable = lightsOut;
  drawBalls(props);
  UIState.isDrawingDarkTable = false;
  drawBrakeFlashes();
  drawClothesline();
  if (!lightsOut) drawShockwaves();
  drawRain();

  if (lightsOut) {
    // (the table as drawn so far, text and balls and all, plus the hidden blue balls; then the darkness; then the text
    // again, readable over the darkness; then the lit spots of the table back on top: see TABLE LAYERS)
    captureLitScene(props);
    drawLightsOut(lightningFlash);
    drawTableTextInTheDark();
    drawLitScene(lightningFlash);
    drawLightning();
    drawFire();
    drawShockwaves();
    drawDragVector();
    drawRedHints();
  }

  drawBallInHandSpots();

  if (UIState.isCallingShot) {
    let zs = PhysicsState.zoomScale || 1.0;
    ctx.save();
    // (placed clear of every ball: the shot being called is about them. See TABLE TEXT THAT MOVES ASIDE)
    drawTablePrompt("Tap a pocket to call your shot", zs, getTableTextAvoidList());

    ctx.restore();
  }

  ctx.restore();

  let devMenuEl = document.getElementById("dev-mod-menu");
  let actionMenuEl = document.getElementById("action-mod-menu");
  let tipModalEl = document.getElementById("tip-modal");
  let banConfirmEl = document.getElementById("ban-confirm");

  // (not the "Skip this card?" box: the Take and Ban buttons under the table must stay usable while it's open)
  let isMenuOpen =
    (devMenuEl && devMenuEl.style.display === "flex") ||
    (actionMenuEl && actionMenuEl.style.display === "flex") ||
    (tipModalEl && tipModalEl.style.display === "flex") ||
    (banConfirmEl && banConfirmEl.style.display === "flex");

  let isCardExpanded = document.querySelector(".mod-card.expanded") !== null;
  let shouldDarken = isMenuOpen || isCardExpanded;

  if (modalOverlay) {
    modalOverlay.style.display = shouldDarken ? "block" : "none";
  }

  if (shouldDarken) {
    ctx.save();
    ctx.fillStyle = withAlpha(THEME.ink, 0.8);
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.restore();

    canvas.style.position = "relative";
    canvas.style.zIndex = "9999";

    if (!UIState.isBorderDarkened && UIState.darkBorderColor) {
      canvas.style.borderColor = UIState.darkBorderColor;
      canvas.style.boxShadow = "none";

      UIState.isBorderDarkened = true;
    }

    if (devMenuEl) devMenuEl.style.zIndex = "10000";
    if (actionMenuEl) actionMenuEl.style.zIndex = "10000";
    if (tipModalEl) tipModalEl.style.zIndex = "10000";
  } else {
    canvas.style.zIndex = "1";

    if (UIState.isBorderDarkened && UIState.currentBorderColor) {
      canvas.style.borderColor = UIState.currentBorderColor;
      canvas.style.boxShadow = "";

      UIState.isBorderDarkened = false;
    }
  }
  drawCurrencyFlyers(); // (page elements over the whole screen: see drawCurrencyFlyers)
  drawSaveIndicator();
  drawNotifications();
  drawEndGame();
}

// ---- Missiles still on their way count as the table moving, so a shot doesn't end while a pocket zone is warming up to
// fire, missiles wait in the queue, a red ball is about to fire, or a missile is in the air. (A hit just as the balls
// stopped used to end the turn mid-warmup: the zones stayed "targeting" and the missiles never fired.)
function areMissilesPending() {
  // (only while the physics run: on a frozen table nothing can count down, and waiting on it would never end)
  if (UIState.isTableFrozen) return false;
  if (PhysicsState.missiles && PhysicsState.missiles.length > 0) return true;
  if (PhysicsState.pocketMissileQueue && PhysicsState.pocketMissileQueue.length > 0) return true;
  if ((PhysicsState.pocketMissileZones || []).some((z) => z.warmup > 0 && !z.hasFired)) return true;
  return PhysicsState.balls.some((b) => b.missileWarmup > 0);
}

// A burning blue ball (or mine) that its fire will destroy: the table isn't at rest until it has. Blue walls ("Blue
// balls become walls") are blue balls, and burn up like any other: under "Walls are on fire" they're alight from the
// start, like the cushions, and burn up once a shot has been taken on the table (UIState.hasStarted: after a reset,
// the next shot), paying for each like any blue ball destroyed (banked like the rest, so a reset takes it back).
// (Until that shot they're just burning walls: they don't keep the table from being at rest, so Take and Ban work
// before it. For a while blue walls under that card never burned up at all.)
function willBurnUp(b) {
  return (
    !!b.isOnFire &&
    (b.label === "blue" || b.label === "mine") &&
    !b.destroyByFire &&
    !(b.isSquare && !UIState.hasStarted)
  );
}

function isTableResting() {
  if (areMissilesPending()) return false;
  // A chain lightning bolt still on its way counts as the table moving
  if (
    PhysicsState.chainLightningQueue &&
    PhysicsState.chainLightningQueue.length > 0
  )
    return false;

  let moving = PhysicsState.balls.some((b) => {
    if (b.label === "mine" && b.isTriggered && !b.toDestroy) return true;

    // (only while the physics run: fire's clock stops on a frozen table, see simNow, so waiting on it there would keep
    // the table "moving", and Take and Ban disabled, until the next shot)
    if (!UIState.isTableFrozen && willBurnUp(b)) return true;

    if (
      b.isSquare ||
      (b.isStatic && b.label !== "mine") ||
      (RuleState.isTurretWhite && b.label === "white")
    )
      return false;

    return b.speed > REST_SPEED || willRollIntoPocket(b); // (see SLOW BALLS)
  });

  return !moving;
}

// ---- CLOSED POCKETS: BARRIERS (please read before changing anything about them)
// A closed pocket has a BARRIER: a visible straight line across its mouth, from one cushion's nose to the other's (see
// getPocketMouthLine), that balls bounce off like a cushion. Nothing rolls into a closed pocket's mouth. At a side
// pocket the line is on the cushions' face, so the cushion simply carries on; at a corner pocket it cuts straight across
// the corner. This was decided by the developer (November 2026), after "ignore" versions (invisible walls, balls
// rolling over the pocket) kept confusing: keep it a visible straight line. Its look says who's kept out (see
// drawPocketBarriers); a pocket with more than one barrier shows their lines stacked side by side:
// - red, white and blue together: closed to EVERY ball (isPocketLocked): the "Pockets are locked" hazard (for the
//   table's first shot, or until a red touches a white), "Call your shots" (every pocket but the called one) and Monty
//   Hall (the pockets it closes). The gate is the three colors in a row, one after another across the pocket (rings
//   in three arcs on a hole), and fades away when the pocket opens. (Before v39 it was solid red.)
// - white: closed to the white ball only ("White ball can't be pocketed"); blue: to blue balls only ("Blue balls can't
//   be pocketed"). Other balls go in as usual.
// The physics: walls on the line (createPocketMouthWalls), for every ball (refreshClosedPocketWalls, kept in step with
// isPocketLocked) or only for the white/blue balls kept out (collision category 0x0002, see buildTableGeometry and
// createEntity). A closed pocket also doesn't count for anything that pulls or pushes balls toward pockets (black hole,
// earthquake), and nothing falls in. The red's aiming lines skip it too, except a pocket shut only by the "Pockets are
// locked" hazard: that's only for a shot, so its lines still show (see isPocketShutForGood). A hole in the middle of the table has no mouth: it gets
// rings inside its edge in the same looks, and balls kept out simply roll over it.
// A bounce off a barrier is a bank shot, like a bounce off a cushion (trick-shot Rule 3, see appendImpactLog).
function isPocketLocked(p) {
  return isPocketShutForGood(p) || isPocketLockedForAShot();
}
// Closed to every ball by Monty Hall or "Call your shots" (for the table, or until the shot is called)
function isPocketShutForGood(p) {
  if (p.isMontyClosed) return true;

  if (
    DerivedState.isHazardActive("call_your_shot") &&
    !RuleState.callShotConsumedThisStage
  ) {
    if (!RuleState.calledPocket) return true; // Selection phase: lock all pockets
    if (
      Math.abs(p.x - RuleState.calledPocket.x) > 1 ||
      Math.abs(p.y - RuleState.calledPocket.y) > 1
    ) {
      return true; // Lock all uncalled pockets
    }
  }

  return false;
}
// The "Pockets are locked" hazard, before the table's first shot is over (or a red touches a white)
function isPocketLockedForAShot() {
  return DerivedState.isHazardActive("locked_pockets") && !PhysicsState.isTargetUnlocked;
}

// The "Tap a pocket to call your shot" prompt is up, but the hazard is gone (banned while the prompt was up: the ban
// keeps the table's call, see resetStage): the prompt goes, and the table is let go as if the shot had been called
function dropCallShotPromptIfGone() {
  if (!UIState.isCallingShot || DerivedState.isHazardActive("call_your_shot")) return;
  UIState.isCallingShot = false;
  RuleState.calledPocket = null;
  buildTableGeometry(); // (its pockets' barriers come off)
  UIState.isTableFrozen = false;
  engine.timing.timeScale = 1;
}
// Whether a ball can't go into this pocket: closed to every ball (isPocketLocked), a ghost hole, or closed to this
// ball's color ("White ball can't be pocketed" / "Blue balls can't be pocketed", see collectPocketingEvents)
function isPocketClosedTo(p, ball) {
  if (isPocketLocked(p) || isHoleInactive(p)) return true;
  return (
    !!ball &&
    ((ball.label === "white" && RuleState.isWhiteIgnore) || (ball.label === "blue" && RuleState.isBlueIgnore))
  );
}

function canTakeShot(players) {
  if (!players || players.length === 0 || UIState.isTransitioning)
    return false;
  if (isCuePlacementPending()) return false; // (ball in hand: the cue ball isn't on the table yet)
  // "Cue ball can be shot again while moving": up to MOVING_RESHOTS extra shots before the table stops; after that,
  // the usual rule (wait for the table to stop)
  if (
    RuleState.canShootMoving &&
    (!PhysicsState.shotInFlight || (PhysicsState.movingReshotsUsed || 0) < BaseConfig.MOVING_RESHOTS)
  )
    return true;

  let isTableMoving = PhysicsState.balls.some((b) => {
    if (b.label === "mine" && b.isTriggered && !b.toDestroy) return true;

    if (
      b.isSquare ||
      (b.isStatic && b.label !== "mine") ||
      (RuleState.isTurretWhite && b.label === "white")
    )
      return false;

    let isHeld = UIState.isPointerDown && PhysicsState.isHoldStopAll;

    if (isHeld) return false;

    return b.speed > REST_SPEED || willRollIntoPocket(b); // (see SLOW BALLS)
  });

  return !isTableMoving;
}

// ---- FIRE CARRIES OVER: when a table is won, each patch of fire on it has a FIRE_CARRY_CHANCE chance of burning
// again in the same place on the next table (scaled to that table's size: see fitScorchNodesToTable). Every patch rolls
// again at the end of every table, however many tables it has already carried over, so fire that isn't fed dies out on
// its own (each patch outlasts n more tables with a chance of FIRE_CARRY_CHANCE^n). (This used to take the "Fire lasts
// between tables" card, which carried all of it, every table; then for a while a carried patch never carried again.) The shop isn't a table: fire carried into it
// waits there and comes back on the table after it. A table that resets (a lost shot, or a ban) starts again with the
// fire it started with, the fire carried into it, and loses what was lit since (see resetStage).
function captureCarriedFire() {
  if (RuleState.isShopActive) return; // (leaving the shop: keep what was carried in)
  // (a stable roll, like every roll made while moving on: reopening the game then carries the same fire, see
  // getStableRandom)
  const carryRandom = getStableRandom("fireCarry");
  RuleState.carriedScorchNodes = (UIState.scorchNodes || [])
    .filter(() => carryRandom() < BaseConfig.FIRE_CARRY_CHANCE)
    .map((n) => ({
      ...n,
      life: 1800,
      tableW: n.tableW || WIDTH,
      tableH: n.tableH || HEIGHT
    }));
}

function lerp(start, end, factor) {
  return start + (end - start) * factor;
}

function getDragVector() {
  let uiScale = WIDTH / BaseConfig.BASE_WIDTH;
  let scaledMaxDrag = BaseConfig.MAX_DRAG_DISTANCE * uiScale;
  let scaledDeadzone = BaseConfig.DRAG_DEADZONE * uiScale;

  let dx = UIState.dragStart.x - UIState.smoothedDragPos.x;
  let dy = UIState.dragStart.y - UIState.smoothedDragPos.y;
  let dist = Math.hypot(dx, dy);
  let isValid = dist > scaledDeadzone;

  let forceDx = dx / uiScale;
  let forceDy = dy / uiScale;
  let forceDist = dist / uiScale;

  if (forceDist > BaseConfig.MAX_DRAG_DISTANCE) {
    let scale = BaseConfig.MAX_DRAG_DISTANCE / forceDist;
    forceDx *= scale;
    forceDy *= scale;
  }

  let visDx = dx;
  let visDy = dy;
  if (dist > scaledMaxDrag) {
    let scale = scaledMaxDrag / dist;
    visDx *= scale;
    visDy *= scale;
  }

  return {
    dx: forceDx,
    dy: forceDy,
    visDx,
    visDy,
    dist,
    isValid,
    scaledMaxDrag
  };
}

(function initTipModal() {
  const tipModal = document.createElement("div");
  tipModal.id = "tip-modal";
  tipModal.style.display = "none";
  tipModal.style.position = "absolute";
  tipModal.style.top = "calc(50% + (env(safe-area-inset-top) - env(safe-area-inset-bottom)) / 2)"; // (centered)
  tipModal.style.left = "50%";
  tipModal.style.transform = "translate(-50%, -50%)";
  tipModal.style.width = "320px";
  tipModal.style.background = THEME.paper;
  tipModal.style.border = "3px solid " + THEME.ink;
  tipModal.style.flexDirection = "column";
  tipModal.style.zIndex = "10001";
  tipModal.style.boxShadow = "8px 8px 0 " + THEME.ink;

  const tipModalHeader = document.createElement("div");
  tipModalHeader.className = "dev-menu-header";
  const tipModalTitle = document.createElement("h3");
  tipModalTitle.innerText = "Card Tip";
  const tipModalCloseBtn = document.createElement("button");
  tipModalCloseBtn.id = "tip-close-btn";
  tipModalCloseBtn.innerText = "X"; // (styled with the other boxes' close buttons in style.css)

  tipModalHeader.appendChild(tipModalTitle);
  tipModalHeader.appendChild(tipModalCloseBtn);

  const tipModalContent = document.createElement("div");
  tipModalContent.id = "tip-modal-content";
  tipModalContent.style.padding = "15px";
  tipModalContent.style.color = THEME.ink;
  tipModalContent.style.fontSize = "14px";
  tipModalContent.style.lineHeight = "1.4";
  tipModalContent.style.maxHeight = "70vh"; // (a long list, such as Lifetime stats, scrolls inside the box)
  tipModalContent.style.overflowY = "auto";

  tipModal.appendChild(tipModalHeader);
  tipModal.appendChild(tipModalContent);
  document.body.appendChild(tipModal);

  const closeModal = (e) => {
    if (tipModal.style.display === "flex") {
      e.stopPropagation();
      e.preventDefault();
      tipModal.style.display = "none";
      modalOverlay.style.display = "none";
    }
    let expandedCards = document.querySelectorAll(".mod-card.expanded");
    if (expandedCards.length > 0) {
      e.stopPropagation();
      e.preventDefault();
      expandedCards.forEach((c) => c.classList.remove("expanded"));

      let topActionRow = document.getElementById("top-action-row");
      if (topActionRow) topActionRow.style.zIndex = "5"; // Force reset when closing via overlay tap
    }
  };

  tipModalCloseBtn.addEventListener("click", closeModal);
  if (typeof modalOverlay !== "undefined") {
    modalOverlay.addEventListener("click", closeModal);
  }

  const uiContainer = document.getElementById("ui-container");
  if (uiContainer) {
    // (a card can be zoomed to read in the shop too: the shop's services pick cards from their own menu, not by
    // tapping the hand)
    uiContainer.addEventListener("click", (e) => {
      if (!isTableResting()) return;
      if (PhysicsState.shotInFlight) return;
      if (UIState.isTransitioning) return;
      if (modalOverlay && modalOverlay.style.display === "block") return;

      const modCard = e.target.closest(".mod-card");
      let topActionRow = document.getElementById("top-action-row");

      // Close any currently expanded cards and reset the parent z-index immediately
      document.querySelectorAll(".mod-card.expanded").forEach((card) => {
        if (card !== modCard) {
          card.classList.remove("expanded");
          if (topActionRow) topActionRow.style.zIndex = "5"; // Reset z-index
        }
      });

      if (modCard) {
        AudioSys.buttonPress();
        let isNowExpanded = modCard.classList.toggle("expanded");

        // If the clicked card is inside the top row, boost the parent's z-index
        if (topActionRow && topActionRow.contains(modCard)) {
          topActionRow.style.zIndex = isNowExpanded ? "10005" : "5";
        }
      }
    });

    // Keep a zoomed card above the canvas however it got expanded or collapsed
    // (tap, tapping elsewhere, or the cards being re-drawn underneath it): while
    // any card is expanded the whole card UI is lifted above the canvas and can't
    // clip it (see body.card-zoom-open in the CSS), and the top row's z-index
    // always matches whether one of its cards is the zoomed one.
    const syncCardZoomLayers = () => {
      const zoomed = document.querySelector(".mod-card.expanded") !== null;
      document.body.classList.toggle("card-zoom-open", zoomed);

      // Put the zoomed card in the browser's top layer (the same place modal
      // dialogs live). It is then painted above everything on the page no
      // matter what z-index, stacking context, canvas layer or clipping
      // container is involved. Browsers without the Popover API fall back to
      // the z-index lifting above.
      if (typeof HTMLElement.prototype.showPopover === "function") {
        document.querySelectorAll(".mod-card").forEach((card) => {
          const isZoomed = card.classList.contains("expanded");
          let isOpen = false;
          try {
            isOpen = card.matches(":popover-open");
          } catch (err) {}
          if (isZoomed && !isOpen) {
            try {
              card.setAttribute("popover", "manual");
              card.showPopover();
            } catch (err) {
              card.removeAttribute("popover");
            }
          } else if (!isZoomed && (isOpen || card.hasAttribute("popover"))) {
            try {
              if (isOpen) card.hidePopover();
            } catch (err) {}
            card.removeAttribute("popover");
          }
        });
      }
      // The section holding the zoomed card is lifted above the other section
      const row = document.getElementById("top-action-row");
      if (row) {
        row.style.zIndex = row.querySelector(".mod-card.expanded")
          ? "10005"
          : "5";
      }
      const handArea = document.getElementById("bottom-hand-area");
      if (handArea) {
        handArea.style.zIndex = handArea.querySelector(".mod-card.expanded")
          ? "10005"
          : "";
      }
    };
    new MutationObserver(syncCardZoomLayers).observe(uiContainer, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class"]
    });
  }
})();

function isModalUIOpen() {
  const flexMenuIds = ["dev-mod-menu", "action-mod-menu", "tip-modal"];
  for (let i = 0; i < flexMenuIds.length; i++) {
    const el = document.getElementById(flexMenuIds[i]);
    if (el && el.style.display === "flex") return true;
  }
  const warningEl = document.getElementById("decision-warning");
  if (warningEl && warningEl.style.display === "block") return true;
  const banConfirmEl = document.getElementById("ban-confirm");
  if (banConfirmEl && banConfirmEl.style.display === "flex") return true;
  return document.querySelector(".mod-card.expanded") !== null;
}

canvas.addEventListener("pointerdown", (e) => {
  if (AudioSys.ctx.state === "suspended") {
    AudioSys.ctx.resume();
  }

  if (RuleState.runEnded) {
    // (only the end screen's buttons take taps: see END SCREEN BUTTONS)
    if (!isEndScreenTapReady()) return;
    const btn = getEndScreenButtonAt(getCanvasPos(e));
    if (!btn) return;
    AudioSys.buttonPress();
    if (btn.id === "retry") retryRun();
    else if (btn.id === "keep") keepGoingIntoEndless();
    else resetGameRun();
    return;
  }

  let pos = getCanvasPos(e);
  let clickedNotification = false;

  for (let i = UIState.notifications.length - 1; i >= 0; i--) {
    let n = UIState.notifications[i];
    if (!n.exiting && n.bounds) {
      if (
        pos.x >= n.bounds.x &&
        pos.x <= n.bounds.x + n.bounds.w &&
        pos.y >= n.bounds.y &&
        pos.y <= n.bounds.y + n.bounds.h
      ) {
        n.exiting = true;
        clickedNotification = true;
        break;
      }
    }
  }

  if (clickedNotification) return;

  if (UIState.isCallingShot) {
    let clickedPocket = null;
    for (let p of PhysicsState.activePockets) {
      if (p.type.startsWith("shop")) continue;
      let pr = getPocketRadius(p);
      if (Math.hypot(pos.x - p.x, pos.y - p.y) < pr * 1.5) {
        clickedPocket = p;
        break;
      }
    }
    if (clickedPocket) {
      RuleState.calledPocket = { x: clickedPocket.x, y: clickedPocket.y };
      UIState.isCallingShot = false;

      // Dynamically wipe and re-create pocket physics now that the state is locked!
      buildTableGeometry();

      UIState.isTableFrozen = false;
      engine.timing.timeScale = 1;
      AudioSys.buttonPress();
      saveProgress();
    }
    return;
  }

  // Menus sit over the table but the canvas stays tappable around them.
  // Ignore those taps so they can't unfreeze or shoot the table underneath.
  if (isModalUIOpen()) return;

  // During a won table's playout, holding the table fast-forwards it
  if (UIState.isPostWinPlayout) {
    UIState.isFastForwarding = true;
    return;
  }
  if (UIState.isTransitioning) return;

  // Ball in hand card: tapping a marked spot starts the cue ball there (once: see tryPlaceBallInHand)
  if (tryPlaceBallInHand(pos)) return;

  UIState.isPointerDown = true;

  let shooters = DerivedState.getActiveShooters();

  if (shooters.length > 0 && canTakeShot(shooters)) {
    UIState.engagedMovingShot = shooters.some((p) => p.speed > 0.2);
    AudioSys.startDrag();

    if (UIState.isTableFrozen) {
      UIState.isTableFrozen = false;
      engine.timing.timeScale = 1;
    }

    UIState.isDragging = true;
    UIState.dragStart = pos;
    UIState.dragCurrent = { x: pos.x, y: pos.y };
    UIState.smoothedDragPos = { x: pos.x, y: pos.y };

    UIState.dragHistory = [
      {
        x: UIState.dragStart.x,
        y: UIState.dragStart.y,
        time: performance.now()
      }
    ];
  }
});

// ---- RELEASE AIM: lifting a thumb off the screen nudges it, so a shot's DIRECTION is the aim from
// RELEASE_AIM_LOOKBACK_MS before the finger lifted: the last place the pointer reported up to then (see the drag's
// path, recorded in the pointermove handler). Its STRENGTH still comes from where the finger lifted, so the pull's
// length is unchanged. A drag with nothing from that long ago (one quick flick), or whose earlier aim was still inside
// the deadzone, uses the lift point for both, as before.
function getReleaseAimPoint() {
  let history = UIState.dragHistory || [];
  let cutoff = performance.now() - BaseConfig.RELEASE_AIM_LOOKBACK_MS;
  let earlier = null;
  for (let i = history.length - 1; i >= 1; i--) {
    // (index 0 is the drag's start: it has no direction)
    if (history[i].time <= cutoff) {
      earlier = history[i];
      break;
    }
  }
  let lift = UIState.dragCurrent;
  if (!earlier) return lift;
  let start = UIState.dragStart;
  let ex = start.x - earlier.x;
  let ey = start.y - earlier.y;
  let earlierDist = Math.hypot(ex, ey);
  if (earlierDist <= BaseConfig.DRAG_DEADZONE * (WIDTH / BaseConfig.BASE_WIDTH)) return lift;
  let liftDist = Math.hypot(start.x - lift.x, start.y - lift.y);
  return { x: start.x - (ex / earlierDist) * liftDist, y: start.y - (ey / earlierDist) * liftDist };
}

function handlePointerEnd() {
  AudioSys.stopDrag();
  UIState.isPointerDown = false;
  UIState.isFastForwarding = false;

  if (!UIState.isDragging) return;

  // (the shot aims where the player was aiming just before lifting: see RELEASE AIM)
  UIState.dragCurrent = getReleaseAimPoint();
  UIState.smoothedDragPos = {
    x: UIState.dragCurrent.x,
    y: UIState.dragCurrent.y
  };
  UIState.isDragging = false;
  UIState.dragHistory = [];

  let shooters = DerivedState.getActiveShooters();

  if (shooters.length > 0 && canTakeShot(shooters)) {
    let drag = getDragVector();

    if (drag.isValid) {
      RuleState.hasTakenFirstShotThisStage = true;
      renderUI();

      AudioSys.playSFX("shoot", 0.4, 2.0);

      PhysicsState.targetsSunkThisShot = 0;
      if (shooters.length > 0) {
        PhysicsState.shotOrigin = {
          x: shooters[0].position.x,
          y: shooters[0].position.y
        };
      }

      let wasInFlight = PhysicsState.shotInFlight;
      const isMenuShot = UIState.isMainMenu; // (the main menu's shots are no run's: not marked, logged or counted)
      // (a shot taken while the last one is still rolling is the same shot for spare shots, so it's already marked)
      if (!wasInFlight && !isMenuShot) markShotInProgress();
      // (re-shots while moving: a fresh shot starts the count again, see canTakeShot)
      PhysicsState.movingReshotsUsed = wasInFlight ? (PhysicsState.movingReshotsUsed || 0) + 1 : 0;
      PhysicsState.shotInFlight = true;
      if (!isMenuShot) PlayLog.startShot(wasInFlight);
      PhysicsState.shotFrames = 0;
      PhysicsState.earthquakeTriggeredThisShot = false;
      PhysicsState.balls.forEach((b) => (b.isBlackHoleSettled = false)); // (see BLACK HOLES: attraction jitter)

      let isMovingShot =
        UIState.engagedMovingShot || shooters.some((p) => p.speed > 0.2);

      let rawDx = UIState.dragStart.x - UIState.dragCurrent.x;
      let rawDy = UIState.dragStart.y - UIState.dragCurrent.y;
      let rawDist = Math.hypot(rawDx, rawDy);
      let dirX = rawDx / rawDist;
      let dirY = rawDy / rawDist;

      let currentStrokeId;
      if (!wasInFlight) {
        PhysicsState.impactLog = [];
        PhysicsState.bluesPocketedThisShot = 0;
        RuleState.winType = null;
        PhysicsState.balls.forEach((b) => {
          b.affectedBy = new Set();
          b.strokeId = null;
          b.bountyHits = new Set();
        });
        currentStrokeId = Date.now();
        if (!RuleState.isShopActive && !isMenuShot) {
          RuleState.currentStageShots++;
        }

      } else {
        // Shooting while the table is still moving is judged as a fresh shot for trick shots: nothing from before it
        // (an earlier wall bounce, a ball still rolling from the last shot) counts towards a trick. Spare-shot
        // accounting is unchanged: it's still the same shot.
        PhysicsState.impactLog = [];
        PhysicsState.balls.forEach((b) => {
          b.affectedBy = new Set();
          b.strokeId = null;
        });
        currentStrokeId = Date.now();
      }

      UIState.engagedMovingShot = false;

      let clampedDist = Math.hypot(drag.dx, drag.dy);
      let scaleFactor = clampedDist / BaseConfig.MAX_DRAG_DISTANCE;
      let curvedDx = drag.dx * scaleFactor;
      let curvedDy = drag.dy * scaleFactor;

      // (Ban bullets card: the first shot at the table, or at it again after a reset, sets them loose)
      if (PhysicsState.isBanBullets && !RuleState.banBulletsFired) {
        RuleState.banBulletsFired = true;
        spawnBanBullets();
      }

      shooters.forEach((player) => {
        player.strokeId = currentStrokeId;
        player.isImpactBraking = false;
        // (Shotgun card: a tight blast out of the back of the cue ball, opposite the aim)
        if (PhysicsState.isShotgunCue) fireShotgunBlast(player, -dirX, -dirY, currentStrokeId);

        if (RuleState.isTurretWhite && player.label === "white") {
          let bulletRadius = player.customRadius * 0.5;
          let startX =
            player.position.x + dirX * (player.customRadius + bulletRadius + 2);
          let startY =
            player.position.y + dirY * (player.customRadius + bulletRadius + 2);

          spawnBullet(startX, startY, dirX, dirY, currentStrokeId);
        } else {
          let totalMass = player.mass;

          if (PhysicsState.isSticky && player.stuckTo && player.stuckTo.size > 0) {
            let connected = new Set([player]);
            let queue = [player];

            while (queue.length > 0) {
              let current = queue.shift();
              if (current.stuckTo) {
                current.stuckTo.forEach((neighbor) => {
                  if (!connected.has(neighbor)) {
                    connected.add(neighbor);
                    queue.push(neighbor);
                  }
                });
              }
            }

            let hasHeavyAttached = false;
            let connectedArray = Array.from(connected);
            for (let i = 0; i < connectedArray.length; i++) {
              if (!RuleState.playerRoles.includes(connectedArray[i].label)) {
                hasHeavyAttached = true;
                break;
              }
            }

            if (hasHeavyAttached && PhysicsState.ballDensityMultiplier > 1.0) {
              totalMass = player.mass * 2.0;
            } else {
              totalMass = player.mass;
            }
          }

          if (!isMovingShot) {
            Body.setVelocity(player, { x: 0, y: 0 });
            Body.setAngularVelocity(player, 0);
          }

          Body.applyForce(player, player.position, {
            x: curvedDx * PhysicsState.powerMultiplier * totalMass,
            y: curvedDy * PhysicsState.powerMultiplier * totalMass
          });
        }
      });
      UIState.hasStarted = true;
    }
  }
}

window.addEventListener("pointerup", handlePointerEnd);
window.addEventListener("pointercancel", handlePointerEnd);

const devMenu = document.getElementById("dev-mod-menu");
const devModList = document.getElementById("dev-mod-list");
const devCloseBtn = document.getElementById("dev-close-btn");
const devMenuHeader = document.querySelector(".dev-menu-header h3");

if (devCloseBtn) {
  devCloseBtn.addEventListener("click", () => {
    devMenu.style.display = "none";
  });
}

const shuffleBtn = document.getElementById("shuffle-btn");
if (shuffleBtn) {
  shuffleBtn.addEventListener("click", (e) => {
    if (RuleState.runEnded || RuleState.shotsRemaining < 0) return;
    reshuffleTable();
  });
}

// ---- RESETTING THE ENDLESS BEST (hidden, for testing): at the main menu, hold the Endless best down for 1.5 seconds
// (in the rail, or in the top bar with the hand minimized) and a box asks whether to reset it. Yes clears the best and
// the lap it was in from the lifetime stats, as if Endless had never been played that far. Nothing else changes.
const ENDLESS_BEST_HOLD_MS = 1500;
let endlessBestHold = null; // ({ timer, x, y }: the hold under way)
function cancelEndlessBestHold() {
  if (endlessBestHold) clearTimeout(endlessBestHold.timer);
  endlessBestHold = null;
}
document.addEventListener("pointerdown", (e) => {
  const el = e.target.closest && e.target.closest('[data-dev-hold="endless-best"]');
  if (!el || !UIState.isMainMenu || !(GlobalStats.endlessBest > 0)) return;
  cancelEndlessBestHold();
  endlessBestHold = {
    x: e.clientX,
    y: e.clientY,
    timer: setTimeout(() => {
      endlessBestHold = null;
      const was = GlobalStats.endlessBest;
      const lap = GlobalStats.endlessBestLap || getLapOfTable(was);
      showConfirmBox(
        {
          title: "Reset your Endless best?",
          body: `Your best, Table ${was} (Lap ${lap}), will be wiped from your lifetime stats. This can't be undone.`,
          yes: "Reset it"
        },
        () => {
          GlobalStats.endlessBest = 0;
          GlobalStats.endlessBestLap = 0;
          saveGlobalStats();
          hudRailsKey = null;
          addNotification(`Endless best reset (it was Table ${was})`);
        }
      );
    }, ENDLESS_BEST_HOLD_MS)
  };
});
document.addEventListener("pointermove", (e) => {
  if (endlessBestHold && Math.hypot(e.clientX - endlessBestHold.x, e.clientY - endlessBestHold.y) > 12) {
    cancelEndlessBestHold();
  }
});
["pointerup", "pointercancel"].forEach((type) => document.addEventListener(type, cancelEndlessBestHold));

// The minimized hand's button (Hide / Show, in the bottom right corner either way), and its strip of icons, which
// shows the hand when tapped (see THE MINIMIZED HAND). The saved setting is applied now, before the first frame.
applyHandMinimizedLook();
const handToggleBtn = document.getElementById("hand-toggle-btn");
if (handToggleBtn) {
  handToggleBtn.addEventListener("click", () => {
    AudioSys.buttonPress();
    setHandMinimized(!isHandMinimized());
  });
}
const handStripEl = document.getElementById("hand-strip");
if (handStripEl) {
  handStripEl.addEventListener("click", (e) => {
    if (!e.target.closest(".hs-cards")) return;
    AudioSys.buttonPress();
    setHandMinimized(false);
  });
}

// ---- CARD PICKERS: "choose a card" menus
// Rules for EVERY picker (and every other way a card can appear, see RuleState.deletedMods):
// - Banned cards, and cards destroyed by the "Skipped cards are destroyed" hazard, are gone from the run and
//   are never offered.
// - No duplicates: cards already in the hand, joining it, in the New Card slot or in the stash aren't offered.
// - The cards you don't pick are NOT "skipped" (only an undecided New Card at the end of a table is), and nothing
//   happens to them.
// The menus (context):
// - "choose_next_mod": fills this table's New Card slot instead of a random draw (Combo Chooser, empty-slot choices).
//   The pick becomes the New Card: Take / Ban / Stash / Skip as usual. The next-card filters (category, new colour)
//   apply, and Ban Me cards can appear, as in the random draw.
// - "eight_ball_reward": one of the 8 ball's rewards, offered only after its pot has won the table (see "THE 8
//   BALL"). The pick goes straight into the hand; no Ban Me cards (they'd do nothing there); the filters don't apply.
// - "tier_reward": the "A card for your hand" tier pick (see TIER PICKS). Like the 8 ball's: the pick goes straight
//   into the hand at full duration, no Ban Me cards, no filters.
// - "lap_card": Endless's card for the emptied hand at each new lap, 1 of LAP_CARD_CHOICES (see openLapCardPick). Like
//   the tier pick's, and the next-card filters don't apply either (any card at random).
// - "dev": testing only (DEV_HOOKS_ENABLED); lists every card the rules above allow.
function openCardMenu(
  context = "dev",
  onCloseCallback = null,
  outgoingFilterMod = null,
  choiceCount = 0,
  applyNewColorFilter = false
) {
  if (!devMenu) return;
  AudioSys.playSFX("popup");
  // (the picks that go straight into the hand at full duration, no Ban Me cards: see the list above)
  const isHandPick = context === "eight_ball_reward" || context === "tier_reward" || context === "lap_card";
  // The New Card choice and the 8 ball's reward use stable rolls (see getStableRandom), so reopening the game shows
  // the same options and the same durations: no rerolling by reloading
  const menuRandom =
    context === "choose_next_mod" || isHandPick
      ? getStableRandom("cardMenu:" + context)
      : Math.random;

  devModList.innerHTML = "";

  // Banned cards and cards destroyed by the "Skipped cards are destroyed" hazard are gone from the run: no
  // menu offers them (see RuleState.deletedMods). Note that the cards you don't pick from this menu are NOT
  // "skipped" in that hazard's sense, and aren't removed.
  let availableCards = CardLibrary.filter(
    (modDef) =>
      isCardInRun(modDef.id) &&
      !isCardOwned(modDef.id) &&
      (CardState.proposedCard ? modDef.id !== CardState.proposedCard.id : true) &&
      modDef.id !== RuleState.lastRemovedModId &&
      !(RuleState.modsScrappedThisStage || []).includes(modDef.id)
  );

  if (
    context !== "dev" &&
    context !== "shop" &&
    context !== "eight_ball_reward" &&
    context !== "lap_card"
  ) {
    availableCards = filterCardsByCategory(
      availableCards,
      outgoingFilterMod
    );
  }

  if (context === "choose_next_mod" && applyNewColorFilter) {
    availableCards = filterCardsByNewColor(availableCards);
  }
  if (context === "choose_next_mod") availableCards = filterCardsByMagnet(availableCards); // (see filterCardsByMagnet)

  if (isHandPick) {
    availableCards = availableCards.filter(
      (m) => m.category !== "ban_me"
    );
  }

  for (let i = availableCards.length - 1; i > 0; i--) {
    let j = Math.floor(menuRandom() * (i + 1));
    [availableCards[i], availableCards[j]] = [
      availableCards[j],
      availableCards[i]
    ];
  }

  if (context === "choose_next_mod" || isHandPick) {
    if (devCloseBtn) devCloseBtn.style.display = "none";
    availableCards = availableCards.slice(0, choiceCount);
    // (nothing left to offer, which a run can't really reach: no menu, as if it had been picked)
    if (availableCards.length === 0 && context === "lap_card") {
      if (onCloseCallback) onCloseCallback();
      return;
    }
    devMenuHeader.innerText =
      context === "lap_card" ? `New hand: choose 1 of ${availableCards.length}` : `Choose 1 of ${availableCards.length}`;
    if (context === "lap_card") PlayLog.event("lap_cards", availableCards.map((m) => m.id).join("+"));
  } else {
    if (devCloseBtn) devCloseBtn.style.display = "block";
    devMenuHeader.innerText = `Select Card (${availableCards.length})`;
  }

  const isMaxNewModsActive = DerivedState.isMaxNewModsActive();
  let currentMaxTtl = getCurrentMaxTtl();
  // The real choices (the next card, the 8 ball's card, the tier pick's card) are shown as cards, three across, each
  // with its tip under it; the dev menu, which lists every card, keeps plain rows
  const showAsCards = context !== "dev";
  devModList.classList.toggle("card-choices", showAsCards);

  availableCards.forEach((modDef) => {
    const btn = document.createElement("button");
    btn.className = showAsCards ? "card-choice" : `dev-mod-item cat-${modDef.category}`;

    let dummyMod = {
      id: modDef.id,
      banValue:
        modDef.id === "ban_for_money"
          ? RuleState.banForMoneyGlobalValue
          : undefined,
      targetCategory:
        modDef.id === "category_filter"
          ? ["meta", "utility", "money", "anti_blue", "random"][
              Math.floor(menuRandom() * 5)
            ]
          : undefined
    };

    let randomTtl = Math.floor(menuRandom() * (currentMaxTtl - 2 + 1)) + 2;
    if (showAsCards) {
      // (the duration shown is the one the card will arrive with)
      let shownTtl =
        isHandPick || isMaxNewModsActive
          ? currentMaxTtl
          : randomTtl;
      btn.appendChild(createCardDOM({ ...dummyMod, ttl: shownTtl }, "proposed"));
      let tip = document.createElement("div");
      tip.className = "card-choice-tip";
      tip.innerHTML = parseCardTextHTML(modDef.description || "", dummyMod);
      btn.appendChild(tip);
    } else {
      btn.innerHTML = parseCardTextHTML(modDef.title, dummyMod);
    }
    btn.onclick = () => {
      if (context === "dev") PlayLog.markDev("dev menu");
      PlayLog.event("pick", context + ":" + modDef.id);
      let finalTtl =
        context === "dev" || isHandPick
          ? currentMaxTtl
          : randomTtl;

      if (isMaxNewModsActive) {
        finalTtl = currentMaxTtl;
      }

      if (context === "eight_ball_reward") {
        // The table is already won (see offerEightBallRewardIfWon): the card joins the hand now, and card effects
        // refresh once the post-win playout has settled, so the playout carries on as it was
        registerActiveCard(modDef.id, finalTtl);
        UIState.cardsChangedAfterWin = true;
      } else if (context === "tier_reward" || context === "lap_card") {
        // (the tier pick's card, and Endless's lap card: straight into the hand; the table setup that follows applies it)
        registerActiveCard(modDef.id, finalTtl);
      } else {
        CardState.proposedCard = {
          id: modDef.id,
          ttl: finalTtl,
          isKept: false,
          isBanned: false,
          isRevealed: true, // picked from a menu, so it's already known
          investmentValue:
            modDef.id === "investment_mod"
              ? BaseConfig.INVESTMENT_BASE_VALUE
              : undefined,
          banValue:
            modDef.id === "ban_for_money"
              ? RuleState.banForMoneyGlobalValue
              : undefined,
          // (the colour shown on this menu's button: it used to be rolled again here, so you could get another)
          targetCategory: dummyMod.targetCategory
        };
      }

      renderUI();
      devMenu.style.display = "none";

      if (onCloseCallback) onCloseCallback();
    };

    devModList.appendChild(btn);
  });


  devMenu.style.display = "flex";
}

// ---- TIER PICKS: the tier screen
// The first table of every tier (Tier 1 included) starts with its own screen, before the New Card and the usual table
// setup screen: the tier's news (blue balls, spare shots, hand slots, duration cap), its hazard (shown first, so the
// pick can answer it) and a pick of 1 of 2 offers, drawn from that tier's own pool (see TIER_OFFER_POOLS):
// - Tier 1: a card, the duration cap, cash, or a hand slot
// - Tiers 2, 4 and 5: a card, cash, the duration cap, a hand slot, or spare shots
// - Tier 3: a stash ability (every ability but the current one): the pick that defines the rest of the run
// The offers:
// - +1 hand slot (a run starts with START_HAND_SIZE, up to HAND_SIZE)
// - raise the duration cap by DURATION_CAP_PICK (it starts at START_DURATION_CAP, never rises by itself, and has no
//   upper limit)
// - +TIER_PICK_SPARES spare shots (on top of the tier's automatic spare shots, which haven't changed)
// - TIER_PICK_CASH cash, the same at every tier
// - a card: pick 1 of 3 straight into the hand (only offered if the hand has room)
// - a stash ability (see STASH ABILITIES)
// Never offered: a hand slot once there are HAND_SIZE, or a card with no room in the hand.
// ---- THE TIER REWARD BAG (every tier's reward pick): the offers come out of a bag (RuleState.tierOfferBag, saved with
// the run) holding TIER_REWARD_COPIES of each reward: two hand slots, two duration cap raises, and one each of spare
// shots, a card and cash. Each tier shows two from the bag, never two of the same, drawn one copy at a time from the
// copies this tier can offer, every copy equally likely (so a reward with two copies left is twice as likely). Both leave
// the bag, taken or not. When the bag can't fill a pair, it's refilled: a full new bag, and the rest of the pair comes
// from it. The bag is shown to players in a table tip (see describeTierRewardBag).
// Why the copies (simulated over tens of thousands of runs): with one of each, a run's ten offers went through the bag
// exactly twice, so the hand slot came up exactly twice, the same as the two slots there are to earn, and passing on one
// all but ruled out reaching 5 slots (about 1 run in 15). With two copies, passing on one still reaches 5 slots in about
// three runs in four, passing on two in about one in eight, and the hand slot is offered by Tier 3 at the latest. The
// duration cap comes up about 3 times a run instead of 2; spares, the card and cash about 1.5 times each.
// Tier 3's abilities don't use the bag. The offers come from stable rolls
// (see getStableRandom), so reloading shows the same two. Runs from before tier picks ("legacy") still see the
// screen, with their usual rules and no pick.
const TIER_OFFER_DEFS = {
  hand_slot: {
    label: () => "+1 hand slot",
    tip: () => `Hold up to ${getHandSize() + 1} cards.`,
    color: THEME.yellow
  },
  duration_cap: {
    label: () => `Duration cap +${getDurationCapPick()}`,
    tip: () =>
      `Raises your duration cap from ${RuleState.durationCap} to ${RuleState.durationCap + getDurationCapPick()}.`,
    color: THEME.blue
  },
  spares: {
    label: () => `+${BaseConfig.TIER_PICK_SPARES} spare shot${BaseConfig.TIER_PICK_SPARES === 1 ? "" : "s"}`,
    tip: () => "On top of this tier's spare shots.",
    color: THEME.green
  },
  cash: {
    label: () => `+$${getTierPickCash()}`,
    tip: () => "Cash, right now.",
    color: THEME.white
  },
  card: {
    label: () => "A card for your hand",
    tip: () => "Pick 1 of 3. It goes straight into your hand.",
    color: THEME.red
  },
  ability: {
    // (the offer is "ability:<id>"; see getTierOfferDef)
    label: (id) => `Slot ability: ${STASH_ABILITY_DEFS[id].name}`,
    tip: (id) => STASH_ABILITY_DEFS[id].rule,
    color: THEME.ink
  },
  hazard: {
    // (Vault Mode's hazard picks, "hazard:<id>": see VAULT MODE'S HAZARD PICKS)
    label: (id) => hazardTitle(id),
    tip: (id) => getHazardDescription(id),
    color: THEME.red
  },
  // (the cards Endless's "Resurrect" perk can bring back, "revive:<id>": see ENDLESS)
  // (the card's title and description with their values filled in from the run, "Ban this to gain $15...": v53, they
  // showed placeholders, "$ban_val")
  revive: {
    label: (id) => parseCardTextPlain(CardLibrary.find((d) => d.id === id).title),
    tip: (id) =>
      `${RuleState.bannedCards.includes(id) ? "Banned" : "Destroyed"}. ` +
      parseCardTextColorsHTML(CardLibrary.find((d) => d.id === id).description || ""),
    color: THEME.white
  },
  // (Endless's options, 1 of 2: the lap screen's, a perk with Tier 1's hazards, "lap:<perk>+<hazard>&<hazard>...", and
  // the start screen's (and Keep going's Lap 2), a bonus slot ability first, "start:<ability>+<perk>+<hazards>": see
  // ENDLESS. Each is drawn as its parts, one under the other: see tierOfferInnerHtml.)
  lap: {
    parts: (arg) => {
      let [perk, hazards] = arg.split("+");
      return getLapOptionParts(null, perk, hazards);
    },
    color: THEME.ink
  },
  start: {
    parts: (arg) => {
      let [ability, perk, hazards] = arg.split("+");
      return getLapOptionParts(ability, perk, hazards);
    },
    color: THEME.ink
  }
};
const TIER_OFFER_COUNT = 2;
// (the strip at the top of each offer: what kind of reward it is)
const TIER_OFFER_KIND_NAMES = {
  hand_slot: "Hand slot",
  duration_cap: "Duration cap",
  spares: "Spare shots",
  cash: "Cash",
  card: "Card",
  ability: "Slot ability",
  hazard: "Hazard",
  revive: "Bring back",
  extra: "Extra hazard"
  // (Endless's options, lap: and start:, are headed "Option 1" and "Option 2" instead: see tierOfferInnerHtml)
};
function getTierOfferDef(offer) {
  let [type, arg] = offer.split(":");
  let def = TIER_OFFER_DEFS[type];
  return {
    label: () => def.label(arg),
    tip: () => def.tip(arg),
    parts: def.parts ? () => def.parts(arg) : null,
    color: def.color
  };
}
// An Endless option's parts, each { kind, color, name, tip }: the bonus slot ability (the start screen's only), the
// perk, then Tier 1's hazards, one each, by name only (hazards: their ids joined by "&", see getLapOptionHazards). A
// hazard's name says what it does well enough, and with what each does, Lap 4's options (three hazards each) were too
// tall for a phone; the tier screen and the hazard strip show the whole description.
function getLapOptionParts(ability, perk, hazards) {
  let parts = [];
  if (ability && STASH_ABILITY_DEFS[ability]) {
    let a = STASH_ABILITY_DEFS[ability];
    parts.push({ kind: "Ability", color: THEME.ink, name: a.name, tip: a.rule });
  }
  if (LAP_PERKS[perk]) parts.push({ kind: "Perk", color: THEME.green, name: LAP_PERKS[perk].label(), tip: LAP_PERKS[perk].tip() });
  splitLapHazards(hazards).forEach((h) => {
    parts.push({ kind: "Hazard", color: THEME.red, name: hazardTitle(h), tip: "" });
  });
  return parts;
}
function splitLapHazards(hazards) {
  return (hazards || "").split("&").filter((h) => HazardLibrary.some((d) => d.id === h));
}
// An offer's button contents: a strip naming its kind, then its name and what it does. An Endless option (see
// getLapOptionParts) is "Option 1" or "Option 2" (index: its place in its group), then a row for each part: a small
// tag in the part's color, its name and what it does.
function tierOfferInnerHtml(offer, index) {
  let def = getTierOfferDef(offer);
  let head = (text, color) =>
    `<div class="tier-offer-head" style="background: ${color}; color: ${themeTextOn(color)}">${text}</div>`;
  if (def.parts) {
    let rows = def
      .parts()
      .map(
        (p) =>
          `<div class="lap-option-row"><div class="lap-option-tag" style="background: ${p.color}; color: ${themeTextOn(p.color)}">${p.kind}</div>` +
          `<div class="lap-option-text"><div class="lap-option-name">${p.name}</div>${p.tip ? `<div class="tier-offer-tip">${p.tip}</div>` : ""}</div></div>`
      )
      .join("");
    return head(`Option ${index + 1}`, def.color) + `<div class="tier-offer-body lap-option-body">${rows}</div>`;
  }
  let kind = TIER_OFFER_KIND_NAMES[offer.split(":")[0]] || "";
  return (
    head(kind, def.color) +
    `<div class="tier-offer-body"><div class="tier-offer-name">${def.label()}</div><div class="tier-offer-tip">${def.tip()}</div></div>`
  );
}
function getTierPickCash() {
  return BaseConfig.TIER_PICK_CASH;
}
// Hand slots in use, counting cards on their way in (a stash card being used, a New Card that was taken)
function getHandSlotsUsed() {
  return (
    CardState.activeCards.filter((m) => !m.queuedForRemoval).length +
    CardState.pendingCards.length +
    (CardState.proposedCard && CardState.proposedCard.isKept ? 1 : 0)
  );
}
// What each tier can offer (how the two are drawn: see THE TIER REWARD BAG). Tier 3 has two picks:
// the bonus slot's ability, the pick that defines the rest of the run, and then a reward drawn like any other tier's.
// (Vault Mode has none of these: it picks its hazards here instead, see VAULT MODE'S HAZARD PICKS.)
const TIER_OFFER_POOLS = [
  ["card", "cash", "duration_cap", "hand_slot", "spares"], // Tier 1
  ["card", "cash", "duration_cap", "hand_slot", "spares"], // Tier 2
  ["abilities", "card", "cash", "duration_cap", "hand_slot", "spares"], // Tier 3: an ability (any but the current one), and a reward
  ["card", "cash", "duration_cap", "hand_slot", "spares"], // Tier 4
  ["card", "cash", "duration_cap", "hand_slot", "spares"] // Tier 5
];
// Every kind of tier reward the bag holds (Tier 3's abilities aside: see THE TIER REWARD BAG), and how many copies of
// each a full bag has
const TIER_REWARD_KINDS = ["card", "duration_cap", "cash", "hand_slot", "spares"];
const TIER_REWARD_COPIES = { hand_slot: 2, duration_cap: 2, spares: 1, card: 1, cash: 1 };
function getFullTierRewardBag() {
  return TIER_REWARD_KINDS.flatMap((k) => Array(TIER_REWARD_COPIES[k] || 0).fill(k));
}
// The bag in words, for the table tip ({TIER_BAG}), built from TIER_REWARD_COPIES so it can't fall out of date:
// "2 hand slots, 2 duration cap raises, and 1 each of spare shots, a card and cash"
function describeTierRewardBag() {
  const names = {
    hand_slot: ["a hand slot", "hand slots"],
    duration_cap: ["a duration cap raise", "duration cap raises"],
    spares: ["spare shots", "spare shots"],
    card: ["a card", "cards"],
    cash: ["cash", "cash prizes"]
  };
  const order = ["hand_slot", "duration_cap", "spares", "card", "cash"];
  const list = (items, last) => (items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + last + items[items.length - 1]);
  let parts = order.filter((k) => TIER_REWARD_COPIES[k] > 1).map((k) => `${TIER_REWARD_COPIES[k]} ${names[k][1]}`);
  let singles = order.filter((k) => TIER_REWARD_COPIES[k] === 1).map((k) => names[k][0]);
  if (singles.length === 1) parts.push(`1 of ${singles[0]}`);
  else if (singles.length > 1) parts.push(`1 each of ${list(singles, " and ")}`);
  return list(parts, ", and ");
}
// Whether a reward can be offered at this tier: in its pool, and possible right now
function isTierOfferAvailable(kind, tierPool) {
  if (!tierPool.includes(kind)) return false;
  if (kind === "hand_slot") return getHandSize() < BaseConfig.HAND_SIZE;
  if (kind === "card") return getHandSlotsUsed() < getHandSize(); // (only with room in the hand)
  return true;
}
function shuffledWith(random, list) {
  let out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    let j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
// This tier's offers, in groups to pick one from each (Tier 3 has two: an ability, then a reward), and the bag as it is
// once they've been shown: { groups: [{ heading, offers }], offers (every offer, for the log), bag }. Nothing changes
// until the caller keeps the bag (openTierScreen does, as the offers are shown).
function getTierOffers() {
  if (RuleState.progression === "legacy") return { groups: [], offers: [], bag: RuleState.tierOfferBag };
  // (Endless after its first lap: no tier picks, the tier screen is its news and hazards. See ENDLESS.)
  if (getLapOf(RuleState.currentStage) > 0) {
    return { groups: [], offers: [], bag: RuleState.tierOfferBag };
  }
  // (Vault Mode: no reward picks and no bag. From Tier 2 on, the tier's hazards are picked here, from offers: see VAULT
  // MODE'S HAZARD PICKS.)
  if (isVaultModeRun()) {
    let tier = getTierOf(RuleState.currentStage);
    let hazards = RuleState.vaultHazardOffers || [];
    let picks = getVaultHazardPicks(tier, hazards.length);
    let groups = [];
    if (picks > 0) {
      groups.push({
        heading: picks > 1 ? `Pick ${picks} hazards for this tier:` : "Pick this tier's hazard:",
        offers: hazards.map((h) => "hazard:" + h),
        picks,
        stacked: true // (one above the other: a hazard's name and what it does need the width)
      });
    }
    return { groups, offers: groups.flatMap((g) => g.offers), bag: RuleState.tierOfferBag };
  }
  let tier = Math.min(TIER_OFFER_POOLS.length - 1, getTierOf(RuleState.currentStage));
  let tierPool = TIER_OFFER_POOLS[tier];
  let random = getStableRandom("tierOffers");
  let groups = [];
  if (tierPool.includes("abilities")) {
    let abilities = Object.keys(STASH_ABILITY_DEFS)
      .filter((id) => id !== getStashAbility())
      .map((id) => "ability:" + id);
    groups.push({ heading: "Pick a bonus slot ability:", offers: shuffledWith(random, abilities).slice(0, TIER_OFFER_COUNT) });
  }
  let bag = Array.isArray(RuleState.tierOfferBag) ? [...RuleState.tierOfferBag] : getFullTierRewardBag();
  if (TIER_REWARD_KINDS.some((k) => tierPool.includes(k))) {
    let offers = [];
    // (one copy at a time, any copy this tier can offer equally likely, never a second of a reward already in the pair;
    // each copy drawn leaves the bag)
    const drawFromBag = () => {
      while (offers.length < TIER_OFFER_COUNT) {
        let candidates = [];
        bag.forEach((k, i) => {
          if (!offers.includes(k) && isTierOfferAvailable(k, tierPool)) candidates.push(i);
        });
        if (candidates.length === 0) return;
        let i = candidates[Math.floor(random() * candidates.length)];
        offers.push(bag[i]);
        bag.splice(i, 1);
      }
    };
    drawFromBag();
    if (offers.length < TIER_OFFER_COUNT) {
      // (the bag can't fill the pair: it's refilled, a full new bag, and the rest of the pair comes from it)
      bag = getFullTierRewardBag();
      drawFromBag();
    }
    if (offers.length === 2 && random() < 0.5) offers.reverse(); // (either one can be on the left)
    groups.push({ heading: groups.length > 0 ? "And pick a reward:" : "Pick one:", offers });
  }
  return { groups, offers: groups.flatMap((g) => g.offers), bag };
}
function applyTierOffer(offer, done) {
  PlayLog.event("tier_pick", offer);
  if (offer === "hand_slot") {
    RuleState.handSize = Math.min(BaseConfig.HAND_SIZE, getHandSize() + 1);
  } else if (offer === "duration_cap") {
    RuleState.durationCap += getDurationCapPick(); // (no upper limit)
  } else if (offer === "spares") {
    RuleState.shotsRemaining += BaseConfig.TIER_PICK_SPARES;
    UIState.spareShotsAnimStart = performance.now();
  } else if (offer === "cash") {
    let cash = getTierPickCash();
    addCash(cash);
    spawnCurrencyFlyer(WIDTH / 2, HEIGHT / 2, cash);
  } else if (offer === "card") {
    openCardMenu("tier_reward", done, null, 3);
    return;
  } else if (offer.startsWith("lap:") || offer.startsWith("start:")) {
    // (Endless's options: see ENDLESS. A perk with a pick of its own opens it, then carries on.)
    applyLapOption(offer, done);
    return;
  } else if (offer.startsWith("revive:")) {
    reviveCard(offer.split(":")[1]); // ("Resurrect 2 cards": see openResurrectPick)
  } else if (offer.startsWith("ability:")) {
    // (a card already in the slot stays, and follows the new ability's rules from now on)
    RuleState.stashAbility = offer.split(":")[1];
    addNotification(`Your bonus slot is now: ${STASH_ABILITY_DEFS[RuleState.stashAbility].name}`);
  } else if (offer.startsWith("hazard:")) {
    // (Vault Mode: a hazard picked for this tier, see VAULT MODE'S HAZARD PICKS. The first fills the table's first
    // hazard slot, a second one the other.)
    let id = offer.split(":")[1];
    let slots = getRolledHazards();
    if (!slots[0]) setTableHazardSlot(0, id);
    else if (slots[0] !== id) setTableHazardSlot(1, id);
    if (!RuleState.runHazards.includes(id)) RuleState.runHazards.push(id);
    noteRolledHazard(id);
  }
  done();
}
// The tier's news: blue balls, spare shots, hand slots, duration cap and the hazard
function buildTierAnnounceHtml() {
  let tier = getTierOf(RuleState.currentStage);
  // (lines a pick changes are keyed, so the pick can update them: see showTierPickOnScreen)
  let line = (text, key = "") => `<div class="tier-news-line"${key ? ` data-news="${key}"` : ""}>${text}</div>`;
  let blueCap = getBlueCap(tier);
  // (Vault Mode: what went up since the last tier gets a green "+N" floating off it, as a tier pick's does)
  const vault = isVaultModeRun();
  const vaultUp = (list) => {
    let up = vault && tier > 0 ? vaultTierValue(list, tier) - vaultTierValue(list, tier - 1) : 0;
    return up > 0 ? `<span class="combo-popup">+${up}</span>` : "";
  };

  let hazardName = "None";
  let hazardTip = "";
  let hazardHtml = null;
  let hazardDrawn = false; // (a hazard drawn at random, which shuffles in: see HAZARDS SHUFFLE IN)
  if (vault && tier >= 1) {
    // (Vault Mode: the tier's hazards are picked below, from its offers: see VAULT MODE'S HAZARD PICKS)
    hazardHtml = "";
  } else if (tier >= 1 && tier < getFinalTierIndex()) {
    let hDef = HazardLibrary.find((h) => h.id === getRolledHazards()[0]);
    if (hDef) {
      hazardName = hDef.title;
      hazardTip = getHazardDescription(hDef.id);
      hazardDrawn = true;
    }
  } else if (!vault && tier >= getFinalTierIndex()) {
    hazardName = "Assorted, two at a time";
    hazardTip = isEndlessRun()
      ? "Every table uses two of this lap's hazards at once."
      : "Every table uses two of your previous hazards at once.";
  }
  // (Endless: the tier's extra hazards, on every table of it, under its own: see EXTRA HAZARDS. Each was drawn at random,
  // so each shuffles in.)
  let entries = [];
  if (hazardHtml === null) {
    let extras = isEndlessRun() ? RuleState.tierExtraHazards || [] : [];
    if (!(tier === 0 && extras.length)) entries.push({ name: hazardName, tip: hazardTip, drawn: hazardDrawn });
    extras.forEach((h) => entries.push({ name: hazardTitle(h), tip: getHazardDescription(h), drawn: true }));
    let count = entries.filter((e) => e.name !== "None").length;
    hazardHtml =
      `<div class="tier-hazard"><div class="tier-hazard-head">${count > 1 ? `Hazards (${count})` : "Hazard"}</div>` +
      entries
        .map(
          (e) =>
            `<div class="tier-hazard-body"${e.drawn ? ' data-drawn="1"' : ""}><div class="tier-hazard-name">${e.name}</div>` +
            (e.tip ? `<div class="tier-hazard-tip">${e.tip}</div>` : "") +
            `</div>`
        )
        .join("") +
      `</div>`;
  }

  let spareLine = "";
  let spareReward = getTierSpareReward(tier);
  let lap = getLapOf(RuleState.currentStage);
  if (tier === 0 && lap === 0) spareLine = line(`Spare shots set to ${getStartingShots()}`, "spares");
  else if (spareReward > 0) spareLine = line(`Spare shots increased by +${spareReward}`, "spares");
  else if (lap > 0) spareLine = line(`Spare shots: ${Math.max(0, RuleState.shotsRemaining)} (no more free ones)`, "spares");

  let capNote = isPreviousTierCapsActive() ? " (2 lower this tier)" : "";
  let handAndCap =
    RuleState.progression === "legacy" && !vault
      ? line(`Duration cap: ${getCurrentMaxTtl()}`, "cap")
      : line(`Hand slots: ${getHandSize()} of ${getHandSlotCount()}${vaultUp(VAULT_MODE_TIERS.handSlots)}`, "hand") +
        line(`Duration cap: ${getCurrentMaxTtl()}${capNote}${vaultUp(VAULT_MODE_TIERS.durationCaps)}`, "cap");

  // (the tier's number sits in a square of that tier's table color)
  let tableColor = getTierFelt(tier);
  return `
    <div class="tier-head">
      <div class="tier-num" style="background: ${tableColor}">${tier + 1}</div>
      <div><div class="tier-eyebrow">${isEndlessRun() ? `Lap ${lap + 1} · ` : ""}Now entering</div> <div class="tier-title">Tier ${tier + 1}</div></div>
    </div>
    <div class="tier-news">
      ${line(`Maximum blue balls: ${blueCap}${vaultUp(VAULT_MODE_TIERS.blueCaps)}`)}
      ${spareLine}
      ${handAndCap}
    </div>
    ${hazardHtml}`;
}
// ---- A tier pick shows itself before the tier screen closes: the news line it changes is updated, with a green "+N"
// floating off it (for cash, off the picked offer), and the screen stays up TIER_PICK_SHOW_MS so the player sees it.
// Returns whether there was anything to show.
const TIER_PICK_SHOW_MS = 1200;
function showTierPickOnScreen(offer, section, btn) {
  const pop = (el, text) => {
    if (!el) return;
    let plus = document.createElement("span");
    plus.className = "combo-popup";
    plus.textContent = text;
    el.appendChild(plus);
  };
  const news = (key) => section.querySelector(`[data-news="${key}"]`);
  let tier = getTierOf(RuleState.currentStage);
  if (offer === "duration_cap") {
    let el = news("cap");
    if (!el) return false;
    el.textContent = `Duration cap: ${getCurrentMaxTtl()}${isPreviousTierCapsActive() ? " (2 lower this tier)" : ""}`;
    pop(el, `+${getDurationCapPick()}`);
  } else if (offer === "hand_slot") {
    let el = news("hand");
    if (!el) return false;
    el.textContent = `Hand slots: ${getHandSize()} of ${getHandSlotCount()}`;
    pop(el, "+1");
  } else if (offer === "spares") {
    let el = news("spares");
    if (!el) {
      // (a tier with no spare shots of its own has no line for them yet)
      let list = section.querySelector(".tier-news");
      if (!list) return false;
      el = document.createElement("div");
      el.className = "tier-news-line";
      el.dataset.news = "spares";
      list.appendChild(el);
    }
    el.textContent =
      tier === 0
        ? `Spare shots set to ${getStartingShots() + BaseConfig.TIER_PICK_SPARES}`
        : `Spare shots increased by +${getTierSpareReward(tier) + BaseConfig.TIER_PICK_SPARES}`;
    pop(el, `+${BaseConfig.TIER_PICK_SPARES}`);
  } else if (offer === "cash") {
    pop(btn.querySelector(".tier-offer-name"), `+$${getTierPickCash()}`);
  } else if (["hazard:", "lap:", "revive:", "start:"].some((kind) => offer.startsWith(kind))) {
    // (nothing to update: the picks stay on screen a moment, so they're seen)
  } else {
    return false;
  }
  return true;
}
// ---- ENDLESS: a run with no last table, in laps of 50 (see ENDLESS LAPS). Lap 1 is a Classic run: picked from the
// main menu, Endless skips it and starts at Lap 2 with a typical Classic win's cash but few spare shots (ENDLESS FROM
// THE MENU); a won Classic run can also carry on into it with everything it has (KEEP GOING). At each lap's end the lap
// screen comes (no shop after a lap's last table), then a new lap:
// - Kept: everything built so far: hand slots, the duration cap, ban slots, the bonus slot's ability, cash, spare shots,
//   bans and destroyed cards. Started over: the hand, the New Card and the bonus slot are emptied (their cards leave as
//   if they ran out: see startNewLap), and the blue ball cap (it follows each lap's tiers).
// - After Lap 1: no tier picks (getTierOffers), and no spare shots from anything (NO MORE SPARE SHOTS): the spares
//   the run has are all it gets.
// - Each lap after the first is harder than the one before (ENDLESS'S CLIMB): a hazard and a blue ball more in every
//   tier, and higher shop prices.
// - The lap screen: at the ends of laps 1 to LAP_CHOICE_LAPS, 1 of 2 options, each a perk (for the rest of the run) with
//   Tier 1's hazards (one per lap after the first: see EXTRA HAZARDS). Later lap screens give LAP_LATE_CASH, and Tier
//   1's hazards are drawn at random. Perks can come up again (the 6th hand slot only while there's room for it,
//   Resurrect only while there are LAP_RESURRECT_COUNT cards to bring back), and
//   the two options never have the same perk or a hazard in common. The bonus slot's ability is only picked once, at the
//   start (Classic's Tier 3, or Endless's start screen from the menu): v38-v45's "A new bonus slot ability" perk is
//   gone. Keep going's Lap 2 options look like the start screen's, with the run's ability in both (see getLapOffers).
//   (v40-v49 had drawbacks instead of hazards: shop prices doubled, more blue balls, an extra hazard each tier (picked),
//   half the spare shots lost, the duration cap halved, a hand slot lost, the bonus slot disabled.)
// - Then, every new lap: a card for the empty hand, 1 of LAP_CARD_CHOICES (openLapCardPick), after the lap screen, so
//   it can answer Tier 1's hazards.
// - The lap screen comes before the next table is saved, like a tier screen, so reopening the game there moves on from
//   the lap's last table again (see resumePendingWin): the hand is emptied again from the saved one, and the offers
//   (seeded by the table, see getStableRandom) are the same.
// - Losing is the only way an Endless run ends (spare shots run out). Its best, the furthest table reached, is saved as
//   each table is dealt (noteEndlessTableReached); the left rail shows the best from before the run, then "New best".
const LAP_PERKS = {
  hand_slot: {
    label: () => (getHandSize() >= BaseConfig.HAND_SIZE ? "A 6th hand slot" : "+1 hand slot"),
    tip: () => `Hold up to ${getHandSize() + 1} cards.`,
    can: () => getHandSize() < ENDLESS_MAX_HAND_SLOTS,
    apply: () => {
      RuleState.handSize = Math.min(ENDLESS_MAX_HAND_SLOTS, getHandSize() + 1);
    }
  },
  cash: {
    label: () => `+$${LAP_CASH}`,
    tip: () => `Cash, right now (your bank holds up to $${getCashCap()}).`,
    apply: () => {
      let added = addCash(LAP_CASH);
      if (added > 0) spawnCurrencyFlyer(WIDTH / 2, HEIGHT / 2, added);
    }
  },
  resurrect: {
    label: () => `Resurrect ${LAP_RESURRECT_COUNT} card${LAP_RESURRECT_COUNT === 1 ? "" : "s"}`,
    tip: () =>
      `Pick ${LAP_RESURRECT_COUNT} of your banned or destroyed cards: they go back into the pool of available cards, so ` +
      "they can be offered again. A banned one gives its ban slot back.",
    // (only with all LAP_RESURRECT_COUNT cards to bring back: never fewer than it says)
    can: () => getResurrectableCards().length >= LAP_RESURRECT_COUNT,
    followUp: true // (see openResurrectPick)
  },
  ban_slots: {
    label: () => `+${LAP_BAN_SLOTS} ban slots`,
    tip: () => `Ban up to ${getMaxBans() + LAP_BAN_SLOTS} cards this run (${RuleState.bannedCards.length} used so far).`,
    apply: () => {
      RuleState.extraBanSlots = (RuleState.extraBanSlots || 0) + LAP_BAN_SLOTS;
    }
  },
  cash_cap: {
    label: () => `Cash cap +$${LAP_CASH_CAP_RAISE}`,
    tip: () => `Your bank holds up to $${getCashCap() + LAP_CASH_CAP_RAISE} instead of $${getCashCap()}.`
    // (nothing to apply: the cash cap counts these picks, see RUN RULES)
  }
};
// ---- ENDLESS'S CLIMB: each lap after the first, counted from Lap 1 (getLapOf: Lap 2 is 1), adds to every tier
// LAP_HAZARD_STEP hazards (EXTRA HAZARDS) and LAP_BLUE_CAP_STEP blue balls (the blue cap: see RUN RULES), one each, and
// LAP_SHOP_PRICE_STEP of the normal price to the shop's prices (getShopPricing), and the Ban and Take buttons' (see
// getClimbPrice). Lap 2's Tier 1 has 1 hazard and a blue cap of 3; Lap 3's, 2 and 4. (How to play's Endless tab is
// written from these: see getHowToPlay.)
function getLapShopPriceMult() {
  return isEndlessRun() ? 1 + LAP_SHOP_PRICE_STEP * getLapOf(RuleState.currentStage) : 1;
}
// A price that climbs with the laps: the shop's (getShopPricing), the Ban button's and the Take button's (getBanCost,
// getKeepCost). The base price times getLapShopPriceMult (Lap 2 x1.5, Lap 3 x2...), rounded to the nearest dollar; then
// half off halves it, a half dollar rounded down, in the player's favor ($75 half off is $37: v53, it halved first and
// rounded to the nearest, $38). After Lap 1 a price never goes past the cash cap, so everything stays affordable.
// Classic and Vault Mode: the base price, halved (rounded down) with half off, as before.
function getClimbPrice(base, halfOff) {
  let mult = getLapShopPriceMult();
  let p = Math.round(base * mult);
  if (halfOff) p = Math.floor(p / 2);
  return mult > 1 ? Math.min(getCashCap(), p) : p;
}
function countLapPerks(id) {
  return (RuleState.lapPerks || []).filter((p) => p === id).length;
}
const canLapPick = (def) => !def.can || def.can();
// Banned and destroyed cards that could come back: still in the game, and not in hand (banned ones first)
function getResurrectableCards() {
  let ids = [...RuleState.bannedCards, ...RuleState.deletedMods];
  return ids.filter((id, i) => ids.indexOf(id) === i && CardLibrary.some((d) => d.id === id) && !isCardOwned(id));
}
// Two options to pick 1 of (see ENDLESS), each a perk with Tier 1's hazards: two different perks from perkPool, and for
// each, getExtraHazardCount hazards, drawn as a tier's extra hazards are (see EXTRA HAZARDS), none in both. With
// abilities (the start screen's two different ones, or Keep going's Lap 2, the run's own ability twice), each option
// starts with one of them: "start:<ability>+<perk>+<hazard>&<hazard>..."; otherwise "lap:<perk>+<hazard>&...".
function drawLapOptions(random, perkPool, abilities = null) {
  let perks = shuffledWith(random, perkPool.filter((id) => LAP_PERKS[id] && canLapPick(LAP_PERKS[id]))).slice(0, 2);
  let count = getExtraHazardCount();
  let taken = [];
  return perks.map((perk, i) => {
    let hazards = drawExtraHazards(count, random, taken);
    taken.push(...hazards);
    let tail = `${perk}+${hazards.join("&")}`;
    return abilities ? `start:${abilities[i]}+${tail}` : `lap:${tail}`;
  });
}
// An option's hazards (see drawLapOptions)
function getLapOptionHazards(offer) {
  let parts = offer.split(":")[1].split("+");
  return splitLapHazards(offer.startsWith("start:") ? parts[2] : parts[1]);
}
// The options' group on the tier screen: one above the other (an option's parts need the width)
function lapOptionsGroup(options) {
  return { groups: [{ heading: "Pick one:", offers: options, stacked: true }], offers: options };
}
// The lap screen's offers: { groups (the two options, see drawLapOptions), offers, late }. From the end of lap
// LAP_CHOICE_LAPS + 1 on, no groups: late (true) says the lap gives LAP_LATE_CASH, Tier 1's hazards already drawn.
function getLapOffers() {
  const random = getStableRandom("lapOffers"); // (see getStableRandom: no rerolling by reloading)
  if (!isLapStartWithOptions()) return { groups: [], offers: [], late: true };
  // (Keep going's first lap, Lap 2: the options look like Endless's start screen from the menu, an ability, a perk and
  // Tier 1's hazard, but the ability is the one the Classic run already has, the same in both. See KEEP GOING.)
  let ability = getStashAbility();
  if (RuleState.endlessFromClassic && getLapOf(RuleState.currentStage) === 1 && STASH_ABILITY_DEFS[ability]) {
    return lapOptionsGroup(drawLapOptions(random, Object.keys(LAP_PERKS), [ability, ability]));
  }
  return lapOptionsGroup(drawLapOptions(random, Object.keys(LAP_PERKS)));
}
// A new lap starts (see generateStage): the hand, the New Card and the bonus slot are emptied. Their cards leave as if
// they ran out (an Investment pays out, as it would), quietly; this lap's hazards start a new list (see
// getRolledHazardList); The Sponge's claim on a tier is let go. (Done once per lap start; after a reload it's done again,
// from the saved hand of the lap's last table.)
function startNewLap() {
  if (RuleState.lapStartedAt === RuleState.currentStage) return;
  RuleState.lapStartedAt = RuleState.currentStage;
  let leaving = [...CardState.activeCards.filter((m) => !m.queuedForRemoval), ...CardState.pendingCards];
  if (CardState.heldCard) leaving.push(CardState.heldCard);
  if (CardState.proposedCard && CardState.proposedCard.isKept) leaving.push(CardState.proposedCard);
  // (the cards leaving don't count as removed for the next New Card's draw, which avoids a card just removed)
  let lastRemoved = RuleState.lastRemovedModId;
  let scrapped = RuleState.modsScrappedThisStage;
  leaving.forEach((card) => handleCardRemoval(card, false, true));
  RuleState.lastRemovedModId = lastRemoved;
  RuleState.modsScrappedThisStage = scrapped;
  CardState.activeCards = [];
  CardState.pendingCards = [];
  CardState.heldCard = null;
  CardState.proposedCard = null;
  CardState.pendingMutation = null;
  RuleState.spongeClaim = null;
  RuleState.lapHazardStart = (RuleState.rolledHazards || []).length;
  RuleState.previewedNextHazard = null;
  RuleState.previewedNextHazards = null;
  RuleState.bannedHazardSlots = [];
  PlayLog.event("lap", String(getLapOf(RuleState.currentStage) + 1));
}
// An option picked (see applyTierOffer): the ability ("start:" options: Endless's start screen, and Keep going's Lap 2,
// whose ability is the one the run has, so nothing changes or is announced), then Tier 1's hazards (on this table now,
// and every table of the tier: see EXTRA HAZARDS), then the perk, last, since its own pick carries on from there (see
// openResurrectPick).
function getLapOptionPerk(offer) {
  let parts = offer.split(":")[1].split("+");
  return offer.startsWith("start:") ? parts[1] : parts[0];
}
function applyLapOption(offer, done) {
  let [type, arg] = offer.split(":");
  let parts = arg.split("+");
  let ability = type === "start" ? parts.shift() : null;
  let perk = parts[0];
  if (ability && STASH_ABILITY_DEFS[ability] && ability !== getStashAbility()) {
    RuleState.stashAbility = ability;
    addNotification(`Your bonus slot is now: ${STASH_ABILITY_DEFS[ability].name}`);
  }
  RuleState.tierExtraHazards = getLapOptionHazards(offer);
  applyExtraTableHazards();
  applyLapPerk(perk, done);
}
// A perk picked on the lap screen. Each pick is kept in the run's list, which is what the cash cap counts.
function applyLapPerk(id, done) {
  const def = LAP_PERKS[id];
  if (!def) return done();
  RuleState.lapPerks = [...(RuleState.lapPerks || []), id];
  if (def.apply) def.apply();
  if (id === "resurrect") return openResurrectPick(done);
  addNotification(`Lap perk: ${def.label()}`);
  done();
}
// An option whose perk opens a pick of its own comes after Go, once the others are done (as a tier's card reward does:
// see openTierScreen)
function isFollowUpOffer(offer) {
  if (offer === "card") return true;
  if (!offer.startsWith("lap:") && !offer.startsWith("start:")) return false;
  let def = LAP_PERKS[getLapOptionPerk(offer)];
  return !!(def && def.followUp);
}
// "Resurrect 2 cards": the banned and destroyed cards, one above the other, to pick LAP_RESURRECT_COUNT of (as many as
// there are). They go back into the pool of available cards, not into the hand: most are Ban Me cards, which would only
// fill a hand slot for a whole tier at full duration (v53; they went into the hand).
function openResurrectPick(done) {
  let ids = getResurrectableCards();
  let picks = Math.min(LAP_RESURRECT_COUNT, ids.length);
  if (picks === 0) return done();
  let offers = ids.map((id) => "revive:" + id);
  openTierScreen(done, {
    announceHtml: buildLapStepHtml(
      "Resurrect",
      `Pick ${picks === 1 ? "1 card" : picks + " cards"} to bring back. They go back into the pool of available cards, so` +
        " they can be offered again (a banned one gives its ban slot back)."
    ),
    drawn: { groups: [{ heading: `Pick ${picks}:`, offers, picks, stacked: true }], offers },
    logEvent: "lap_resurrect_offers"
  });
}
// ---- THE LAP'S CARD: every new lap of Endless (Lap 2 on, from the menu or kept going) starts the emptied hand with a
// card, 1 of LAP_CARD_CHOICES, drawn at random from the cards the run could still get (no Ban Me cards, nothing banned,
// destroyed or already owned), straight into the hand at full duration (openCardMenu's "lap_card"). It comes after the
// lap screen, which gives Tier 1 its hazards, so the card can answer them (and after Resurrect, whose cards can be among
// them); skipped if the hand has no room. Seeded by the table, like the lap screen: reopening the game offers the same
// cards.
function openLapCardPick(done) {
  if (getHandSlotsUsed() >= getHandSize()) return done();
  openCardMenu("lap_card", done, null, LAP_CARD_CHOICES);
}
// A banned or destroyed card back: out of the run's banned and destroyed lists (a ban slot frees up), so it's in the pool
// of available cards again (see CARD POOLS): the New Card, the shop and the card picks can offer it
function reviveCard(id) {
  const def = CardLibrary.find((d) => d.id === id);
  if (!def) return;
  let wasBanned = RuleState.bannedCards.includes(id);
  RuleState.bannedCards = RuleState.bannedCards.filter((c) => c !== id);
  RuleState.deletedMods = RuleState.deletedMods.filter((c) => c !== id);
  addNotification(
    `Added back to the pool of available cards: '${parseCardTextPlain(def.title)}'` +
      (wasBanned ? " (its ban slot is free again)" : "")
  );
}
// ---- ENDLESS FROM THE MENU: the run starts at Lap 2 (ENDLESS_START), and its first screen is the start screen instead of
// a lap screen: 1 of 2 options, each a bonus slot ability, a perk and Tier 1's hazard (two different abilities and perks,
// and hazards). Seeded by the run, like the lap screen's offers. (A Classic run that keeps going already has its
// ability, from Tier 3: its Lap 2's options look the same, but both have that ability, see getLapOffers.)
function isEndlessFreshStart() {
  return (
    isEndlessRun() &&
    !RuleState.endlessFromClassic &&
    RuleState.currentStage === ENDLESS_START.table &&
    getStashAbility() === "none" &&
    !(RuleState.lapPerks || []).length
  );
}
function getEndlessStartOffers() {
  const random = getStableRandom("endlessStart"); // (see getStableRandom: no rerolling by reloading)
  let abilities = shuffledWith(random, Object.keys(STASH_ABILITY_DEFS)).slice(0, 2);
  return lapOptionsGroup(drawLapOptions(random, ENDLESS_START_PERKS, abilities));
}
function openEndlessStartScreen(onDone) {
  let line = (text) => `<div class="tier-news-line">${text}</div>`;
  let lapsWithChoice = LAP_CHOICE_LAPS - getLapOf(RuleState.currentStage);
  let html = `
    <div class="tier-head">
      <div class="tier-num" style="background: ${THEME.ink}; color: ${THEME.white}">${getLapOf(RuleState.currentStage) + 1}</div>
      <div><div class="tier-eyebrow">Endless · Starting at</div> <div class="tier-title">Lap ${getLapOf(RuleState.currentStage) + 1}</div></div>
    </div>
    <div class="tier-news">
      ${line(`Spare shots: ${Math.max(0, RuleState.shotsRemaining)} (none are given after Lap 1)`)}
      ${line(`Cash: $${RuleState.blueCurrency} · Hand slots: ${getHandSize()} · Duration cap: ${getCurrentMaxTtl()}`)}
      ${line(getLapClimbLine())}
      ${line(`After this, ${lapsWithChoice} more lap${lapsWithChoice === 1 ? "" : "s"} with a choice`)}
      ${line(`Next: a card for your hand, 1 of ${LAP_CARD_CHOICES}`)}
    </div>`;
  openTierScreen(onDone, { announceHtml: html, drawn: getEndlessStartOffers(), logEvent: "start_offers" });
}
// The lap screen (see ENDLESS): the lap's news, then its options (or, from lap LAP_CHOICE_LAPS + 2 on, the cash it
// gives, already added, and Tier 1's hazards, already drawn). It's the tier screen with other contents: see
// openTierScreen. (Endless's first screen from the menu is the start screen instead: see ENDLESS FROM THE MENU.)
function openLapScreen(onDone) {
  if (isEndlessFreshStart()) return openEndlessStartScreen(onDone);
  let drawn = getLapOffers();
  let late = !!drawn.late;
  let html = buildLapAnnounceHtml(late);
  if (late) {
    PlayLog.event("lap_late", (RuleState.tierExtraHazards || []).join("+") || "-");
    let added = addCash(LAP_LATE_CASH);
    if (added > 0) spawnCurrencyFlyer(WIDTH / 2, HEIGHT / 2, added);
  }
  openTierScreen(onDone, { announceHtml: html, drawn, logEvent: "lap_offers" });
}
// The climb this lap (see ENDLESS'S CLIMB), for the lap and start screens' news
function getLapClimbLine() {
  let lap = getLapOf(RuleState.currentStage);
  let n = (k, what) => `+${k} ${what}${k === 1 ? "" : "s"}`;
  let mult = Math.round(getLapShopPriceMult() * 100) / 100;
  return `Every tier: ${n(lap * LAP_HAZARD_STEP, "hazard")}, ${n(lap * LAP_BLUE_CAP_STEP, "blue ball")} · Prices x${mult}`;
}
// The lap screen's top: the lap's number in a black square, then its news (and the late laps' cash and Tier 1 hazards).
// Lap 2's (only Keep going reaches it: Endless from the menu has the start screen) has no blue ball line, and its spare
// shots line says what Lap 1's end takes away, so its options (an ability, a perk and a hazard each) fit a phone screen.
function buildLapAnnounceHtml(late) {
  let lap = getLapOf(RuleState.currentStage); // (the lap starting, counted from 0)
  let line = (text) => `<div class="tier-news-line">${text}</div>`;
  let lapsLeftWithChoice = LAP_CHOICE_LAPS - lap;
  let choiceNote = late
    ? `From here on, every lap gives +$${LAP_LATE_CASH} and draws Tier 1's hazards at random`
    : lapsLeftWithChoice === 0
      ? "The last lap with a choice: after this one, Tier 1's hazards are drawn for you"
      : `${lapsLeftWithChoice} more lap${lapsLeftWithChoice === 1 ? "" : "s"} with a choice after this one`;
  let hazards = late ? RuleState.tierExtraHazards || [] : [];
  let entry = (name, tip, drawn) =>
    `<div class="tier-hazard-body"${drawn ? ' data-drawn="1"' : ""}><div class="tier-hazard-name">${name}</div>` +
    (tip ? `<div class="tier-hazard-tip">${tip}</div>` : "") +
    `</div>`;
  let block = (head, headColor, body) =>
    `<div class="tier-hazard"><div class="tier-hazard-head" style="background: ${headColor}; color: ${themeTextOn(headColor)}">${head}</div>${body}</div>`;
  return `
    <div class="tier-head">
      <div class="tier-num" style="background: ${THEME.ink}; color: ${THEME.white}">${lap + 1}</div>
      <div><div class="tier-eyebrow">Lap ${lap} done · Now entering</div> <div class="tier-title">Lap ${lap + 1}</div></div>
    </div>
    <div class="tier-news">
      ${line("Your hand and bonus slot start empty again")}
      ${line(getLapClimbLine())}
      ${lap === 1 ? "" : line(`Blue balls start over: up to ${getBlueCap(0)} a table in Tier 1`)}
      ${line(`Spare shots: ${Math.max(0, RuleState.shotsRemaining)}${lap === 1 ? " (no more free ones, no tier picks)" : ""}`)}
      ${line(choiceNote)}
      ${line(`Next: a card for your hand, 1 of ${LAP_CARD_CHOICES}`)}
    </div>
    ${late ? block("Lap reward", THEME.green, entry(`+$${LAP_LATE_CASH}`, `Up to your cash cap ($${getCashCap()}).`, false)) : ""}
    ${
      late && hazards.length
        ? block(
            hazards.length > 1 ? `Tier 1's hazards (${hazards.length})` : "Tier 1's hazard",
            THEME.red,
            hazards.map((h) => entry(hazardTitle(h), getHazardDescription(h), true)).join("")
          )
        : ""
    }`;
}
// The top of a perk's own pick (cards to bring back): its name and a line about it
function buildLapStepHtml(title, text) {
  return `
    <div class="tier-head">
      <div><div class="tier-eyebrow">Lap ${getLapOf(RuleState.currentStage) + 1} perk</div> <div class="tier-title">${title}</div></div>
    </div>
    <div class="tier-news"><div class="tier-news-line">${text}</div></div>`;
}
// ---- Endless's best (see ENDLESS): a table dealt in an Endless run. Past the furthest table ever reached it's the new
// best, saved right away (closing the game can't lose it). Matching the best from before the run, and passing it, each
// get a notice (the left rail shows it all along, see updateHudRails).
function noteEndlessTableReached() {
  if (!isEndlessRun() || RuleState.isShopActive) return;
  let table = RuleState.currentStage;
  if (table > (GlobalStats.endlessBest || 0)) {
    GlobalStats.endlessBest = table;
    GlobalStats.endlessBestLap = getLapOfTable(table);
    saveGlobalStats();
  }
  let before = RuleState.endlessBestAtStart || 0;
  if (before > 0 && table === before) addNotification(`Table ${table}: as far as you've ever been. One more for a new best!`);
  else if (before > 0 && table === before + 1) addNotification("New best! You've never been this far.", "money");
  if (isLapEnd(table)) {
    let bonus = isStashSlotLocked() ? "" : " and bonus slot";
    addNotification(`Last table of Lap ${getLapOf(table) + 1}: your hand${bonus} empty after it.`);
  }
}
// (opts, for screens built like it: the lap screen and its perks' own picks, see ENDLESS. announceHtml: the top part;
// drawn: the offers, as getTierOffers gives them (the tier reward bag is left alone); logEvent: the play log's name for
// the offers shown.)
function openTierScreen(onDone, opts = {}) {
  const menu = document.getElementById("action-mod-menu");
  const title = document.getElementById("action-menu-title");
  const newModSection = document.getElementById("action-new-mod-section");
  const list = document.getElementById("action-mod-list");
  const playBtn = document.getElementById("action-play-btn");
  const closeBtn = document.getElementById("action-close-btn");
  const playText = playBtn.innerText;

  renderUI();
  title.innerText = "";
  closeBtn.style.display = "none";
  list.innerHTML = "";
  list.classList.remove("is-setup-list");
  newModSection.style.display = "block";
  newModSection.innerHTML = opts.announceHtml || buildTierAnnounceHtml();
  // (a screen opened straight after another's Go, a lap perk's own pick, finds Go hidden and disabled: back to normal)
  playBtn.disabled = false;
  ["background", "color", "cursor", "visibility"].forEach((k) => (playBtn.style[k] = ""));

  const finish = () => {
    menu.style.display = "none";
    playBtn.innerText = playText;
    playBtn.disabled = false;
    ["background", "color", "cursor", "visibility"].forEach((k) => (playBtn.style[k] = ""));
    renderUI();
    onDone();
  };

  let drawn = opts.drawn || getTierOffers();
  let offers = drawn.offers;
  // (the offers shown count as offered, taken or not: see THE TIER REWARD BAG. Saved with the next
  // table, so reopening the game before then shows the same two again.)
  if (!opts.drawn) RuleState.tierOfferBag = drawn.bag;
  PlayLog.event(opts.logEvent || "tier_offers", offers.join("+") || "-");
  if (offers.length === 0) {
    // (legacy runs: news only)
    playBtn.parentElement.style.display = "block";
    ["action-playlog-row", "action-reset-run-btn", "action-countdown-text"].forEach((id) => {
      let el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
    playBtn.innerText = "Continue"; // (Vault Mode's Tier 1 too: it has no hazard to pick; Endless after lap 1, and its late laps)
    playBtn.onclick = finish;
  } else {
    // ---- PICK, THEN CONFIRM: tapping an offer only selects it (outlined, with a check). Nothing happens until every
    // group has all its picks and "Go" is pressed: most groups are one pick (tapping another offer switches to it), Vault
    // Mode's Tier 3 hazards are two (a third tap lets go of the oldest pick). Tapping a picked offer takes it back.
    // On Go, the picks happen group by group, in order, and each shows itself (see showTierPickOnScreen); a card
    // reward, whose menu takes over the screen, comes last. The screen closes once the picks have had their moment.
    playBtn.parentElement.style.display = "block";
    ["action-playlog-row", "action-reset-run-btn", "action-countdown-text"].forEach((id) => {
      let el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
    playBtn.innerText = "Go";
    const groupPicks = drawn.groups.map(() => []); // (each group's picked buttons, oldest first)
    const allBtns = [];
    let confirmed = false;
    const refreshGo = () => {
      let ready = drawn.groups.every((group, g) => groupPicks[g].length === (group.picks || 1));
      playBtn.disabled = !ready;
      playBtn.style.background = ready ? "" : THEME.stone;
      playBtn.style.color = ready ? "" : THEME.grey;
      playBtn.style.cursor = ready ? "" : "not-allowed";
    };
    drawn.groups.forEach((group, g) => {
      let heading = document.createElement("div");
      heading.innerHTML = `<div class="tier-pick-heading">${group.heading}</div>`;
      list.appendChild(heading);
      let btnContainer = document.createElement("div");
      btnContainer.className = "tier-offer-group";
      btnContainer.style.display = "flex";
      // (side by side; Vault Mode's hazard offers one above the other)
      btnContainer.style.flexDirection = group.stacked ? "column" : "row";
      if (group.stacked) btnContainer.classList.add("tier-offer-stack");
      btnContainer.style.gap = "10px";
      btnContainer.style.padding = "10px";
      const picksNeeded = group.picks || 1;
      btnContainer.dataset.picks = String(picksNeeded);
      const showPicks = () => {
        let full = groupPicks[g].length === picksNeeded;
        btnContainer.querySelectorAll(".tier-offer").forEach((b) => {
          b.classList.toggle("is-picked", groupPicks[g].includes(b));
          b.classList.toggle("is-unpicked", full && !groupPicks[g].includes(b));
        });
        refreshGo();
      };
      group.offers.forEach((offer, index) => {
        let btn = document.createElement("button");
        btn.className = "tier-offer"; // (styled in style.css: a white block with a colored strip)
        btn.innerHTML = tierOfferInnerHtml(offer, index);
        btn.onclick = () => {
          if (confirmed || btn.classList.contains("is-shuffling")) return;
          AudioSys.buttonPress();
          if (groupPicks[g].includes(btn)) {
            groupPicks[g] = groupPicks[g].filter((b) => b !== btn);
          } else {
            groupPicks[g].push(btn);
            if (groupPicks[g].length > picksNeeded) groupPicks[g].shift();
          }
          showPicks();
        };
        btn.dataset.offer = offer;
        btnContainer.appendChild(btn);
        allBtns.push(btn);
      });
      list.appendChild(btnContainer);
    });
    refreshGo();
    playBtn.onclick = () => {
      if (confirmed || playBtn.disabled) return;
      confirmed = true;
      playBtn.disabled = true;
      playBtn.style.visibility = "hidden"; // (kept in its place, so the box doesn't jump while the picks show)
      // (the picked offers stay, all looking the same; the others fade away completely, keeping their places so the
      // picked ones don't jump; and nothing can be pressed again)
      const picked = groupPicks.flat();
      allBtns.forEach((b) => {
        b.classList.remove("is-picked", "is-unpicked");
        b.style.pointerEvents = "none";
        if (!picked.includes(b)) {
          b.style.transition = "opacity 0.2s ease, visibility 0s linear 0.2s";
          b.style.opacity = "0";
          b.style.visibility = "hidden";
        }
      });
      // (in group order, each group's picks in the order picked; a card reward, and a lap perk with a pick of its own,
      // waits for the end: see isFollowUpOffer)
      const offersPicked = groupPicks.map((btns) => btns.map((b) => ({ offer: b.dataset.offer, btn: b }))).flat();
      const waiting = offersPicked.filter((p) => isFollowUpOffer(p.offer)).map((p) => p.offer);
      const now = offersPicked.filter((p) => !isFollowUpOffer(p.offer));
      let shown = false;
      const afterPicks = () => {
        const end = () => {
          // (each one's own screen in turn, then this screen is done)
          const next = (i) => {
            if (i >= waiting.length) return finish();
            menu.style.display = "none";
            applyTierOffer(waiting[i], () => next(i + 1));
          };
          next(0);
        };
        if (shown) setTimeout(end, TIER_PICK_SHOW_MS);
        else end();
      };
      const applyFrom = (i) => {
        if (i >= now.length) return afterPicks();
        applyTierOffer(now[i].offer, () => {
          // (a group's last pick shows itself, as when picks happened one at a time)
          let isGroupLast = i + 1 >= now.length || now[i + 1].btn.parentElement !== now[i].btn.parentElement;
          if (isGroupLast && showTierPickOnScreen(now[i].offer, newModSection, now[i].btn)) shown = true;
          applyFrom(i + 1);
        });
      };
      applyFrom(0);
    };
  }
  menu.style.display = "flex";
  shuffleTierHazards(newModSection, list);
}

// ---- HAZARDS SHUFFLE IN: on the tier screen, each hazard that was drawn at random (Classic's tier hazard, Endless's
// extra hazards (and a late lap screen's Tier 1 ones), Vault Mode's
// hazard offers) flicks through other hazards' names for a moment before it lands on its own, the way a New Card's
// duration does (see startTtlShuffleAnimation), to show it's a random draw. A name keeps the size of the one it lands
// on, so nothing jumps; its description shows once it lands; each lands a little after the one above it. Vault Mode's
// offers can't be picked until they've landed. (Tier 1's "None" and the final tier's "Assorted" aren't draws: they
// don't shuffle.)
const HAZARD_SHUFFLE_TICK_MS = 50;
const HAZARD_SHUFFLE_TICKS = 18; // (the first lands after this many ticks, each next one HAZARD_SHUFFLE_STAGGER later)
const HAZARD_SHUFFLE_STAGGER = 5;
function shuffleTierHazards(section, list) {
  const targets = [];
  // (the tier screen's drawn hazards: its own, and in Endless its extra ones, see EXTRA HAZARDS)
  if (section) {
    section.querySelectorAll('.tier-hazard [data-drawn="1"]').forEach((box) => {
      targets.push({ name: box.querySelector(".tier-hazard-name"), tip: box.querySelector(".tier-hazard-tip"), btn: null });
    });
  }
  if (list) {
    list.querySelectorAll('.tier-offer[data-offer^="hazard:"]').forEach((btn) => {
      targets.push({ name: btn.querySelector(".tier-offer-name"), tip: btn.querySelector(".tier-offer-tip"), btn });
    });
  }
  const titles = HazardLibrary.map((h) => h.title);
  const live = targets.filter((t) => t.name && titles.length > 1);
  if (!live.length) return;
  live.forEach((t, i) => {
    t.final = t.name.textContent;
    t.stopAt = HAZARD_SHUFFLE_TICKS + i * HAZARD_SHUFFLE_STAGGER;
    t.shown = t.final;
    t.name.style.height = t.name.offsetHeight + "px";
    t.name.style.overflow = "hidden";
    t.name.style.whiteSpace = "nowrap";
    t.name.style.textOverflow = "ellipsis";
    if (t.tip) t.tip.style.visibility = "hidden";
    if (t.btn) {
      t.btn.classList.add("is-shuffling");
      t.btn.style.pointerEvents = "none";
    }
  });
  const land = (t) => {
    t.landed = true;
    t.name.textContent = t.final;
    ["height", "overflow", "whiteSpace", "textOverflow"].forEach((k) => (t.name.style[k] = ""));
    if (t.tip) t.tip.style.visibility = "";
    if (t.btn) {
      t.btn.classList.remove("is-shuffling");
      t.btn.style.pointerEvents = "";
    }
    t.name.classList.remove("hazard-landed");
    void t.name.offsetWidth; // (restarts the landing pop)
    t.name.classList.add("hazard-landed");
  };
  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    live.forEach((t) => {
      if (t.landed) return;
      if (tick >= t.stopAt) return land(t);
      let next = t.shown;
      for (let tries = 0; tries < 6 && (next === t.shown || next === t.final); tries++) {
        next = titles[Math.floor(Math.random() * titles.length)];
      }
      t.shown = next;
      t.name.textContent = next;
    });
    // (done once they've all landed, or the screen has gone)
    if (live.every((t) => t.landed) || !live.some((t) => document.body.contains(t.name))) {
      live.forEach((t) => !t.landed && land(t));
      clearInterval(timer);
    }
  }, HAZARD_SHUFFLE_TICK_MS);
}

function openActionMenu(context, onCompleteCallback) {
  const menu = document.getElementById("action-mod-menu");
  const title = document.getElementById("action-menu-title");
  const newModSection = document.getElementById("action-new-mod-section");
  const list = document.getElementById("action-mod-list");
  const playBtn = document.getElementById("action-play-btn");
  const closeBtn = document.getElementById("action-close-btn");

  list.innerHTML = "";
  newModSection.innerHTML = "";
  newModSection.style.display = "none";
  // (the table setup screen's hand: a list of its own height that scrolls, however many cards and buttons it has. See
  // #action-mod-list.is-setup-list in style.css)
  list.classList.toggle("is-setup-list", context === "pre_game");

  ensurePlaylogRow(context, playBtn);


  const isNullifierActive = DerivedState.isNullifierActive();

  let currentMaxTtl = getCurrentMaxTtl();
  let shopScrapReward = DerivedState.getScrapReward(true);
  let preGameScrapReward = DerivedState.getScrapReward(false);

  let baseEightBallScrap = Math.floor(
    (BaseConfig.SCRAP_REWARD_BASE + BaseConfig.SCRAP_REWARD_SHOP) / 2
  );
  let eightBallScrapReward = DerivedState.isDoubleScrapActive()
    ? baseEightBallScrap * 2
    : baseEightBallScrap;
  eightBallScrapReward *= DerivedState.getIncomeMultiplier();

  ensureResetRunButton(context, menu, playBtn);

  renderMenuCountdown(context, playBtn);


  if (playBtn) {
    playBtn.innerText = "Cool";
    playBtn.disabled = false;
    playBtn.style.background = "";
    playBtn.style.color = "";
    playBtn.style.opacity = "";
    playBtn.style.cursor = "";
    playBtn.style.visibility = "";
  }

  // (the list, redrawn after every button press: see renderActionList)
  const menuState = {
    context,
    currentMaxTtl,
    eightBallScrapReward,
    isNullifierActive,
    list,
    menu,
    onCompleteCallback,
    preGameScrapReward,
    shopScrapReward
  };
  const renderList = () => renderActionList(menuState);
  const els = { menu, title, newModSection, list, playBtn, closeBtn };

  if (context === "pre_game") {
    openSetupScreen(els, isNullifierActive, onCompleteCallback);
  } else if (context === "shop_scrap") {
    title.innerText = "Choose Card to Sell";
    closeBtn.style.display = "block";
    playBtn.parentElement.style.display = "none";
    closeBtn.onclick = () => {
      menu.style.display = "none";
      if (onCompleteCallback) onCompleteCallback();
    };
  } else if (context === "shop_top_up") {
    title.innerText = "Choose Card to Recharge";
    closeBtn.style.display = "block";
    playBtn.parentElement.style.display = "none";
    closeBtn.onclick = () => {
      menu.style.display = "none";
      if (onCompleteCallback) onCompleteCallback();
    };
  } else if (context === "eight_ball_scrap") {
    title.innerText = "8 Ball: Choose Card to Sell";
    closeBtn.style.display = "block";
    playBtn.parentElement.style.display = "none";
    closeBtn.onclick = () => {
      menu.style.display = "none";
      if (onCompleteCallback) onCompleteCallback();
    };
  } else if (context === "eight_ball_top_up") {
    title.innerText = "8 Ball: Choose Card to Recharge";
    closeBtn.style.display = "block";
    playBtn.parentElement.style.display = "none";
    closeBtn.onclick = () => {
      menu.style.display = "none";
      if (onCompleteCallback) onCompleteCallback();
    };
  } else if (context === "monty_hall") {
    openMontyHallMenu(els, onCompleteCallback);
  } else if (context === "eight_ball") {
    openEightBallMenu(els, currentMaxTtl, eightBallScrapReward, onCompleteCallback);
  } else if (context === "hourglass") {
    openHourglassMenu(els, onCompleteCallback);
  }

  if (context !== "monty_hall" && context !== "eight_ball" && context !== "hourglass") {
    renderList();
  }

  menu.style.display = "flex";

  if (context === "pre_game") {
    // (the shuffles in the setup box: see SETUP_SHUFFLE_START_MS. Play was just reset above, so none is running.)
    UIState.setupShuffles = 0;
    if (CardState.pendingMutation) handlePendingMutation(playBtn, renderList);
    if (UIState.pendingSlotSpin) handleSlotSpin(playBtn, renderList);
    if (UIState.pendingDrip) showFaucetDrip();
  }
}

// The play log buttons row, made once, shown on the table setup screen only (see openActionMenu)
function ensurePlaylogRow(context, playBtn) {
  // Play log buttons, on the table-setup screen only (next to "Hold to reset run")
  let logsRow = document.getElementById("action-playlog-row");
  if (!logsRow && playBtn && playBtn.parentElement) {
    logsRow = document.createElement("div");
    logsRow.id = "action-playlog-row";
    logsRow.style.display = "flex";
    logsRow.style.gap = "8px";
    logsRow.style.marginTop = "8px";
    [
      ["Copy logs", () => PlayLog.copyToClipboard()],
      ["Download logs", () => PlayLog.download()]
    ].forEach(([label, action]) => {
      let b = document.createElement("button");
      b.innerText = label;
      b.style.flex = "1";
      b.style.background = THEME.white;
      b.style.color = THEME.ink;
      b.style.border = "2px solid " + THEME.ink;
      b.style.borderRadius = "0";
      b.style.padding = "8px";
      b.style.fontWeight = "bold";
      b.style.fontSize = "12px";
      b.style.fontFamily = "'Archivo', sans-serif";
      b.style.cursor = "pointer";
      b.onclick = action;
      logsRow.appendChild(b);
    });
    playBtn.parentElement.appendChild(logsRow);
  }
  if (logsRow) logsRow.style.display = context === "pre_game" ? "flex" : "none";
}

// The "Hold to reset run" button, made once (see openActionMenu)
function ensureResetRunButton(context, menu, playBtn) {
  let resetBtn = document.getElementById("action-reset-run-btn");
  if (!resetBtn && playBtn && playBtn.parentElement) {
    resetBtn = document.createElement("button");
    resetBtn.id = "action-reset-run-btn";
    resetBtn.style.background = THEME.red;
    resetBtn.style.color = THEME.white;
    resetBtn.style.border = "none";
    resetBtn.style.borderRadius = "0";
    resetBtn.style.padding = "8px";
    resetBtn.style.fontWeight = "bold";
    resetBtn.style.cursor = "pointer";
    resetBtn.style.fontSize = "13px";
    resetBtn.style.fontFamily = "'Archivo', sans-serif";
    resetBtn.style.width = "100%";
    resetBtn.style.marginTop = "8px";
    resetBtn.innerText = "Hold to reset run";

    let resetTimer = null;
    resetBtn.onpointerdown = (e) => {
      e.preventDefault();
      resetBtn.innerText = "Release to cancel...";
      resetTimer = setTimeout(() => {
        menu.style.display = "none";
        resetGameRun();
      }, 2000);
    };

    const cancelReset = () => {
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
      resetBtn.innerText = "Hold to reset run";
    };

    resetBtn.onpointerup = cancelReset;
    resetBtn.onpointerleave = cancelReset;
    resetBtn.onpointercancel = cancelReset;

    playBtn.parentElement.appendChild(resetBtn);
  }
  if (resetBtn) {
    resetBtn.innerText = "Hold to reset run";
    resetBtn.style.display = context === "pre_game" ? "block" : "none";
  }
}

// The countdown text under the Play button, on the table setup screen (see openActionMenu)
function renderMenuCountdown(context, playBtn) {
  let countdownEl = document.getElementById("action-countdown-text");
  if (!countdownEl && playBtn && playBtn.parentElement) {
    countdownEl = document.createElement("div");
    countdownEl.id = "action-countdown-text";
    countdownEl.style.color = THEME.grey;
    countdownEl.style.fontSize = "11px";
    countdownEl.style.textAlign = "center";
    countdownEl.style.marginTop = "10px";
    countdownEl.style.marginBottom = "5px";
    playBtn.parentElement.appendChild(countdownEl);
  }

  if (context === "pre_game" && countdownEl) {
    let tablesLeft = TABLES_PER_TIER - getTableInTier(RuleState.currentStage);
    let nextMilestoneIdx = getTierOf(RuleState.currentStage) + 1;
    let maxShopIdx = getFinalTierIndex();

    let targetText = "";
    if (nextMilestoneIdx < maxShopIdx || (isEndlessRun() && nextMilestoneIdx === maxShopIdx)) {
      targetText = `Shop ${nextMilestoneIdx}`;
    } else if (nextMilestoneIdx === maxShopIdx) {
      targetText = "Final Shop";
    } else if (isEndlessRun()) {
      targetText = `the end of Lap ${getLapOf(RuleState.currentStage) + 1}`; // (Endless: the lap screen, see ENDLESS)
    } else {
      targetText = "the run is complete";
    }

    countdownEl.innerText = `${tablesLeft} table${tablesLeft === 1 ? "" : "s"} left until ${targetText}`;
    countdownEl.style.display = "block";
  } else if (countdownEl) {
    countdownEl.style.display = "none";
  }
}

// The menu's list for its context: the hand's rows and their buttons. Redrawn after every button press (it calls
// itself through renderList). m holds the values openActionMenu worked out for it.
function renderActionList(m) {
  const { context, currentMaxTtl, eightBallScrapReward, isNullifierActive, list, menu, onCompleteCallback, preGameScrapReward, shopScrapReward } = m;
  const menuState = m; // (kept between redraws: vaultConfirmId, the hand card whose "To vault" is waiting for Confirm)
  const renderList = () => renderActionList(m);
  list.innerHTML = "";

  if (context === "pre_game") {
    const actTitle = document.createElement("div");
    actTitle.innerHTML = `<div style="color: var(--ink); font-size: 13px; font-weight: 900; margin-bottom: 4px; padding-top: 4px; text-transform: uppercase;">Your hand:</div>`;
    list.appendChild(actTitle);
  }

  let abilitySourceMods = [...getCardsInPlay()];
  if (
    context === "pre_game" &&
    CardState.proposedCard &&
    !isNullifierActive
  ) {
    abilitySourceMods.push(CardState.proposedCard);
  }

  // The slot card is listed last, under its slot's name ("Vault:"...), and can be sold and recharged like a hand card (see
  // getScrappableCards). Only one card at a time can be recharging, the stash card included.
  const stashCard = CardState.heldCard;
  let anyModPaused =
    abilitySourceMods.some((m) => m.isPaused) || !!(stashCard && stashCard.isPaused);
  let handModsToRender = [...CardState.activeCards].reverse();
  let modsToRender = stashCard ? [...handModsToRender, stashCard] : handModsToRender;

  if (handModsToRender.length === 0 && context === "pre_game") {
    const emptyMsg = document.createElement("div");
    emptyMsg.style.color = THEME.grey;
    emptyMsg.style.fontSize = "13px";
    emptyMsg.style.fontStyle = "italic";
    emptyMsg.style.padding = "8px 12px";
    emptyMsg.style.textAlign = "center";
    emptyMsg.innerText = "No cards in your hand";
    list.appendChild(emptyMsg);
  }
  {
    modsToRender.forEach((mod) => {
      const modDef = CardLibrary.find((m) => m.id === mod.id);
      if (!modDef) return;
      const isStashCard = mod === stashCard;
      if (isStashCard) {
        const stashTitle = document.createElement("div");
        stashTitle.innerHTML = `<div style="color: var(--ink); font-size: 13px; font-weight: 900; margin-bottom: 4px; padding-top: 8px; text-transform: uppercase;">${STASH_ABILITY_DEFS[getStashAbility()] ? STASH_ABILITY_DEFS[getStashAbility()].name : "Bonus"}:</div>`;
        list.appendChild(stashTitle);
      }

      const btnContainer = document.createElement("div");
      btnContainer.style.display = "flex";
      btnContainer.style.flexDirection = "column"; // (two or more buttons stack, one above the other)
      btnContainer.style.gap = "6px";
      btnContainer.style.flexShrink = "0";

      let isPendingTarget =
        CardState.pendingMutation &&
        CardState.pendingMutation.targetMod.id === mod.id;
      // (a Vault card is in for good: nothing here can take it out, sell it or recharge it, see THE VAULT IS FOR KEEPS)
      const isVaultSlotCard = isStashCard && isVaultCard(mod);
      let vaultConfirmNote = false; // (set by "To vault" while it waits for Confirm)

      if (isVaultSlotCard) {
        // (no buttons in any of these menus)
      } else if (context === "pre_game" && !isPendingTarget) {
        if (mod.id === "category_filter" && !isStashCard) {
          const changeBtn = document.createElement("button");
          changeBtn.className = "action-btn";
          changeBtn.innerText = "CHANGE";
          changeBtn.onclick = () => {
            const cycle = ["meta", "utility", "money", "anti_blue", "random"];
            let currentIndex = cycle.indexOf(mod.targetCategory);
            if (currentIndex === -1) currentIndex = 4;
            mod.targetCategory = cycle[(currentIndex + 1) % cycle.length];

            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
            renderList();
            renderUI();
            AudioSys.playProceduralStageMusic();
          };
          btnContainer.appendChild(changeBtn);
        }

        let canScrap =
          abilitySourceMods.some(
            (m) => m.id === "scrap_mod" && !isEffectivelyPaused(m)
          ) && !RuleState.scrapUsedThisStage;
        if (canScrap) {
          const scrapBtn = document.createElement("button");
          scrapBtn.className = "action-btn";
          scrapBtn.innerText = `Sell +$${preGameScrapReward}`;
          scrapBtn.onclick = () => {
            handleCardRemoval(mod, true);
            removeScrappedCard(mod); // (from the hand or the stash)
            addCash(preGameScrapReward);
            RuleState.scrapUsedThisStage = true;
            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
            renderList();
            renderUI();
            AudioSys.playProceduralStageMusic();
          };
          btnContainer.appendChild(scrapBtn);
        }

        let canReplace =
          abilitySourceMods.some(
            (m) => m.id === "replace_mod" && !isEffectivelyPaused(m)
          ) &&
          !RuleState.replaceUsedThisStage &&
          CardState.proposedCard &&
          !CardState.proposedCard.isBanned &&
          !isStashCard; // (Replace swaps a hand card for the New Card)

        if (canReplace) {
          const replaceBtn = document.createElement("button");
          replaceBtn.className = "action-btn";
          replaceBtn.innerText = "Replace";
          replaceBtn.onclick = () => {
            let replaceIndex = CardState.activeCards.findIndex(
              (m) => m.id === mod.id
            );
            handleCardRemoval(mod, false);
            CardState.activeCards =
              CardState.activeCards.filter((m) => m.id !== mod.id);

            registerActiveCard(
              CardState.proposedCard.id,
              CardState.proposedCard.ttl,
              CardState.proposedCard.banValue,
              replaceIndex !== -1 ? replaceIndex : undefined
            );

            CardState.proposedCard = null;
            RuleState.replaceUsedThisStage = true;

            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
            renderList();
            renderUI();
            AudioSys.playProceduralStageMusic();
          };
          btnContainer.appendChild(replaceBtn);
        }

        // Cards move in and out of the stash slot only here, on the table setup screen (see STASH ABILITIES):
        // [Stash] on a hand card while the slot is free, [Add to hand] on the slot card while the hand has room.
        // Both happen straight away, so the card works (or stops) from this table on.
        // (into The Vault it's for good, so that asks first: the first press turns the button into Confirm and says so
        // under the card's name, see THE VAULT IS FOR KEEPS)
        if (!isStashCard && !CardState.heldCard && !mod.queuedForRemoval && !isStashSlotLocked() && !isSpongeSpent()) {
          const intoVault = getStashAbility() === "vault";
          const isConfirming = intoVault && menuState.vaultConfirmId === mod.id;
          const toSlotBtn = document.createElement("button");
          toSlotBtn.className = "action-btn" + (isConfirming ? " is-confirm" : "");
          toSlotBtn.innerText = intoVault ? (isConfirming ? "Confirm" : "To vault") : "To bonus";
          if (isConfirming) vaultConfirmNote = true;
          toSlotBtn.onclick = () => {
            if (intoVault && !isConfirming) {
              menuState.vaultConfirmId = mod.id;
              AudioSys.buttonPress();
              renderList();
              return;
            }
            menuState.vaultConfirmId = null;
            CardState.activeCards = CardState.activeCards.filter((m) => m !== mod);
            CardState.heldCard = mod;
            PlayLog.event("to_slot", mod.id);
            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
            renderList();
            renderUI();
          };
          btnContainer.appendChild(toSlotBtn);
        }
        if (isStashCard && getHandSlotsUsed() < getHandSize()) {
          const toHandBtn = document.createElement("button");
          toHandBtn.className = "action-btn";
          toHandBtn.innerText = "Add to hand";
          toHandBtn.onclick = () => {
            CardState.heldCard = null;
            // (taking out the card that soaked up a table locks The Sponge for the rest of the tier, see isSpongeSpent)
            if (isSpongeSpent()) {
              addNotification(`${STASH_ABILITY_DEFS.sponge.name} is locked. ${getSpongeLockText()}.`);
            }
            // (the same card joins the hand, keeping everything about it: its duration, an Investment's value, a
            // filter's color... It counts as joining the hand this table, like a card that was just taken.)
            mod.isPaused = false;
            mod.newlyLockedThisStage = true;
            CardState.activeCards.push(mod);
            PlayLog.event("to_hand", mod.id);
            AudioSys.buttonPress();
            applyCardEffects();
            buildTableGeometry();
            renderList();
            renderUI();
          };
          btnContainer.appendChild(toHandBtn);
        }

        let canPause =
          abilitySourceMods.some((m) => m.id === "pause_mod") &&
          !RuleState.pauseUsedThisStage;
        // (not on a Charger slot card: the Charger already charges it every table)
        if (canPause && mod.id !== "pause_mod" && !(isStashCard && getStashAbility() === "charger")) {
          if (!anyModPaused || mod.isPaused) {
            const pauseBtn = document.createElement("button");
            pauseBtn.className = "action-btn";
            pauseBtn.innerText = mod.isPaused ? "Resume" : "Recharge";
            pauseBtn.onclick = () => {
              mod.isPaused = !mod.isPaused;
              RuleState.pauseUsedThisStage = true;
              AudioSys.buttonPress();
              applyCardEffects();
              buildTableGeometry();
              renderList();
              renderUI();
              AudioSys.playProceduralStageMusic();
            };
            btnContainer.appendChild(pauseBtn);
          }
        }
      } else if (context === "shop_scrap") {
        const scrapBtn = document.createElement("button");
        scrapBtn.className = "action-btn";
        scrapBtn.innerText = `Sell +$${shopScrapReward}`;
        scrapBtn.onclick = () => {
          handleCardRemoval(mod, true);
          removeScrappedCard(mod); // (from the hand or the stash)
          addCash(shopScrapReward);
          AudioSys.buttonPress();
          renderUI();
          menu.style.display = "none";
          if (onCompleteCallback) onCompleteCallback();
        };
        btnContainer.appendChild(scrapBtn);
      } else if (context === "shop_top_up") {
        if (mod.ttl < currentMaxTtl) {
          const topUpBtn = document.createElement("button");
          topUpBtn.className = "action-btn";
          let cost = DerivedState.getShopPricing().topUpCost;
          topUpBtn.innerText = `Recharge -$${cost}`;
          topUpBtn.onclick = () => {
            RuleState.blueCurrency -= cost;
            mod.ttl = currentMaxTtl;
            AudioSys.buttonPress();
            renderUI();
            menu.style.display = "none";
            if (onCompleteCallback) onCompleteCallback();
          };
          btnContainer.appendChild(topUpBtn);
        }
      } else if (context === "eight_ball_scrap") {
        const scrapBtn = document.createElement("button");
        scrapBtn.className = "action-btn";
        scrapBtn.innerText = `Sell +$${eightBallScrapReward}`;
        scrapBtn.onclick = () => {
          handleCardRemoval(mod, true);
          removeScrappedCard(mod); // (from the hand or the stash)
          addCash(eightBallScrapReward);
          AudioSys.buttonPress();
          renderUI();
          menu.style.display = "none";
          if (onCompleteCallback) onCompleteCallback();
        };
        btnContainer.appendChild(scrapBtn);
      } else if (context === "eight_ball_top_up") {
        if (mod.ttl < currentMaxTtl) {
          const topUpBtn = document.createElement("button");
          topUpBtn.className = "action-btn";
          topUpBtn.innerText = `Recharge (Free)`;
          topUpBtn.onclick = () => {
            mod.ttl = currentMaxTtl;
            AudioSys.buttonPress();
            renderUI();
            menu.style.display = "none";
            if (onCompleteCallback) onCompleteCallback();
          };
          btnContainer.appendChild(topUpBtn);
        }
      }

      const item = document.createElement("div");
      let catColorClass = CategoryConfig[modDef.category]
        ? CategoryConfig[modDef.category].class
        : "cat-meta";
      // (a row: the category's color and shape in a chip, the title, the duration in a black square, then the
      // buttons; styled by .setup-row in style.css)
      item.className = `dev-mod-item setup-row ${catColorClass}`;
      item.id = `action-mod-item-${mod.id}`;

      const chip = document.createElement("span");
      chip.className = "setup-chip";
      item.appendChild(chip);

      const textSpan = document.createElement("span");
      textSpan.className = "setup-row-title";
      textSpan.innerHTML =
        parseCardTextHTML(modDef.title, mod) +
        (mod.isPaused ? ` <span class="setup-row-note">Recharging</span>` : "") +
        // (a bonus slot card its ability keeps out of play: every ability but The Vault and Extra Seat)
        (isStashCard && getSlotCardInPlay() !== mod ? `<span class="setup-row-note is-below">Inactive card</span>` : "") +
        // (The Vault's card is there for good; a hand card about to go in says so: see THE VAULT IS FOR KEEPS)
        (isVaultSlotCard ? `<span class="setup-row-note is-below">Stays all run</span>` : "") +
        (vaultConfirmNote ? `<span class="setup-row-note is-below is-warning">Stays in The Vault for the rest of the run</span>` : "");
      if (mod.isPaused) textSpan.style.opacity = "0.5";
      item.appendChild(textSpan);

      if (mod.ttl !== undefined) {
        const ttl = document.createElement("span");
        ttl.className = "mod-ttl setup-ttl";
        // (a Pawn shop card shows what it will sell for, as on the card itself: see createCardDOM; a Vault card never
        // counts down, so it shows the lock it has on the card)
        if (isVaultSlotCard) ttl.innerHTML = lockIcon(THEME.white, 'width="10" height="10" aria-label="Never counts down"');
        else ttl.textContent = isStashCard && getStashAbility() === "pawn_shop" ? "$" + getPawnShopPrice(mod) : mod.ttl;
        item.appendChild(ttl);
      }
      item.appendChild(btnContainer);

      if (btnContainer.childNodes.length === 0 && !isPendingTarget) {
        item.style.opacity = "0.85";
      }

      list.appendChild(item);
    });
  }
}

// As the table setup box opens, its New Card stamps down and the box shakes as it lands (.is-stamping and .is-shaking in
// style.css), with a thud as it lands (AudioSys.stamp, at the stamp's 55% mark). The card's holder is new each time the
// box opens, so it plays once per opening.
const SETUP_STAMP_LAND_MS = 275; // (55% of the stamp's 0.5s: where it lands)
function playSetupStamp(holder, menu) {
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  clearTimeout(UIState.setupStampSoundTimer);
  UIState.setupStampSoundTimer = setTimeout(() => {
    // (only if the box is still up: it can be closed in the moment before)
    if (menu.style.display !== "none") AudioSys.stamp();
  }, reduceMotion ? 0 : SETUP_STAMP_LAND_MS);
  holder.classList.add("is-stamping");
  menu.classList.remove("is-shaking");
  void menu.offsetWidth; // (so the shake starts again if the box was shaken a moment ago)
  menu.classList.add("is-shaking");
  clearTimeout(UIState.setupShakeTimer);
  UIState.setupShakeTimer = setTimeout(() => menu.classList.remove("is-shaking"), 700);
}

// The table setup screen: the New Card, the tier's note, and the Play button (see openActionMenu)
function openSetupScreen(els, isNullifierActive, onCompleteCallback) {
  const { menu, title, newModSection, playBtn, closeBtn } = els;
  title.innerText = "";
  closeBtn.style.display = "none";
  playBtn.parentElement.style.display = "block";
  playBtn.onclick = () => {
    menu.style.display = "none";
    if (onCompleteCallback) onCompleteCallback();
  };

  // (A tier's news, its hazard and its pick have their own screen before this one: see openTierScreen)
  let tierAnnounceHtml = "";

  if (CardState.proposedCard) {
    const propDef = CardLibrary.find(
      (m) => m.id === CardState.proposedCard.id
    );
    if (propDef) {
      newModSection.style.display = "block";
      // The New Card is shown as a whole real card, drawn exactly as in the table's New Card slot (face-down look
      // and the "new card is ignored" greying included). The hand cards below are one-line rows.
      newModSection.innerHTML = tierAnnounceHtml;
      let cardEl = createCardDOM(CardState.proposedCard, "proposed");
      if (isNewCardFaceDown()) applyFaceDownCardLook(cardEl);
      if (isNullifierActive) cardEl.style.filter = "brightness(0.5) grayscale(1)";
      // (the duration roll animation finds the card's duration by this id: see startTtlShuffleAnimation)
      let ttlEl = cardEl.querySelector(".mod-ttl");
      if (ttlEl) ttlEl.id = "action-new-mod-ttl";
      let holder = document.createElement("div");
      holder.className = "setup-new-card";
      holder.appendChild(cardEl);
      // (the card on the left, shown whole; "New card:" and its title to its right, with its tip under them)
      let row = document.createElement("div");
      row.className = "setup-new-card-row";
      let labelCol = document.createElement("div");
      labelCol.className = "setup-new-card-text";
      let label = document.createElement("div");
      label.className = "setup-new-card-label";
      label.innerHTML =
        `<span class="setup-new-card-eyebrow">New card:</span> ` +
        `<span class="setup-new-card-title">${
          isNewCardFaceDown() ? "Face-down card" : parseCardTextHTML(propDef.title, CardState.proposedCard)
        }</span>`;
      labelCol.appendChild(label);
      // (cards only show their title; the New Card's tip is spelled out here, unless it's face-down)
      let tip = document.createElement("div");
      tip.className = "setup-new-card-tip";
      tip.innerHTML = isNewCardFaceDown()
        ? "Face-down card. Take or Ban it to flip it, or play to find out what it does."
        : parseCardTextHTML(propDef.description || "", CardState.proposedCard);
      labelCol.appendChild(tip);
      row.appendChild(holder);
      row.appendChild(labelCol);
      newModSection.appendChild(row);
      playSetupStamp(holder, menu);
      startTtlShuffleAnimation();
    }
  } else if (tierAnnounceHtml) {
    newModSection.style.display = "block";
    newModSection.innerHTML = tierAnnounceHtml;
  }
}

// Monty Hall: keep the pick, or try one more time (see openActionMenu)
function openMontyHallMenu(els, onCompleteCallback) {
  const { menu, title, newModSection, list, playBtn, closeBtn } = els;
  title.innerText = "Monty Hall";
  closeBtn.style.display = "none";
  playBtn.parentElement.style.display = "none";

  let closedCount = PhysicsState.activePockets.filter(
    (p) => p.isMontyClosed
  ).length;
  let pocketWord = closedCount === 1 ? "pocket" : "pockets";
  newModSection.style.display = "block";
  newModSection.innerHTML = `<div style="color: var(--ink); font-size: 14px; text-align: center; margin-bottom: 10px;">${closedCount} empty ${pocketWord} closed. Stick with your first choice or try for the other remaining pocket?</div>`;

  const btnContainer = document.createElement("div");
  btnContainer.style.display = "flex";
  btnContainer.style.flexDirection = "column";
  btnContainer.style.gap = "10px";
  btnContainer.style.padding = "10px";

  const keepBtn = document.createElement("button");
  keepBtn.className = "action-btn";
  keepBtn.style.padding = "12px";
  keepBtn.style.fontSize = "16px";
  keepBtn.innerText = "Keep Choice";
  keepBtn.onclick = () => {
    menu.style.display = "none";
    if (onCompleteCallback) onCompleteCallback(true);
  };

  const switchBtn = document.createElement("button");
  switchBtn.className = "action-btn";
  switchBtn.style.padding = "12px";
  switchBtn.style.fontSize = "16px";
  switchBtn.style.background = THEME.ink;
  switchBtn.style.color = THEME.white;
  switchBtn.innerText = "Try one more time";
  switchBtn.onclick = () => {
    RuleState.montyHallSwitched = true;
    menu.style.display = "none";
    if (onCompleteCallback) onCompleteCallback(false);
  };

  btnContainer.appendChild(keepBtn);
  btnContainer.appendChild(switchBtn);
  list.appendChild(keepBtn);
  list.appendChild(switchBtn);
}

// The 8 ball's rewards (see openActionMenu)
function openEightBallMenu(els, currentMaxTtl, eightBallScrapReward, onCompleteCallback) {
  const { menu, title, newModSection, list, playBtn, closeBtn } = els;
  title.innerText = "8 Ball Sunk!";
  closeBtn.style.display = "none";
  playBtn.parentElement.style.display = "none";

  let validOptions = [];

  let totalLocked =
    CardState.activeCards.filter((m) => !m.queuedForRemoval).length +
    CardState.pendingCards.length +
    (CardState.proposedCard && CardState.proposedCard.isKept ? 1 : 0);
  if (totalLocked < getHandSize()) {
    validOptions.push({ id: "choose_mod", label: "Choose 1 of 3 Cards" });
  }

  // (the stash card counts for both, see getScrappableCards)
  let canRecharge = getScrappableCards().some(
    (m) => m.ttl < currentMaxTtl && !m.queuedForRemoval
  );
  if (canRecharge) {
    validOptions.push({ id: "recharge", label: "Fully Recharge 1 Card" });
  }

  let canScrap = getScrappableCards().some(
    (m) => !m.queuedForRemoval
  );
  if (canScrap) {
    validOptions.push({
      id: "scrap",
      label: `Sell 1 Card for $${eightBallScrapReward}`
    });
  }

  if (!areSparesClosed()) validOptions.push({ id: "spare", label: "Get +1 Spare Shot" }); // (see NO MORE SPARE SHOTS)

  if (validOptions.length < 2) {
    validOptions.push({ id: "cash", label: `Get +$${getEightBallCashPrize()} Cash` });
  }

  // (stable: reopening the game offers the same two rewards, see getStableRandom)
  let rewardRandom = getStableRandom("eightBallReward");
  for (let i = validOptions.length - 1; i > 0; i--) {
    let j = Math.floor(rewardRandom() * (i + 1));
    [validOptions[i], validOptions[j]] = [validOptions[j], validOptions[i]];
  }
  let selectedOptions = validOptions.slice(0, 2);

  newModSection.style.display = "block";
  newModSection.innerHTML = `<div style="color: var(--ink); font-size: 14px; text-align: center; margin-bottom: 10px;">Select your reward:</div>`;

  const btnContainer = document.createElement("div");
  btnContainer.style.display = "flex";
  btnContainer.style.flexDirection = "column";
  btnContainer.style.gap = "10px";
  btnContainer.style.padding = "10px";

  selectedOptions.forEach((opt) => {
    const btn = document.createElement("button");
    btn.className = "action-btn";
    btn.style.padding = "12px";
    btn.style.fontSize = "16px";
    // (cash and spare shots green, card rewards blue)
    let optColor = opt.id === "spare" || opt.id === "cash" ? THEME.green : THEME.blue;
    btn.style.background = optColor;
    btn.style.color = themeTextOn(optColor);
    btn.innerText = opt.label;
    btn.onclick = () => {
      menu.style.display = "none";
      if (onCompleteCallback) onCompleteCallback(opt.id);
    };
    btnContainer.appendChild(btn);
  });

  list.appendChild(btnContainer);
}

// ---- Shuffles in the table setup box: a hand card's ("One card in your hand is shuffled each table", see
// handlePendingMutation) and the Slot machine's slot card (see handleSlotSpin). The card's row runs through random
// cards (title and category chip), slowing down onto the result. They start as the New Card's stamp lands
// (SETUP_SHUFFLE_START_MS, see playSetupStamp), run side by side, and Play waits ("Shuffling...") until the last one
// has landed. (openActionMenu resets Play each time the box opens, so an interrupted shuffle can't leave it stuck.)
const SETUP_SHUFFLE_START_MS = 450;
function setupShuffleStarted(playBtn) {
  if (!UIState.setupShuffles) {
    playBtn.disabled = true;
    playBtn.style.background = THEME.stone;
    playBtn.style.color = THEME.grey;
    playBtn.style.opacity = "0.5";
    playBtn.style.cursor = "not-allowed";
    playBtn.innerText = "Shuffling...";
  }
  UIState.setupShuffles = (UIState.setupShuffles || 0) + 1;
}
function setupShuffleEnded(playBtn) {
  UIState.setupShuffles = Math.max(0, (UIState.setupShuffles || 0) - 1);
  if (UIState.setupShuffles) return;
  playBtn.disabled = false;
  playBtn.style.background = "";
  playBtn.style.color = "";
  playBtn.style.opacity = "";
  playBtn.style.cursor = "";
  playBtn.innerText = "Cool";
}
// One frame of a row's shuffle: the row shows this card's title (titleHTML) and its category's chip
function showShuffleFrame(rowId, def, titleHTML) {
  let itemEl = document.getElementById(rowId);
  if (!itemEl) return;
  const titleEl = itemEl.querySelector(".setup-row-title");
  if (titleEl) titleEl.innerHTML = titleHTML;
  const cat = def && CategoryConfig[def.category];
  if (cat) {
    Object.values(CategoryConfig).forEach((c) => itemEl.classList.remove(c.class));
    itemEl.classList.add(cat.class);
  }
}
// The Slot machine's spin (see spinSlotMachine, which has already changed the card): the slot card's row holds last
// table's card for a few ticks, runs through the cards it could have become, and lands on the new one
function handleSlotSpin(playBtn, renderList) {
  const spin = UIState.pendingSlotSpin;
  UIState.pendingSlotSpin = null;
  const card = CardState.heldCard;
  if (!spin || !card || card !== spin.card) return; // (the slot card has gone since: nothing to show)
  const finalDef = CardLibrary.find((d) => d.id === card.id);
  const fromDef = CardLibrary.find((d) => d.id === spin.from) || finalDef;
  const pool = spin.pool.map((id) => CardLibrary.find((d) => d.id === id)).filter(Boolean);
  if (!finalDef || pool.length === 0) return;
  const rowId = `action-mod-item-${card.id}`;
  const maxTicks = 22;
  let ticks = 0;
  setupShuffleStarted(playBtn);
  showShuffleFrame(rowId, fromDef, spin.fromTitle); // (until the spin starts: last table's card, not the result)
  const tick = () => {
    if (CardState.heldCard !== card) {
      setupShuffleEnded(playBtn); // (sold or moved mid-spin: stop)
      return;
    }
    if (ticks < 5) {
      showShuffleFrame(rowId, fromDef, spin.fromTitle);
    } else {
      const d = pool[Math.floor(Math.random() * pool.length)];
      showShuffleFrame(rowId, d, parseCardTextHTML(d.title, null));
    }
    ticks++;
    if (ticks >= maxTicks) {
      setupShuffleEnded(playBtn);
      renderList(); // (the row as it really is: the new card)
      renderUI();
    } else {
      const progress = ticks / maxTicks;
      setTimeout(tick, 30 + (200 - 30) * Math.pow(progress, 2));
    }
  };
  setTimeout(tick, SETUP_SHUFFLE_START_MS);
}

// A card mutating at the table setup screen: the shuffle animation, then the new card (see openActionMenu)
function handlePendingMutation(playBtn, renderList) {
  let mut = CardState.pendingMutation;
  setupShuffleStarted(playBtn);

  let targetItemEl = document.getElementById(
    `action-mod-item-${mut.targetMod.id}`
  );
  if (targetItemEl) {
    targetItemEl.style.height =
      Math.max(48, targetItemEl.offsetHeight) + "px";
    targetItemEl.style.overflow = "hidden";
  }

  let shuffleCount = 0;
  let maxShuffles = 22;

  const runShuffle = () => {
    if (!CardState.pendingMutation) {
      setupShuffleEnded(playBtn);
      return;
    }

    let randomDef = mut.pool[Math.floor(Math.random() * mut.pool.length)];
    let itemEl = document.getElementById(
      `action-mod-item-${mut.targetMod.id}`
    );
    if (itemEl) {
      // The row shows the card the shuffle is passing through: its title, and its chip in that card's category
      // (color and shape). The first few ticks hold the old card. (The row's title is .setup-row-title: its first
      // span is the category chip.)
      const shownDef = shuffleCount < 5 ? CardLibrary.find((m) => m.id === mut.targetMod.id) : randomDef;
      const titleEl = itemEl.querySelector(".setup-row-title");
      if (titleEl) {
        titleEl.innerHTML =
          shuffleCount < 5
            ? parseCardTextHTML(mut.oldDesc, mut.targetMod)
            : parseCardTextHTML(randomDef.title, null);
      }
      const shownCat = shownDef && CategoryConfig[shownDef.category];
      if (shownCat) {
        Object.values(CategoryConfig).forEach((c) => itemEl.classList.remove(c.class));
        itemEl.classList.add(shownCat.class);
      }
    }
    shuffleCount++;

    if (shuffleCount >= maxShuffles && !getActiveHazards().includes("randomize_mod")) {
      // (the card-shuffle hazard was switched off while the shuffle ran, e.g. a card went into The Sponge on this
      // screen: the shuffle is called off and the card stays as it was)
      CardState.pendingMutation = null;
      if (targetItemEl) {
        targetItemEl.style.height = "";
        targetItemEl.style.overflow = "";
      }
      setupShuffleEnded(playBtn);
      renderList();
      return;
    }
    if (shuffleCount >= maxShuffles) {
      let finalDef = mut.finalDef; // (decided when the shuffle was set up)

      handleCardRemoval(mut.targetMod);

      mut.targetMod.id = finalDef.id;
      delete mut.targetMod.investmentValue;

      // (no Ban Me card, like "Ban this for $X", can come out of a shuffle: see availableForMutation)
      delete mut.targetMod.banValue;

      RuleState.modUsageTracker[finalDef.id] =
        (RuleState.modUsageTracker[finalDef.id] || 0) + 1;
      GlobalStats.globalModPicks[finalDef.id] =
        (GlobalStats.globalModPicks[finalDef.id] || 0) + 1;
      saveGlobalStats();

      CardState.pendingMutation = null;

      if (targetItemEl) {
        targetItemEl.style.height = "";
        targetItemEl.style.overflow = "";
      }

      applyCardEffects();
      buildTableGeometry();

      setupShuffleEnded(playBtn);
      renderList();
      renderUI();
    } else {
      let progress = shuffleCount / maxShuffles;
      let delay = 30 + (200 - 30) * Math.pow(progress, 2);
      setTimeout(runShuffle, delay);
    }
  };

  setTimeout(runShuffle, SETUP_SHUFFLE_START_MS);
}

window.addEventListener("keydown", (e) => {
  if (DEV_HOOKS_ENABLED && (e.key === "r" || e.key === "R")) {
    if (devMenu && devMenu.style.display === "flex") {
      devMenu.style.display = "none";
    } else {
      openCardMenu("dev");
    }
  }

  if (DEV_HOOKS_ENABLED && (e.key === "w" || e.key === "W")) {
    debugForceWin();
  }

  if (
    DEV_HOOKS_ENABLED &&
    (e.key === "l" || e.key === "L") &&
    !UIState.isTransitioning
  ) {
    AudioSys.lose();
    resetStage();
  }

  if (e.key === "m" || e.key === "M") {
    AudioSys.toggleMusic();
  }
});

function getCanvasPos(e) {
  let rect = canvas.getBoundingClientRect();
  let clientX = e.touches ? e.touches[0].clientX : e.clientX;
  let clientY = e.touches ? e.touches[0].clientY : e.clientY;

  let contentWidth = rect.width - 24;
  let contentHeight = rect.height - 24;

  return {
    x: (clientX - rect.left - 12) * (WIDTH / contentWidth),
    y: (clientY - rect.top - 12) * (HEIGHT / contentHeight)
  };
}

window.addEventListener("pointermove", (e) => {
  if (!UIState.isDragging) return;
  UIState.dragCurrent = getCanvasPos(e);
  // (the drag's path, for the release to look back on: see RELEASE AIM. The first entry is the drag's start and stays,
  // the red hints time their fade-in from it; the rest is capped well beyond what the look-back needs)
  UIState.dragHistory.push({ x: UIState.dragCurrent.x, y: UIState.dragCurrent.y, time: performance.now() });
  if (UIState.dragHistory.length > 240) UIState.dragHistory.splice(1, 1);

  let dx = UIState.dragStart.x - UIState.dragCurrent.x;
  let dy = UIState.dragStart.y - UIState.dragCurrent.y;
  let dist = Math.hypot(dx, dy);
  AudioSys.updateDrag(dist, BaseConfig.MAX_DRAG_DISTANCE);
});

// (The stash slot has no button any more: cards move in and out of it on the table setup screen. See STASH ABILITIES.)

const banBtn = document.getElementById("ban-btn");
let isBanLongPress = false;

if (banBtn) {
  banBtn.addEventListener("click", (e) => {
    if (document.querySelector(".mod-card.expanded")) return;
    if (isBanLongPress) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (getTakeBanBlocked().ban) return; // (see TAKE AND BAN)

    const currentBanCost = DerivedState.getBanCost();
    const modDef = CardLibrary.find((m) => m.id === CardState.proposedCard.id);
    // Once a shot has been taken on a table still in play, ask first: the ban puts the table back to its start
    if (isTableInPlay() && RuleState.hasTakenFirstShotThisStage) {
      showBanConfirm(() => performBan(modDef, currentBanCost));
      return;
    }
    performBan(modDef, currentBanCost);
  });
  const performBan = (modDef, currentBanCost) => {
    // (checked again: the table may have changed while "Are you sure?" was open)
    if (!CardState.proposedCard || CardState.proposedCard.id !== modDef.id || getTakeBanBlocked().ban) return;
    const resetsTable = isTableInPlay();
    {
      RuleState.blueCurrency -= currentBanCost;
      RuleState.bannedCards.push(modDef.id);
      PlayLog.event("ban", modDef.id + "@$" + currentBanCost);
      CardState.proposedCard.isBanned = true;

      if (modDef.onBan) {
        modDef.onBan(CardState.proposedCard);
      }

      if (modDef.id === "investment_mod") {
        let val = CardState.proposedCard.investmentValue || 2;
        addCash(val);
        addNotification(`Gained $${val} from card removal`, "money");
      }

      if (resetsTable) {
        // A ban on a table still in play puts it back to its starting point
        resetStage({ fromBan: true });
      } else {
        // The table is already won (or not dealt yet): just ban, nothing on the table changes
        let oldWidth = WIDTH;
        let oldHeight = HEIGHT;
        let currentSnapshot = createTableSnapshot(PhysicsState.balls);
        applyCardEffects();
        buildTableGeometry();
        // ...except when the ban changed the table's size (banning "Larger table"): balls and scorch marks keep their
        // relative spots, the same as a re-deal does (see redealAfterBan)
        if (WIDTH !== oldWidth || HEIGHT !== oldHeight) {
          let sx = WIDTH / oldWidth;
          let sy = HEIGHT / oldHeight;
          currentSnapshot.forEach((c) => {
            c.x *= sx;
            c.y *= sy;
          });
          UIState.scorchNodes.forEach((n) => {
            n.x *= sx;
            n.y *= sy;
          });
        }
        instantiateTable(currentSnapshot, true);
      }
      dropCallShotPromptIfGone(); // (a ban of the "Call your shots" hazard takes its prompt with it)
      saveProgress();
      saveWonTableDecision(); // (on a won table: kept after a reload, see saveWonTableDecision)
      renderUI();
      AudioSys.buttonPress();
      if (UIState.pendingProgressionCallback) {
        document.getElementById("decision-warning").style.display = "none";
        const cb = UIState.pendingProgressionCallback;
        UIState.pendingProgressionCallback = null;
        cb();
      }
    }
  };
}

const lockBtn = document.getElementById("lock-btn");
let longPressTimer;
let isLongPress = false;

lockBtn.addEventListener("pointerdown", (e) => {
  if (document.querySelector(".mod-card.expanded")) return;
  if (!DerivedState.canInteractWithProposed()) return;

  isLongPress = false;
  if (!DEV_HOOKS_ENABLED) return;
  longPressTimer = setTimeout(() => {
    isLongPress = true;
    openCardMenu("dev");
  }, 1000);
});

const cancelLongPress = () => {
  clearTimeout(longPressTimer);
};

lockBtn.addEventListener("pointerup", cancelLongPress);
lockBtn.addEventListener("pointerleave", cancelLongPress);
lockBtn.addEventListener("pointercancel", cancelLongPress);

lockBtn.addEventListener("click", (e) => {
  if (document.querySelector(".mod-card.expanded")) return;
  if (isLongPress) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (getTakeBanBlocked().take) return; // (see TAKE AND BAN: this includes affording the "pay to take" hazard's price)

  if (DerivedState.isHazardActive("paid_keeps")) {
    RuleState.blueCurrency -= DerivedState.getKeepCost();
  }

  CardState.proposedCard.isKept = true;

  saveProgress();
  saveWonTableDecision(); // (on a won table: kept after a reload, see saveWonTableDecision)
  renderUI();
  AudioSys.buttonPress();

  if (UIState.pendingProgressionCallback) {
    document.getElementById("decision-warning").style.display = "none";
    const cb = UIState.pendingProgressionCallback;
    UIState.pendingProgressionCallback = null;
    cb();
  }
});

const newModSlotEl = document.getElementById("new-mod-slot");

let winLongPressTimer;

const cancelWinLongPress = () => {
  clearTimeout(winLongPressTimer);
};

if (newModSlotEl) {
  newModSlotEl.addEventListener("pointerdown", () => {
    if (!DEV_HOOKS_ENABLED) return;
    winLongPressTimer = setTimeout(() => {
      debugForceWin();
    }, 1000);
  });

  newModSlotEl.addEventListener("pointerup", cancelWinLongPress);
  newModSlotEl.addEventListener("pointerleave", cancelWinLongPress);
  newModSlotEl.addEventListener("pointercancel", cancelWinLongPress);
}

// Steps physics at a fixed 60 updates per second whatever the screen's
// refresh rate. Matter 0.19's Runner advances at least one 60Hz step every
// animation frame, so on 120Hz screens the whole game ran at ~2x speed.
const PHYSICS_STEP_MS = 1000 / 60;
const PHYSICS_MAX_STEPS_PER_FRAME = 4;
const PHYSICS_MAX_FRAME_MS = 250;
const PHYSICS_STEP_TOLERANCE_MS = 1.5;

function startFixedStepPhysics() {
  let accumulator = 0;
  let lastTime = null;

  const tick = (time) => {
    if (lastTime === null) lastTime = time;
    let frameTime = Math.min(Math.max(0, time - lastTime), PHYSICS_MAX_FRAME_MS);
    lastTime = time;

    // Treat ordinary 60Hz frame jitter as exactly one step
    if (Math.abs(frameTime - PHYSICS_STEP_MS) < 1) frameTime = PHYSICS_STEP_MS;

    // Holding the table during a won table's playout fast-forwards it: more steps per frame, same step size
    let speed = isFastForwardActive() ? BaseConfig.POST_WIN_FAST_FORWARD : 1;
    if (speed > 1) PlayLog.tableFlag("ff");
    accumulator += frameTime * speed;

    let steps = 0;
    while (
      accumulator >= PHYSICS_STEP_MS - PHYSICS_STEP_TOLERANCE_MS &&
      steps < PHYSICS_MAX_STEPS_PER_FRAME * speed
    ) {
      accumulator -= PHYSICS_STEP_MS;
      steps++;
      try {
        Engine.update(engine, PHYSICS_STEP_MS);
      } catch (err) {
        noteLoopError("physics", err); // (see THE LOOPS KEEP GOING)
        break;
      }
    }

    // If the device can't keep up, drop the backlog instead of spiraling
    if (accumulator > PHYSICS_STEP_MS) accumulator = 0;

    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);
}

// ---- On load: a saved run may hold cards the game no longer has (retired cards, see RETIRED_CARDS), or a New Card
// marked by the old Stash button (see moveStashedNewCardToStash). Cards the game no longer knows are removed, since
// they'd show as blank cards taking a hand slot; a marked New Card finishes moving into the stash slot (or, if the slot
// is taken, is simply left undecided).
function tidyLoadedCards() {
  const known = (m) => !!m && CardLibrary.some((d) => d.id === m.id);
  let removed = [];
  const keepKnown = (list) =>
    list.filter((m) => {
      if (known(m)) return true;
      if (m) removed.push(m.id);
      return false;
    });
  CardState.activeCards = keepKnown(CardState.activeCards);
  CardState.pendingCards = keepKnown(CardState.pendingCards);
  // The shop's cards, one per color (see THE SHOP's layout). A shop saved before that sold two cards of any colors:
  // each goes to its own color's pocket, and the other colors show "Sold out" for that visit.
  let shopCards = Array.isArray(CardState.shopMods) ? CardState.shopMods : [];
  let byColor = SHOP_CARD_CATEGORIES.map(() => null);
  shopCards.forEach((m, k) => {
    if (!known(m)) return;
    let def = CardLibrary.find((d) => d.id === m.id);
    let slot = shopCards.length === SHOP_CARD_CATEGORIES.length ? k : SHOP_CARD_CATEGORIES.indexOf(def.category);
    if (slot >= 0 && !byColor[slot]) byColor[slot] = m;
  });
  CardState.shopMods = byColor;
  if (CardState.heldCard && !known(CardState.heldCard)) {
    removed.push(CardState.heldCard.id);
    CardState.heldCard = null;
  }
  if (CardState.proposedCard && !known(CardState.proposedCard)) {
    removed.push(CardState.proposedCard.id);
    CardState.proposedCard = null;
  }
  if (CardState.proposedCard && CardState.proposedCard.isStashed) {
    if (!CardState.heldCard) {
      moveStashedNewCardToStash();
      CardState.proposedCard = null;
    } else {
      delete CardState.proposedCard.isStashed;
    }
  }
  if (removed.length) {
    let names = [...new Set(removed)].map((id) => (RETIRED_CARDS[id] ? `"${RETIRED_CARDS[id][0]}"` : id));
    addNotification(`No longer in the game, removed from your cards: ${names.join(", ")}`);
    PlayLog.event("retired_removed", removed.join("+"));
  }
}
tidyLoadedCards();

// Opening the game: straight back into the run in progress, if there is one; otherwise the main menu (see THE MAIN MENU)
if (hasRunInProgress()) generateStage();
else openMainMenu();
startFixedStepPhysics();
draw();

const unlockAudio = () => {
  if (AudioSys.ctx.state === "suspended") {
    AudioSys.ctx.resume().then(() => {
      if (
        AudioSys.nextTrack &&
        AudioSys.nextTrack.buffer &&
        !AudioSys.nextTrack.source
      ) {
        AudioSys.crossfade();
      }
    });
  }

  ["pointerdown", "touchstart", "touchend", "click"].forEach((evt) => {
    document.removeEventListener(evt, unlockAudio);
  });
};

["pointerdown", "touchstart", "touchend", "click"].forEach((evt) => {
  document.addEventListener(evt, unlockAudio, { once: true });
});

// Leaving the game (tab hidden, app closed): keep the play log, a won table's playout so far, and the run's play time
// (see RUN TIME), which otherwise only saves with the table, so time played since the last save isn't lost
function rememberLeaveTime() {
  PlayLog.save();
  if (UIState.isPostWinPlayout) savePendingWin(); // keeps the cash earned so far in the playout
  try {
    if (SaveStore.data) SaveStore.set("billiards_play_time", Math.round(getRunPlayMs()).toString());
  } catch (err) {}
}
window.addEventListener("pagehide", rememberLeaveTime);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") rememberLeaveTime();
});

document.addEventListener("visibilitychange", () => {
  // (an aim in progress is dropped when the game is hidden)
  if (document.hidden && UIState.isDragging) {
    AudioSys.stopDrag();
    UIState.isDragging = false;
    UIState.isPointerDown = false;
  }
});

const decisionContinueBtn = document.getElementById("decision-continue-btn");
if (decisionContinueBtn) {
  decisionContinueBtn.addEventListener("click", () => {
    if (UIState.pendingProgressionCallback) {
      document.getElementById("decision-warning").style.display = "none";
      AudioSys.buttonPress();
      markPendingWinSkipped(); // (kept after a reload, see saveWonTableDecision)
      const cb = UIState.pendingProgressionCallback;
      UIState.pendingProgressionCallback = null;
      cb();
    }
  });
}
