import { describe, expect, it } from 'vitest';
import {
  RACETRACK_TURN_RADIUS_M,
  flightStep,
  flightText,
  nearestAlongM,
  racetrackLegM,
  racetrackLengthM,
  racetrackOnMap,
  racetrackOutline,
  racetrackPlan,
  racetrackPoint,
} from '../src/game/flight';
import type { FlightPlan, Racetrack } from '../src/game/flight';

const TRACK: Racetrack = { aXM: 2000, aYM: 3000, bXM: 4000, bYM: 3000, radiusM: 150 };
const SLANTED: Racetrack = { aXM: 2000, aYM: 3000, bXM: 3200, bYM: 4600, radiusM: 150 };

/** Distance from a point to the segment A-B. */
function distanceToAxisM(track: Racetrack, xM: number, yM: number): number {
  const legM = racetrackLegM(track);
  if (!(legM > 0)) return Math.hypot(xM - track.aXM, yM - track.aYM);
  const ux = (track.bXM - track.aXM) / legM;
  const uy = (track.bYM - track.aYM) / legM;
  const t = Math.min(legM, Math.max(0, (xM - track.aXM) * ux + (yM - track.aYM) * uy));
  return Math.hypot(xM - (track.aXM + ux * t), yM - (track.aYM + uy * t));
}

describe('racetrack geometry', () => {
  it('a lap is two legs and a full circle of turns', () => {
    expect(racetrackLegM(TRACK)).toBe(2000);
    expect(racetrackLengthM(TRACK)).toBeCloseTo(4000 + 2 * Math.PI * 150, 9);
  });

  it('every point of the track is one turn radius from the line between its ends', () => {
    for (const track of [TRACK, SLANTED]) {
      const lapM = racetrackLengthM(track);
      for (let i = 0; i < 400; i += 1) {
        const point = racetrackPoint(track, (lapM * i) / 400);
        expect(distanceToAxisM(track, point.xM, point.yM)).toBeCloseTo(track.radiusM, 6);
      }
    }
  });

  it('is continuous, closes on itself, and equal distances along it are equal distances flown', () => {
    for (const track of [TRACK, SLANTED]) {
      const lapM = racetrackLengthM(track);
      const stepM = 5;
      let previous = racetrackPoint(track, 0);
      for (let alongM = stepM; alongM <= lapM + stepM; alongM += stepM) {
        const point = racetrackPoint(track, alongM);
        const movedM = Math.hypot(point.xM - previous.xM, point.yM - previous.yM);
        // A chord of a 150 m circle is a hair shorter than its arc.
        expect(movedM).toBeLessThanOrEqual(stepM + 1e-9);
        expect(movedM).toBeGreaterThan(stepM * 0.999);
        previous = point;
      }
      const start = racetrackPoint(track, 0);
      const wrapped = racetrackPoint(track, lapM);
      expect(wrapped.xM).toBeCloseTo(start.xM, 6);
      expect(wrapped.yM).toBeCloseTo(start.yM, 6);
      const negative = racetrackPoint(track, -100);
      const same = racetrackPoint(track, lapM - 100);
      expect(negative.xM).toBeCloseTo(same.xM, 6);
      expect(negative.yM).toBeCloseTo(same.yM, 6);
    }
  });

  it('runs out along one side and back along the other', () => {
    const out = racetrackPoint(TRACK, 1000);
    const back = racetrackPoint(TRACK, 2000 + Math.PI * 150 + 1000);
    expect(out.xM).toBeCloseTo(3000, 9);
    expect(back.xM).toBeCloseTo(3000, 9);
    expect(Math.abs(out.yM - back.yM)).toBeCloseTo(300, 9);
    // The far end of the turn round B is beyond B.
    const farEnd = racetrackPoint(TRACK, 2000 + (Math.PI * 150) / 2);
    expect(farEnd.xM).toBeCloseTo(4150, 6);
    expect(farEnd.yM).toBeCloseTo(3000, 6);
  });

  it('two ends on the same spot make a circular orbit', () => {
    const orbit: Racetrack = { aXM: 5000, aYM: 5000, bXM: 5000, bYM: 5000, radiusM: 150 };
    expect(racetrackLengthM(orbit)).toBeCloseTo(2 * Math.PI * 150, 9);
    for (let i = 0; i < 60; i += 1) {
      const point = racetrackPoint(orbit, i * 17);
      expect(Math.hypot(point.xM - 5000, point.yM - 5000)).toBeCloseTo(150, 6);
    }
  });

  it('the outline is a closed polyline on the track', () => {
    const outline = racetrackOutline(SLANTED);
    expect(outline.length).toBeGreaterThan(100);
    expect(outline[outline.length - 1].xM).toBeCloseTo(outline[0].xM, 6);
    expect(outline[outline.length - 1].yM).toBeCloseTo(outline[0].yM, 6);
    for (const point of outline) expect(distanceToAxisM(SLANTED, point.xM, point.yM)).toBeCloseTo(150, 6);
  });

  it('finds the nearest point of the track', () => {
    // South of the middle of the track: the leg on that side, halfway along.
    const south = racetrackPoint(TRACK, nearestAlongM(TRACK, 3000, 9000));
    expect(south.xM).toBeCloseTo(3000, -1);
    expect(south.yM).toBeCloseTo(3150, 6);
    const north = racetrackPoint(TRACK, nearestAlongM(TRACK, 3000, 0));
    expect(north.yM).toBeCloseTo(2850, 6);
    // Beyond the B end: the tip of that turn.
    const east = racetrackPoint(TRACK, nearestAlongM(TRACK, 9000, 3000));
    expect(east.xM).toBeGreaterThan(4149);
  });
});

