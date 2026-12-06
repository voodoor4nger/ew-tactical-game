# EW Tactical Prototype

A browser prototype of an electronic-warfare tactical game. You command EW teams
supporting a battalion attack on a procedurally generated 15 x 15 km terrain: buy
kit within a budget, place teams behind the forward line of own troops, then
operate their receivers in real time to find enemy signals among background
clutter, take lines of bearing, cue other teams, and turn the bearings into
geolocation fixes before the attack reaches them.

**Play it:** https://voodoor4nger.github.io/ew-tactical-game/

The radio propagation is physically grounded: line of sight, terrain diffraction,
foliage loss, external noise and a full link budget for every signal.

Every enemy system, every piece of kit and the operation are fictional; names and
parameters were made up for the game.

It is a prototype: correct physics, a clean architecture and a working game loop
come before polish.

## Run it

Needs Node 22.12 or newer (developed on Node 25, where Vitest prints an engine
warning but runs).

```
npm install
npm run dev        # http://localhost:5173
npm test           # unit and acceptance tests (Vitest)
npm run build      # typecheck, then production build into dist/
npm run preview    # serve the production build
```

There is no backend and no network call at run time: the app only fetches its own
JSON from `public/data/`.

Every push to `main` builds the game and publishes it to GitHub Pages
(`.github/workflows/deploy.yml`). Work on a branch to try something without changing
the live site.

## Playing a mission

**Tutorial.** On a first visit a guided tour dims the screen, highlights one thing at
a time and says what it is for. It comes in three parts, each the first time its
moment arrives: planning (objectives, points, choosing units, the map, the planning
tools, the brief, *Start mission*), the running mission (clock, controlling teams,
the spectrum, tagged signals, cueing, what the enemy has on each team) and the first
tagged signal (the *Watch* and *Jam* buttons, from bearings to a fix). The clock is
paused while a part shows. *Next* / *Back*, the arrow keys and Enter step through
it, Esc closes the part, *Skip the tutorial* switches it off. It is remembered per
browser; *Menu*, *Tutorial* shows it again, and `?tutorial=off` in the address
keeps it away.

**Brief.** The mission opens with the brief. Its first tab has your tasks, the
situation, a five-step outline of a mission and your force; *Rules of this mission*
has the detail (jamming, the supported operation, enemy direction finding); *Threat
cards* describes each enemy system in general terms (band, signal type, bandwidth,
behaviour, equipment, how to find it, priority) and never gives a frequency or a
position. *Brief* and *Threat cards* in the top bar reopen them at any time.

**The screen.** The sidebar shows what the phase needs: while planning, the
objectives, the kit and budget, the team list, *Check a site* and the map legend;
during the mission, the objectives, *Teams and tasks* and *Signals*. The top bar has
the one step forward (*Start mission*, later *End mission*), the clock with
*Pause* / *1x* / *2x* / *4x* while the mission runs, *Brief*, *Threat cards*, and a
*Menu* with *Missions*, *Sandbox*, *Tutorial* and *Restart from planning*. Ending or
restarting a running mission asks first.

**The operation.** The default scenario is a battalion attack north across the
river. The blue line is the forward line of own troops (FLOT); it holds until
H+5 min and then advances with the battalion marker along the axis of advance,
across the dashed phase lines, to the objective. Teams can only be placed, and
later moved, on the friendly side of the FLOT. A fix supports the attack when you
report it before the FLOT comes within 1.5 km of that emitter; later fixes score
less. Enemy positions the battalion overruns go off the air.

**Plan.** Buy teams from the kit list (130 points, at most five teams in the default mission) by choosing a
receiver and clicking the map; add a mast (+6 m antenna height) per team in the Plan
section. There is no clock. The **Check a site** section under the team list has the
planning aids for the selected team: *Line of sight* shows what its site can see, and
*Coverage* colours every cell by how strongly the team would hear the enemy system
chosen under *Coverage against* (the white line is where it just detects it).

