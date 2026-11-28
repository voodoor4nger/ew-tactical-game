/**
 * Shows the mission's lines of bearing on the map and keeps them in step with the
 * mission state: colour by team, label with track and time, fading with age,
 * emphasis for the selected track.
 */
import { formatMissionClock } from '../game/timeControls';
import type { MissionRuntime } from '../game/missionRuntime';
import { LobLayer, teamColor } from '../render/lobLayer';
import type { LobDrawSpec } from '../render/lobLayer';
import type { AppContext } from '../ui/appContext';
import { lobOpacity } from './bearing';
import type { Lob } from './bearing';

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
    label: `${lob.trackId} ${formatMissionClock(lob.timeS)}`,
    highlighted: lob.trackId === selectedTrackId,
  };
}

export function addLobFeature(context: AppContext, runtime: MissionRuntime): LobLayer {
  const layer = new LobLayer(context.scene.overlays, context.camera);
  const render = (): void => {
    const timeS = runtime.engine.timeS;
    const selected = runtime.state.selectedTrackId;
    layer.setLobs(runtime.state.lobs.map((lob) => lobDrawSpec(lob, timeS, selected)));
  };
  runtime.state.on('lobsChanged', render);
  runtime.state.on('trackSelectionChanged', render);
  // Ageing: once a second of mission time is plenty.
  runtime.engine.onTick((tickIndex) => {
    if (tickIndex % 20 === 0 && runtime.state.lobs.length > 0) render();
  });
  context.addDebugProbe('lobs', () => ({ drawn: layer.lobCount, ellipses: layer.ellipseCount, lobs: runtime.state.lobs }));
  render();
  return layer;
}