describe('a racetrack on the map', () => {
  it('keeps ends that leave room for the turns', () => {
    expect(racetrackOnMap({ xM: 2000, yM: 3000 }, { xM: 4000, yM: 3000 }, 12000, 12000)).toEqual({ ...TRACK, radiusM: RACETRACK_TURN_RADIUS_M });
  });

  it('moves ends in from the edge so the whole track is on the map', () => {
    const track = racetrackOnMap({ xM: 20, yM: 11990 }, { xM: 11999, yM: 5 }, 12000, 12000)!;
    for (const point of racetrackOutline(track)) {
      expect(point.xM).toBeGreaterThanOrEqual(0);
      expect(point.xM).toBeLessThanOrEqual(12000);
      expect(point.yM).toBeGreaterThanOrEqual(0);
      expect(point.yM).toBeLessThanOrEqual(12000);
    }
    expect(track.aXM).toBe(151);
    expect(track.bYM).toBe(151);
  });

  it('is refused on a map too small to turn on, and for points that are not numbers', () => {
    expect(racetrackOnMap({ xM: 10, yM: 10 }, { xM: 20, yM: 20 }, 250, 5000)).toBeNull();
    expect(racetrackOnMap({ xM: Number.NaN, yM: 10 }, { xM: 20, yM: 20 }, 5000, 5000)).toBeNull();
  });
});

describe('flying a plan', () => {
  it('a straight flight covers speed times time and ends at the point', () => {
    let plan: FlightPlan | null = { kind: 'goto', toXM: 1000, toYM: 0 };
    let position = { xM: 0, yM: 0 };
    let ticks = 0;
    while (plan !== null && ticks < 10_000) {
      const step = flightStep(plan, position.xM, position.yM, 26.25, 0.05);
      position = { xM: step.xM, yM: step.yM };
      plan = step.plan;
      ticks += 1;
      if (ticks === 100) expect(position.xM).toBeCloseTo(131.25, 9);
    }
    expect(position).toEqual({ xM: 1000, yM: 0 });
    expect(ticks).toBe(Math.ceil(1000 / (26.25 * 0.05)));
  });

  it('joins a racetrack at its nearest point, then flies lap after lap at its speed', () => {
    let plan = racetrackPlan(TRACK, 3000, 6000);
    expect(plan).toMatchObject({ kind: 'racetrack', alongM: null });
    let position = { xM: 3000, yM: 6000 };
    let joinedAtTick = -1;
    const speedMps = 26.25;
    const dtS = 0.05;
    const lapTicks = Math.round(racetrackLengthM(TRACK) / (speedMps * dtS));
    let maxStepM = 0;
    for (let tick = 0; tick < 2850 / (speedMps * dtS) + 2 * lapTicks + 10; tick += 1) {
      const step = flightStep(plan, position.xM, position.yM, speedMps, dtS);
      maxStepM = Math.max(maxStepM, Math.hypot(step.xM - position.xM, step.yM - position.yM));
      position = { xM: step.xM, yM: step.yM };
      expect(step.plan).not.toBeNull(); // a racetrack never ends by itself
      plan = step.plan!;
      if (joinedAtTick < 0 && plan.kind === 'racetrack' && plan.alongM !== null) {
        joinedAtTick = tick;
        // Straight north to the near leg: 2850 m.
        expect(position.yM).toBeCloseTo(3150, 6);
        expect(position.xM).toBeCloseTo(3000, -1);
      }
      if (joinedAtTick >= 0) expect(distanceToAxisM(TRACK, position.xM, position.yM)).toBeCloseTo(150, 6);
    }
    expect(joinedAtTick).toBe(Math.ceil(2850 / (speedMps * dtS)) - 1);
    // Never faster than its speed, turns included.
    expect(maxStepM).toBeLessThanOrEqual(speedMps * dtS + 1e-9);
    // One lap later it is back where it joined.
    const joined = racetrackPoint(TRACK, nearestAlongM(TRACK, 3000, 6000));
    let lapPlan: FlightPlan = { kind: 'racetrack', track: TRACK, joinAlongM: 0, alongM: nearestAlongM(TRACK, 3000, 6000) };
    let lapPosition = joined;
    for (let tick = 0; tick < lapTicks; tick += 1) {
      const step = flightStep(lapPlan, lapPosition.xM, lapPosition.yM, speedMps, dtS);
      lapPlan = step.plan!;
      lapPosition = { xM: step.xM, yM: step.yM };
    }
    expect(Math.hypot(lapPosition.xM - joined.xM, lapPosition.yM - joined.yM)).toBeLessThan(speedMps * dtS);
  });

  it('describes a flight for the team row', () => {
    expect(flightText(undefined)).toBe('holding');
    expect(flightText({ kind: 'goto', toXM: 1234.4, toYM: 99.6 })).toBe('flying to 1234, 100');
    expect(flightText(racetrackPlan(TRACK, 0, 0))).toBe('joining its racetrack (4.9 km a lap)');
    expect(flightText({ kind: 'racetrack', track: TRACK, joinAlongM: 0, alongM: 10 })).toBe('on its racetrack (4.9 km a lap)');
  });
});