| Kit | Role | Sees at once | Bearings | Cost |
|---|---|---|---|---|
| `SWEEP-W` | wideband search receiver | 40 MHz, sweeps 2000 MHz/s | none | 20 |
| `SENTRY-D` | directional receiver, 10 dBi | 10 MHz, sweeps 200 MHz/s | manual: turn the antenna to the peak | 15 |
| `VECTOR-DF` | interferometer direction finder | 5 MHz, sweeps 100 MHz/s | instantaneous, 2 degrees at best | 35 |
| `HAMMER-J` | noise jammer, 100 W, all-round antenna, 20 to 1500 MHz | 5 MHz | none | 30 |
| `LANCE-J` | noise jammer, 50 W into a 9 dBi, 60 degree beam, 100 to 1500 MHz | 5 MHz | none | 25 |
| `KITE-EW` | drone with an EW pod, 100 to 1500 MHz, 5 W jammer | 10 MHz, sweeps 200 MHz/s | instantaneous, 4 degrees at best | 45 |
| `MAST-KIT` | mast extension | | | 10 |

**Execute.** *Start mission* runs the clock (pause, 1x, 2x, 4x; 20 minutes). The
spectrum dock under the map is the receiver of the selected team:

- Tune by typing a centre frequency, dragging the trace, or the mouse wheel; choose
  span and resolution bandwidth. A span wider than what the receiver sees at once
  is swept, so a short burst can be missed.
- The waterfall shows 30 seconds of history. A fixed-frequency signal is a vertical
  line; a hopping net is scattered dots while a burst lasts.
- Click a peak for a marker, then *Tag signal* to make it a track (tick *Hopper*
  to track the whole displayed band). In the Signals list give each track an
  identity: a threat type, friendly, neutral or unknown.
- With a DF-capable team, select a track and *Take bearing*. The signal must be
  inside the receiver's instantaneous bandwidth and on the air. With the manual
  `SENTRY-D`, turn the antenna until the signal is strongest first.
- A hopping net: when its dots show on the waterfall, tick *Hopper* and tag the
  band (the dots may be up to 30 seconds old; a marker on one of a net's own dots
  picks that net when two are up). Its bursts last a few seconds, so do not chase
  them by hand: select the track and press the DF teams' buttons on its *Watch*
  line. Each parks its DF set on the part of the band where the net has most
  channels and takes a bearing on every burst, coarser than on a steady signal.
- Bearings from at least two places within 60 seconds give the track a fix with a
  95 % error ellipse. A shallow crossing angle is flagged. *Nominate fix* reports
  it for scoring.
- Bearings stay on the map for a time to live (30 s by default; *Bearings stay* in
  the Signals section offers 15 s to 5 min), fading as they age. Only each team's
  newest bearing on a track carries the uncertainty wedge and a label; older ones
  are thin rays. This is display only: the fix still uses the last 60 seconds.

The other teams work on tasks (Teams section): scan a band and flag signals, watch a
track and take a bearing whenever it transmits, or move to a new site (4 km/h, then
three minutes to set up). The selected signal's row under Signals has a *Watch* and a
*Jam* line with one button per team that can do it: press to put the team on that
signal, press again to take it off. *Move* on a team's row, then a click on the map,
sends it there; the prompt appears on the map and Esc cancels. 

Putting a team on a signal is a **cue**. For the team you are operating it costs
nothing. For any other team it is a radio call from the team you are operating: the
cued team starts at once, and the calling team has transmitted, so every enemy DF
site that hears the call takes a bearing on it. *Cue all other DF teams* does it for
every DF team in one call. With no team selected there is nobody to call from.
Taking a team off a signal, scanning and moving are not cues. Getting three teams
onto a voice burst of a few seconds is the core skill; who makes the calls, and how
often, decides who the enemy finds.

**Jamming.** The brief lists the tasks: *locate* targets (report a fix), and targets
to *degrade* or *disrupt*, which is done with a jammer team. Tag the target's signal,
select the track and press the jammer's *spot* or *barrage* button on its *Jam* line: *spot* puts all
its power into 1 MHz around the track, *barrage* spreads it over 20 MHz (for
hoppers, at 13 dB less power density). What counts is the jamming power that
arrives at the target station compared with the signal that station is listening
to, so the jammer needs a good path to where the target is: find it first, check
its line of sight, turn a `LANCE-J` towards it. The Objectives section shows the effect
right now (none, link degraded, link disrupted) and the time earned; an objective
is met when the effect has been held for its total time. Jamming has a price: the
jammer is on the air all the time, so the enemy's direction finders fix it within
a minute or two (see below), and
while it radiates, your own receivers in reach hear the jamming on that frequency,
so bearings on the jammed signal get worse or stop.

