/**
 * Shows the mission's lines of bearing on the map and keeps them in step with the
 * mission state: colour by team, fading over a time to live the player chooses and
 * then removed, label and wedge on each team's newest bearing of a track, emphasis
 * for the selected track.
 */
import { formatMissionClock } from '../game/timeControls';
import type { MissionRuntime } from '../game/missionRuntime';
import { LobLayer, teamColor } from '../render/lobLayer';
import type { EllipseDrawSpec, LobDrawSpec } from '../render/lobLayer';
import type { AppContext } from '../ui/appContext';
import type { Fix } from './fix';
import { FIX_WINDOW_S } from './fix';
import { DEFAULT_LOB_TTL_S, LOB_TTL_CHOICES_S, formatLobTtl, lobsToShow, normalizeLobTtlS } from './lobDisplay';
import type { ShownLob } from './lobDisplay';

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

/** Draw specification of one bearing chosen for the map. */
export function lobDrawSpec(shown: ShownLob, selectedTrackId: string | null): LobDrawSpec {
  const { lob } = shown;
  return {
    id: lob.id,
    originXM: lob.originXM,
    originYM: lob.originYM,
    bearingDeg: lob.bearingDeg,
    sigmaDeg: lob.sigmaDeg,
    color: teamColor(lob.teamId),
    opacity: shown.opacity,
    // "~" marks a bearing the DF set reported as degraded (bent path).
    label: shown.latest ? `${lob.trackId} ${formatMissionClock(lob.timeS)}${lob.quality === 'degraded' ? ' ~' : ''}` : null,
    wedge: shown.latest,
    highlighted: lob.trackId === selectedTrackId,
  };
}

const LOB_TTL_STORAGE_KEY = 'ew.lobTtlS';

/** The player's time to live from the last session; the default when there is none or storage is unavailable. */
function loadLobTtlS(): number {
  try {
    const stored = window.localStorage.getItem(LOB_TTL_STORAGE_KEY);
    return stored === null ? DEFAULT_LOB_TTL_S : normalizeLobTtlS(Number(stored));
  } catch {
    return DEFAULT_LOB_TTL_S;
  }
}

function saveLobTtlS(ttlS: number): void {
  try {
    window.localStorage.setItem(LOB_TTL_STORAGE_KEY, String(ttlS));
  } catch {
    // A private window or blocked storage: the choice lasts for this session only.
  }
}

export function addLobFeature(context: AppContext, runtime: MissionRuntime): LobLayer {
  const layer = new LobLayer(context.scene.overlays, context.camera);
  let ttlS = loadLobTtlS();
  const render = (): void => {
    const selected = runtime.state.selectedTrackId;
    // A watching team adds a bearing every few seconds, so each one leaves the map after
    // its time to live. In the debrief the whole mission is on the map.
    const shown = lobsToShow(runtime.state.lobs, runtime.engine.timeS, {
      ttlS,
      showAll: runtime.state.phase === 'debrief',
    });
    layer.setLobs(shown.map((entry) => lobDrawSpec(entry, selected)));
  };

  const section = context.sidebar.getSection('signals');
  if (section !== undefined) {
    section.addSelect<string>({
      id: 'lob-ttl-select',
      label: 'Bearings stay',
      title:
        'How long a line of bearing stays on the map before it fades out. Display only: ' +
        `a fix always uses the bearings of the last ${FIX_WINDOW_S} s.`,
      options: LOB_TTL_CHOICES_S.map((choiceS) => ({ value: String(choiceS), label: formatLobTtl(choiceS) })),
      value: String(ttlS),
      onChange: (value) => {
        ttlS = normalizeLobTtlS(Number(value));
        saveLobTtlS(ttlS);
        render();
      },
    });
  }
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
  context.addDebugProbe('lobs', () => ({ drawn: layer.lobCount, ellipses: layer.ellipseCount, ttlS, lobs: runtime.state.lobs }));
  render();
  return layer;
}
