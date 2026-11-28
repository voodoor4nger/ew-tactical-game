/**
 * Shows the mission's lines of bearing on the map and keeps them in step with the
 * mission state: colour by team, label with track and time, fading with age,
 * emphasis for the selected track.
 */
import { formatMissionClock } from '../game/timeControls';
import type { MissionRuntime } from '../game/missionRuntime';
import { LobLayer, teamColor } from '../render/lobLayer';
import type { EllipseDrawSpec, LobDrawSpec } from '../render/lobLayer';
import type { AppContext } from '../ui/appContext';
import { LOB_FADE_S, lobOpacity } from './bearing';
import type { Lob } from './bearing';
import type { Fix } from './fix';

const CURRENT_FIX_COLOR = 0xffffff;
const NOMINATED_FIX_COLOR = 0xff8a3d;

/** Draw specification of a fix ellipse: the current fix dashed and white, a nomination solid and orange. */
export function ellipseDrawSpec(fix: Fix): EllipseDrawSpec {
  return {
    id: fix.id,
    xM: fix.xM,
    yM: fix.yM,
    semiMajorM: fix.semiMajorM,
    semiMinorM: fix.semiMinorM,
    orientationDeg: fix.orientationDeg,
    color: fix.nominated ? NOMINATED_FIX_COLOR : CURRENT_FIX_COLOR,
    opacity: fix.aged ? 0.45 : 1,
    label: fix.nominated ? `${fix.id} ${fix.trackId}${fix.aged ? ' aged' : ''}` : `${fix.trackId} fix`,
    dashed: !fix.nominated || fix.aged,
  };
}

/** Draw specification of one bearing at mission time `timeS`. */
export function lobDrawSpec(lob: Lob, timeS: number, selectedTrackId: string | null): LobDrawSpec {
  return {
    id: lob.id,
    originXM: lob.originXM,
    originYM: lob.originYM,
    bearingDeg: lob.bearingDeg,
    sigmaDeg: lob.sigmaDeg,
    color: teamColor(lob.teamId),
    opacity: lobOpacity(timeS - lob.timeS),
    // "~" marks a bearing the DF set reported as degraded (bent path).
    label: `${lob.trackId} ${formatMissionClock(lob.timeS)}${lob.quality === 'degraded' ? ' ~' : ''}`,
    highlighted: lob.trackId === selectedTrackId,
  };
}

export function addLobFeature(context: AppContext, runtime: MissionRuntime): LobLayer {
  const layer = new LobLayer(context.scene.overlays, context.camera);
  const render = (): void => {
    const timeS = runtime.engine.timeS;
    const selected = runtime.state.selectedTrackId;
    // A watching team adds a bearing every few seconds: draw the recent ones, and all of the selected track.
    // In the debrief the whole mission is on the map.
    const all = runtime.state.phase === 'debrief';
    const shown = runtime.state.lobs.filter((lob) => all || timeS - lob.timeS <= LOB_FADE_S || lob.trackId === selected);
    layer.setLobs(shown.map((lob) => lobDrawSpec(lob, timeS, selected)));
  };
  const renderFixes = (): void => {
    layer.setEllipses([...runtime.state.currentFixes, ...runtime.state.nominatedFixes].map(ellipseDrawSpec));
  };
  runtime.state.on('fixesChanged', renderFixes);
  renderFixes();
  runtime.state.on('lobsChanged', render);
  runtime.state.on('trackSelectionChanged', render);
  runtime.state.on('phaseChanged', render);
  // Ageing: once a second of mission time is plenty.
  runtime.engine.onTick((tickIndex) => {
    if (tickIndex % 20 === 0 && runtime.state.lobs.length > 0) render();
  });
  context.addDebugProbe('lobs', () => ({ drawn: layer.lobCount, ellipses: layer.ellipseCount, lobs: runtime.state.lobs }));
  render();
  return layer;
}