**The drone (prototype).** `KITE-EW` is a small unmanned aircraft with an EW pod: a
receiver, a DF array and a 5 W jammer. It launches from where you place it and flies
150 m above the ground, so terrain that hides a target from a hilltop team often does
not hide it from the drone, and a few watts from close in and above do what 100 W
cannot from behind a ridge. It flies anywhere on the map at 95 km/h, across the FLOT,
and it works all the way: flying is not a task, so the drone keeps scanning, watching
a track or jamming while it is in the air, and its spectrum display stays live.

Two buttons on its row in the Teams list steer it. *Fly to* (one click on the map) sends
it there, where it holds. *Racetrack* (two clicks: the two ends) puts it on a
racetrack between them, with 150 m turns round each end; the track follows the pointer
while you draw it, Esc cancels, the same spot twice gives a circular orbit, and ends
drawn at the map edge are moved in. The drone joins at the nearest point of the track
and flies it lap after lap until you give another order or its endurance runs out.

A drone on *Watch* takes a bearing every 5 s from wherever it is, about 130 m apart.
That lets one drone fix an emitter alone (a running fix), if it flies ACROSS the line
to the emitter: bearings taken while flying straight at it are parallel and give
nothing, and the game shows no fix until they clearly cross. A racetrack also keeps a
jamming drone alive: the enemy fires at where its bearings of the last minutes put it,
and on a long racetrack it is usually somewhere else by then. The price: it does not
cover the VHF band of the hopping nets, its bearings are coarser, it has 12 minutes
of endurance from the start of the mission and then lands for good, and up there
every enemy DF site hears whatever it transmits. A drone that is hit is shot down
(a lost team), but a drone that flies on when the warning comes is not there any
more when the fire arrives.

**Enemy direction finding.** The enemy has DF sites of its own on the high ground.
A team that only listens cannot be found. Every transmission can: each cue (see
above: it is the calling team that transmits, not the cued one) and each
fix report is a short burst on the team's radio, and every enemy site that hears it
takes a bearing on the sender; a jammer gives them a bearing every 10 seconds. The
enemy combines the bearings of the last five minutes into a fix, with the same
estimator you use. When that fix is tighter than about 400 m it acts: fire arrives
five minutes later and hits a team still within 250 m of where the enemy thinks it
is (the team is forced to relocate), otherwise it lands wide and the log says by
how much. The Teams panel shows what the enemy has on each team: *not heard*,
*heard by n DF sites*, *enemy fix ±x m*, then a countdown. What helps: terrain
between the team and the DF sites, few transmissions, moving (it shakes the
bearings off; a prompt move of 300 m dodges the fire), and cutting a DF site off.
Each site reports over one of the datalinks, so it is out of the picture while that
link is disrupted by your jamming and for good once its station is overrun.

**Debrief.** At the end (or with *End mission*, which asks first) the debrief lists every target: the
fix, its miss distance, the ellipse, whether the truth was inside, the time of the
first bearing, the deadline and the points, then the jamming objectives (effect
time held, points), misidentifications, exposure
events and the mission log. The map shows the true positions with every bearing and
ellipse of the mission.

**Sandbox.** While planning, *Menu*, *Sandbox* opens the scenario editor and the world-building tools (the terrain generator, the threat profile figures and the shadowing switch, the seed and grid in the status bar): show the ground
truth, add, move, delete and edit enemy and clutter emitters (frequency, power,
schedule, hop channels), and save or load the scenario as a JSON file. In the
sandbox emitters also appear as soon as a team's probability of detection passes
0.5, with the link inspector of the first prototype: click an emitter to see every
term of its link budget and the path profile.

## Physics

All of it lives in `src/rf/` as pure functions with no DOM, rendering or worker
dependencies, so the same code runs on the main thread, in the worker and in the
tests. Units are dBm, dBi, dB, MHz and metres, and every numeric name carries its
unit.

