/**
 * Plan section of the sidebar: the kit price list, the budget, and the mast kit
 * of each team. Teams themselves are placed with the Sensors section below it.
 */
import type { AppContext } from '../ui/appContext';
import { teamCostPoints } from './kit';
import type { MissionRuntime } from './missionRuntime';

/** "55 / 100 pts" */
export function budgetText(spentPoints: number, budgetPoints: number): string {
  return `${spentPoints} / ${budgetPoints} pts`;
}

export function addPlanPanel(context: AppContext, runtime: MissionRuntime): void {
  const { state } = context;
  const { kit, settings } = runtime;
  const section = context.sidebar.addSection('plan', 'Plan: kit and budget', 'sensors');

  const budget = document.createElement('div');
  budget.className = 'plan-budget';
  budget.id = 'plan-budget';
  const budgetLabel = document.createElement('span');
  budgetLabel.textContent = `Budget (max ${settings.maxTeams} teams)`;
  const budgetValue = document.createElement('strong');
  budget.append(budgetLabel, budgetValue);
  section.addElement(budget);

  const priceList = document.createElement('ul');
  priceList.className = 'plan-kit';
  for (const receiver of kit.receivers) {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `${receiver.id} · ${receiver.role}`;
    const cost = document.createElement('span');
    cost.textContent = `${receiver.costPoints}`;
    item.append(name, cost);
    item.title =
      `${receiver.freqMinMhz} to ${receiver.freqMaxMhz} MHz, IBW ${receiver.ibwMhz} MHz, ` +
      `sweep ${receiver.maxSweepRateMhzPerS} MHz/s, DF ${receiver.df.kind}` +
      (receiver.jammer === undefined
        ? ''
        : `. Jammer: ${Math.round(10 ** ((receiver.jammer.txPowerDbm - 30) / 10))} W of noise, ` +
          `${receiver.jammer.spotBandwidthMhz} MHz spot or ${receiver.jammer.barrageBandwidthMhz} MHz barrage, ` +
          `${receiver.antenna.kind === 'omni' ? 'all-round antenna' : `${receiver.antenna.beamwidthDeg} degree beam (turn it at the target)`}`) +
      (receiver.platform === undefined
        ? ''
        : `. Drone: flies ${receiver.antennaHeightM} m above the ground at ${Math.round(receiver.platform.speedMps * 3.6)} km/h, ` +
          `crosses the FLOT, no setup time, ${Math.round(receiver.platform.enduranceS / 60)} min endurance`);
    priceList.append(item);
  }
  const mastItem = document.createElement('li');
  const mastName = document.createElement('span');
  mastName.textContent = `${kit.mast.id} · +${kit.mast.extensionM} m antenna height`;
  const mastCost = document.createElement('span');
  mastCost.textContent = `${kit.mast.costPoints}`;
  mastItem.append(mastName, mastCost);
  priceList.append(mastItem);
  section.addElement(priceList);

  const teams = document.createElement('ul');
  teams.className = 'plan-teams';
  teams.id = 'plan-teams';
  section.addElement(teams);
  const note = section.addNote('');

  const render = (): void => {
    budgetValue.textContent = budgetText(state.spentPoints, settings.budgetPoints);
    budget.classList.toggle('is-over', state.remainingPoints < 0);
    teams.replaceChildren();
    for (const sensor of state.sensors) {
      const item = document.createElement('li');
      const label = document.createElement('label');
      const mast = document.createElement('input');
      mast.type = 'checkbox';
      mast.checked = state.hasMast(sensor);
      mast.dataset.sensorId = sensor.id;
      // Disabled when locked, or when adding the mast would not fit the budget.
      const flies = kit.receivers.find((receiver) => receiver.id === sensor.typeId)?.platform !== undefined;
      mast.disabled = flies || state.placementLocked || (!mast.checked && kit.mast.costPoints > state.remainingPoints);
      if (flies) label.title = 'A drone needs no mast: it flies.';
      mast.addEventListener('change', () => {
        if (!state.setMast(sensor.id, mast.checked)) mast.checked = state.hasMast(sensor);
      });
      label.append(mast, document.createTextNode(`${sensor.id} ${sensor.typeId} + mast`));
      const cost = document.createElement('span');
      cost.textContent = `${teamCostPoints(kit, sensor.typeId, state.hasMast(sensor))}`;
      item.append(label, cost);
      teams.append(item);
    }
    note.textContent =
      runtime.state.phase === 'plan'
        ? state.sensorCount === 0
          ? 'Buy a team by choosing a receiver below and clicking the map.'
          : 'Place and equip your teams, check coverage, then start the mission.'
        : 'Mission running. Go back to planning to change teams (the mission restarts).';
  };

  state.on('sensorAdded', render);
  state.on('sensorRemoved', render);
  state.on('sensorChanged', ({ change }) => {
    if (change === 'kit') render();
  });
  state.on('placementLockChanged', render);
  runtime.state.on('phaseChanged', render);
  render();
}