| Term | Model | Source | File |
|---|---|---|---|
| Free-space loss | `20 log10(d_km) + 20 log10(f_MHz) + 32.44` | ITU-R P.525 | `fspl.ts` |
| Path profile | Terrain sampled bilinearly at no more than one cell spacing, antenna heights added at both ends | | `profile.ts` |
| Earth curvature | `bulge = d1 * d2 / (2 k R)`, k = 4/3, R = 6371 km | Effective Earth radius, ITU-R P.834 | `profile.ts` |
| Fresnel clearance | `r1 = 17.32 sqrt(d1_km d2_km / (f_GHz d_km))`; minimum of clearance / r1 along the path; below 0.6 is obstructed | First Fresnel zone, as used in ITU-R P.526 | `fresnel.ts` |
| Knife-edge loss | `v = h sqrt(2 (d1 + d2) / (lambda d1 d2))`, `J(v) = 6.9 + 20 log10(sqrt((v - 0.1)^2 + 1) + v - 0.1)` for v > -0.78, else 0 | ITU-R P.526 | `diffraction.ts` |
| Multiple edges | Deygout: the edge with the largest v is the main edge, then one edge on each sub-path, at most three, losses summed | Deygout (1966), IEEE Trans. Antennas Propag. AP-14 | `diffraction.ts` |
| Foliage | `A = A_max (1 - exp(-d_veg gamma / A_max))` | Exponential form of ITU-R P.833 | `vegetation.ts` |
| Shadowing | Log-normal, sigma 6 dB, deterministic per link | | `shadowing.ts` |
| Antennas | Omni (constant gain); directional cosine-power azimuth pattern | | `antenna.ts` |
| Noise floor | `-174 + 10 log10(BW_Hz) + NF` | Thermal noise kTB at 290 K | `linkBudget.ts` |
| Link budget | `Pr = Pt + Gt + Gr - FSPL - L_diff - L_veg - L_shadow - L_misc`, `SNR = Pr - N` | | `linkBudget.ts` |
| Detection | `Pd = 1 / (1 + exp(-(SNR - SNR_req) / 1.5))` | Game model | `linkBudget.ts` |

`computeLink(tx, rx, freqMhz, terrain, opts)` returns every term separately
(`LinkResult` in `src/data/types.ts`), which is what the link inspector displays.

The vegetation table in `public/data/vegetation.json` is **game-tuned, not
authoritative**: only the shape of the model follows P.833.

### Mission models

| Model | What it does | File |
|---|---|---|
| External noise | Man-made noise, ITU-R P.372: `Fa = 67.2 - 27.7 log10(f_MHz)` (rural) or `53.6 - 28.6 log10(f_MHz)` (quiet rural), floored at 0 dB; system noise factor `F = fa + fr - 1`; floor `-174 + 10 log10(BW) + 10 log10(F)` | `src/rf/noise.ts` |
| Emitter behaviour | Seeded transmit schedules (voice bursts of 2 to 10 s with gaps of 20 to 120 s; datalink with a 1 to 3 s gap every 60 to 180 s; continuous), hop sets of 50 channels on a 25 kHz raster with a 10 ms dwell, scripted movement, relocation after a tight fix | `src/sim/emitters.ts` |
| Spectrum display | Power per bin for each 50 ms tick: noise floor in the RBW with a seeded fluctuation; a signal adds `Pr + 10 log10(min(1, RBW / BW))` for the share of the tick it was on the air; powers add linearly; a hopper paints only the dwells that happened while the receiver was looking | `src/spectrum/computeSpectrum.ts` |
| Sweep | A span wider than the instantaneous bandwidth is covered segment by segment at the sweep rate; probability of intercept follows from that, it is not scripted | `src/spectrum/receiver.ts` |
| Jamming | Noise jammer, power spread evenly over its bandwidth. Power into a target channel: `J = Pr + 10 log10(overlap / B_jam)` with `Pr` from `computeLink` (jammer to target station, the target's own antenna and height). `JNR = J - N` (N: kTB, 8 dB noise figure, external noise); `SINR = SNR_link - 10 log10(1 + 10^(JNR/10))`; several jammers add linearly. Degraded when the SINR is below the SNR the link needs (10 dB), disrupted when 10 dB further down. A hopper suffers only on the channels inside the jamming band. The same sum lowers the SNR of own DF sets and paints the jamming into own spectra | `src/rf/jamming.ts`, `src/game/missionSim.ts` |
| Enemy DF | Each active site computes `computeLink` from the transmitting team (5 W VHF set at 3 m for cues and reports; the jammer's own antenna and power for jamming) to its 10 m antenna and takes a bearing when the SNR reaches 8 dB: `sigma = max(6, 60 / sqrt(SNR))` degrees plus a site bias from N(0, 1.5 degrees), doubled on a path that is not clear. The fix is `solveFix` on the bearings of the last 300 s, combined per site with the bias as allowance. Acts at CEP50 <= 400 m; fire after 300 s; hit within 250 m | `src/game/enemyDf.ts`, `src/game/missionSim.ts` |
| Bearing error | Random part `sigma = max(sigma_min, k / sqrt(SNR))`; a fixed site bias per team and emitter from N(0, 3 degrees), doubled on a path that is not clear. The DF set gates on the signal: the signal must reach the kit's required SNR while it is there, and the SNR in the formula is the energy over the 0.5 s window (link SNR less the share of the window the signal was in the receiver's bandwidth: a short burst, or the hop dwells that land outside), which may be up to 12 dB below the required SNR | `src/df/bearing.ts` |
| Fix | Iterative weighted least squares in local metres, weights `1 / sigma^2`; covariance `(J^T W J)^-1`; 95 % ellipse (chi-square 5.991), CEP50 by `0.59 (sigma_a + sigma_b)`; GDOP and crossing angle. A running fix (all bearings from one moving team) is given only if a crossing explains the bearings better than one common direction by a chi-square difference of 9 (three sigma) | `src/df/fix.ts`, `src/df/gdop.ts` |
| Drone flight | Constant 26.25 m/s. Racetrack: two legs 150 m either side of the line between its ends, half circles of 150 m round the ends (a 25 degree bank); position by distance flown along it. Map marker and links refreshed every 0.5 s. Site bias of its bearings drawn per 150 m square, so bearings from different places have independent bias | `src/game/flight.ts`, `src/game/missionSim.ts` |
| Scoring | `priority x accuracy x time` per target: accuracy 0 when the truth is outside the 95 % ellipse, 1 inside a tight ellipse, scaled down for larger ones; time 1 by the support deadline, less after; penalties for enemy signals called friendly or neutral, forced relocations and lost teams | `src/game/scoring.ts` |
| Operation | Keyframed FLOT, friendly side test, unit position on the axis, support deadline per emitter | `src/game/operation.ts` |

Everything random in a mission derives from the scenario seed through stateless
hashes of (seed, stream, index), so the same seed and the same player inputs give
the same mission.

### Where the spec left room

| Question | What this prototype does |
|---|---|
| Coordinates | Local metres, origin at the north-west corner, +x east, +y south, raster samples at cell centres. Bearings are degrees clockwise from north. |
| Threat frequency | Each threat type has a nominal frequency for links and coverage: 59, 350 and 1300 MHz. |
| Distances | Free-space loss uses the 3-D distance between the antenna tips (at least 1 m); Fresnel and diffraction geometry use ground distance. |
| `losClear` | True when the minimum Fresnel ratio is at least 0.6. `geometricLos` (ratio above 0) is reported as well. The viewshed uses geometric line of sight, with the same k = 4/3 bulge. |
| Deygout | Main edge plus one edge per side. Secondary edges count only when the main edge does and their own v exceeds -0.78. Plain sum, no correction terms. |
| Vegetation distance | Path length over light woodland or dense forest where the ray is less than the 15 m canopy height above ground. Stretches where the ray is below ground count too, as a crude stand-in for trees on the obstructing crest. |
| Both vegetation classes on one path | A two-stage cascade of the same exponential law, the class with the smaller A_max first. It reduces to the single-class formula, never decreases when vegetation is added and never exceeds the larger A_max. |
| Vegetation table lookup | The table value inside a band, linear in log f between bands, clamped outside. |
| Shadowing | A hash of the transmitter cell, the receiver cell and the octave band gives a standard normal deviate; it is the same in both directions. A signed loss. Off by default. |
| Directional pattern | Power pattern `cos^n` with n set by the half-power beamwidth (about 20 for 30 degrees), floored 20 dB below the peak for side and back lobes. |
| Noise bandwidth | The emitter's signal bandwidth. `L_misc` is 0 dB, set per scenario. |

## Known simplifications

**Mission game**

- **The drone is a prototype.** It is airborne from the start of the mission (no launch, no recovery, no return flight: it lands where its endurance runs out and its marker stays there), it flies at one speed and one height with instant turns onto a new course, a drone told to hold a point hovers there, its antenna pattern does not change in a turn, it cannot be seen or shot at except through the enemy's direction finders, and weather, wind and the control link back to its crew are not modelled.
- **Enemy DF is all-knowing about what it hears.** Every bearing a site takes is attributed to the right team, sites never confuse two transmitters, and moving discards the enemy's bearings at once. Against a drone on a racetrack the enemy still fuses all its bearings into one point, as if the drone stood still, and fires there. The enemy fires on a fix without confirming it, once per fix. Teams are found by their transmissions only: there is no visual or drone reconnaissance of a listening team.
- **You see the enemy's picture.** The Teams panel shows the enemy's fix error on each team and the time until fire arrives, which no real team would know.
- **Jamming targets the located station.** Jamming works on receivers, and a real receiver is silent. Here every target is a transceiver: the jamming is judged at the located emitter's own site, against a wanted signal given by the scenario as an SNR (`linkSnrDb`, 40 to 45 dB in "Ridgeline Watch") instead of a modelled far end of the link. The thresholds (degraded below the required SNR, disrupted 10 dB lower) are a game rule, not a modem model.
- **Jamming feedback is perfect.** The Objectives section shows the true effect on the target. A real jammer team gets no such report.
- **The enemy does not react to jamming** other than by finding the jammer: no frequency change, no power increase, no relocation.
- **The jammer's receiver is not blanked.** It hears its own transmission 20 dB below the transmit power instead of being switched off (no look-through timing).
- **Fixes can miss their own ellipse.** The ellipse comes from the linearised covariance at the estimated position. With large bearing errors on bent paths (site bias up to several degrees) the estimate can sit well short of the emitter, where the ellipse is smaller than it should be.
- **Site-bias allowance.** The kit reports only the random bearing error. The fix adds 3 degrees in quadrature per site (6 for a bearing the DF set reports as degraded) for the unknown site bias, and combines repeated bearings from one site into one, because repeats do not average the bias out. This is an addition to the spec.
- **Bearing quality is known.** The DF set reports whether a path is clear, which in reality it could only estimate.
- **Hoppers are tracked as a band.** A bearing on a hopper counts only the dwells that land inside the receiver's bandwidth; the link budget of a hopper uses the centre of its hop set. A DF set on a hopper is parked on the densest part of the true channel set, which a real operator would have to work out from what they see.
- **Display averaging.** The trace shows average power over a 50 ms tick, so a 10 ms hop dwell shows 7 dB below the signal's full power.
- **Scanning teams** flag a frequency after four consecutive looks and report hopping as one band entry, not per channel.
- **The operation is a schedule.** The FLOT and the unit follow keyframes; there is no ground combat, and the enemy only reacts through its direction finders, relocation and being overrun.
- **External noise** is the P.372 man-made curve evaluated at the link frequency and floored at 0 dB; it is the same everywhere on the map.
- **Balance.** The default scenario is tuned for seed 1337. With a 95-point force a scripted player that does not jam fixes five of six targets for 105 of the 190 locate points (the two jamming objectives add 50, and the budget of 130 leaves room for a jammer team); the forest-covered `KESTREL-7` far to the north-east is the one that usually gets away. The scenario counts an ellipse of up to 2 km^2 as tight (the built-in default is 1).

**Propagation**

- **No ground reflection.** There is no two-ray or surface-wave model, no ducting,
  no multipath fading. Low antennas over open ground get free-space loss plus
  whatever the knife edges add, which is optimistic at long range.
- **Noise.** With the scenario's rural noise environment a VHF receiver's floor is
  about 10 dB above its thermal floor; galactic and atmospheric noise are not
  modelled. Even so, with the spec's numbers `KESTREL-7` has ample margin wherever
  the path is not deep in terrain shadow.
- **Diffraction is knife edges only**, three at most, summed. On smooth or rounded
  ground the samples next to the main edge are usually picked as the secondary
  edges and add about 6 dB each, so the method tends to overestimate there.
- **A step at the onset of diffraction.** The secondary edges switch on only when
  the main edge's v passes -0.78, where its own loss is still near zero. Their
  combined loss (about 9 dB on flat ground) therefore appears at once, and shows as
  a hard contour on coverage maps. ITU-R P.526 smooths this with a weighting factor
  on the secondary edges; that is a natural next step.
- **Radial streaks on the heatmap** come from the choice of edges changing between
  neighbouring rays.
- **Vegetation** has one canopy height, does not raise the diffraction edges, and
  uses game-tuned numbers. Built-up areas and water propagate as open ground.
- **Shadowing is uncorrelated between neighbouring cells.** Real shadowing varies
  over tens to hundreds of metres. With it on, the Pd = 0.5 contour is drawn for
  the median (shadowing-free) SNR so that it stays a readable line.
- **Antennas** have an azimuth pattern only: no elevation pattern, no polarisation.
- **Detection in the sandbox** is a logistic curve in SNR at the type's nominal
  frequency, without the emitter's schedule or hopping.
- **Geometry** is a flat local grid with earth curvature applied to path profiles
  only. Terrain is 30 m cells, interpolated bilinearly. The airborne emitter is a
  120 m antenna above a fixed ground position.
- **Coarse coverage passes** paint each 4 x 4 or 2 x 2 block with the value of its
  top-left cell, so the preview is shifted by up to a cell and a half until it
  refines.
- **The scenario is tuned for seed 1337.** On other seeds the emitters are placed
  by the same rules (on land, inside dense forest, in a terrain-masked hollow) but
  the puzzle is not balanced, and the operation overlay (FLOT, axis of advance,
  phase lines, objective) keeps its scenario coordinates, so on a coast or lake map
  it can run across water.

## Missions

*Menu*, then **Missions**, in the top bar lists the missions. Each is played on its own
map and has its own address, so a mission can be shared as a link
(`?mission=coastal-raid`).

| Mission | Map | What is different |
|---|---|---|
| Ridgeline Watch | river valley, temperate | Battalion attack across a river. Six targets to locate, a command post datalink to disrupt, a drone link to degrade. The default, and the one to learn on |
| Coastal Raid | coast, temperate | Brigade attack from the hills to a port. The command post to disrupt sits on a hill with few clear paths to it (about one friendly site in twenty reaches it), and a team the enemy's direction finders hit is lost, not relocated |
| Highland Screen | highlands, boreal forest | A defence: the front does not move, nothing has a deadline, 15 minutes. Two drones over your own positions to degrade, four ground targets in forest and broken ground, two enemy DF sites |

A mission is a scenario file in the sandbox's save format (scenario plus clutter)
under `public/data/missions/`, listed in `missions/index.json`; the scenario's
`terrain` block names the landform and biome of its map. `tests/game-missions.test.ts`
keeps every listed mission playable: each target can be heard by a DF set from at
least 20 friendly sites that cross on it at 45 degrees or more, each jamming
objective can be met from some friendly sites but from fewer than half, and the
mission runs to its end.

## Scenario

`public/data/scenario.json` (schema version 2) holds "Ridgeline Watch": the
mission settings (budget, mission length, noise environment, the enemy's DF sites, scoring,
relocation chance, the drone's loiter path, the objectives), the supported operation (FLOT
keyframes, axis, phase lines, objective) and six enemy emitters of three fictional
types: two `KESTREL-7` hopping voice nets, three `MAGPIE-3` command-post datalinks
and one airborne `HERON-12` drone link. Each emitter's actual frequency or hop set
is drawn from the scenario seed inside its type's band. `clutter.json` adds
broadcast carriers, three friendly voice nets, UHF carriers and a cellular block.
`kit.json` and `threatCards.json` hold the kit and the cards.

Terrain is generated at start-up from the seed and scaled to 50 .. 600 m. The seed
also picks one of six landforms and, independently, one of four biomes:

| Landform | What it is |
|---|---|
| River valley | Hills, two ridgelines, a meandering river with lakes (the default seed 1337) |
| Highlands | Rugged ridges and glens, small lakes in the hollows |
| Coast | Open sea along one side, bays and headlands, ranges rising inland |
| Lake basin | One large lake with an irregular shore, ringed by hills |
| Plains and isolated hills | Gently rolling ground, ponds, a few hills and mesas that command long views |
| Escarpment | A plateau and a lowland divided by a winding scarp with ravines |

| Biome | Land cover |
|---|---|
| Temperate mixed | The reference mix: about a fifth forest, a fifth woodland |
| Boreal forest | Far more dense forest, few settlements |
| Open steppe | Very little forest, long open sight lines |
| Settled farmland | Less forest, about twice the built-up area |

With the sandbox on (*Menu*, *Sandbox*, while planning) the **Terrain** section of the
sidebar has the seed box plus *Landform* and *Biome* selectors ("From seed" by default)
to force either. The status bar always shows the kind of ground and the size of the
map; with the sandbox on also the seed and the grid. Land cover (open, light woodland, dense forest, water, built-up) is
derived from elevation, slope and noise. Enemy emitters are placed by rules (on
land, inside dense forest, in a terrain-masked hollow), so the scenario adapts to
another map, but it is balanced for the default one.

## Architecture

```
src/
  rf/        pure physics: fspl, profile, fresnel, diffraction, vegetation,
             shadowing, antenna, noise (P.372), jamming, linkBudget (computeLink)
  terrain/   generate, landforms (landform and biome of a seed), landcover,
             sample (bilinear), hillshade, noise, rng
  sim/       engine (clock, link cache), emitters (schedules, hopping, movement),
             clutter, mission, random (seeded hashes); worker, messages, handler,
             progressive, coverage, viewshed, client; detection, scenario
  spectrum/  noise, receiver, computeSpectrum, waterfall, tracks, spectrumPanel,
             signalList
  df/        bearing, fix, gdop, lobDisplay (time to live), lobView
  game/      missionSim (the headless mission), missionState, missionRuntime, kit,
             teams (ground teams and the drone), flight (drone flight plans and
             racetracks), tasks, enemyDf, exposure (the older meter, used when a
             scenario has no DF sites), operation, objectives, objectivesPanel,
             scoring, threatCards,
             missions (the mission list and each mission's map),
             missionScreens (missions, brief, cards, debrief), planPanel, teamPanel,
             timeControls
  editor/    sandbox, scenarioIO, draft
  render/    PixiJS: mapLayer, contours, overlays, operationLayer, lobLayer,
             flightLayer, sprites, emitterMarkers, camera, scene
  ui/        plain DOM: sidebar, statusBar, gameState (store), panels,
             phaseLayout (which sidebar sections each phase shows),
             tutorial and tutorialSteps (the first-visit tour and its text),
             linkInspector, profileChart, appContext
  data/      types (the shared contract), loaders, missionSchema, missionData
  main.ts    composition root
public/data/ threats, sensors, vegetation, scenario, clutter, kit, threatCards
tests/       Vitest
```

- **`computeLink` is the single source of truth for received power.** The spectrum
  display, bearings, detection, coverage and the link inspector all go through it.
- **The mission is a headless simulation** (`MissionSim`): clock, emitters, teams,
  tasks, cues, exposure, bearings, fixes and scoring, with no DOM. The app wraps it
  and feeds it time from the render loop; tests step it tick by tick. Sim time is
  always tick index times 50 ms.
- **Link budgets are cached** per team and emitter and recomputed only when either
  end changes (moving emitters at most every 500 ms).
- **Rasters are typed arrays**; the viewshed and coverage maps are computed in a Web
  Worker, time-sliced over three passes with generation-counter cancellation, behind
  a `CoverageBackend` interface that a GPU backend can replace.
- **State** lives in two stores with typed change events: `GameState` (teams,
  selection, overlays) and `MissionState` (phase, tracks, bearings, fixes).
- `window.__ew` is a read-only debug handle (state, terrain, camera, probes).

## Tests

`npm test` runs about 1,070 tests in under a minute. They cover the physics formulas
(the tests the first spec requires have titles starting with `[spec]`), external
noise, the spectrum levels, the sweep intercept rate against the analytic value over
1000 seeded trials, hop painting, the bearing error model, the fix estimator (truth
recovered within 1 m from perfect bearings, ellipse coverage near 95 %), scoring,
the operation geometry, jamming, the enemy's direction finding, the drone and its
racetracks, cueing, the playability of every shipped mission, the rules of the
sidebar layout and the tutorial, save and load round trips, and determinism.
`tests/acceptance-mission.test.ts` plays the default mission from start to debrief
with a scripted player that only uses the game's own controls and never reads the
ground truth. `tests/acceptance.test.ts` keeps the first prototype's sandbox puzzle
on a frozen copy of its scenario.

## Performance

Measured in Chrome on an Apple M4 Pro, 512 x 512 map: the coarse coverage pass
takes about 57 ms, the full coverage map about 0.9 s and a full viewshed about
0.2 s. One `computeLink` call costs a few microseconds.

## Next steps

- **WebGPU coverage.** A GPU backend behind `CoverageBackend` for instant full
  resolution maps and several sensors at once.
- **Better propagation.** The P.526 correction for the three-edge method or a
  Bullington construction, rounded obstacles, a two-ray ground reflection, external
  noise from ITU-R P.372, spatially correlated shadowing, clutter heights added to
  the terrain, antenna elevation patterns.
- **TDOA / FDOA geolocation** alongside bearings.
- **Smarter enemy.** Emission control, deception emitters, frequency changes when jammed, a manoeuvre that reacts to your fixes.
- **More missions and a campaign.** Two more missions ship now; a mission generator that lays one out on any seed, and teams that carry over from mission to mission, are the next steps.
- **Real terrain.** Import of real-world elevation and land-cover data.
