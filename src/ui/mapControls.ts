/**
 * Sidebar sections of milestone 1: "Map" (contour toggle, legend, fit view) and
 * "Terrain" (seed box and Regenerate).
 */
import { LAND_COVER_NAMES } from '../data/types';
import { LAND_COVER_BASE_RGB } from '../render/mapImage';
import { generateTerrain } from '../terrain/generate';
import { ARCHETYPE_NAMES, BIOME_NAMES, TERRAIN_ARCHETYPES, TERRAIN_BIOMES } from '../terrain/landforms';
import type { TerrainArchetype, TerrainBiome } from '../terrain/landforms';
import { parseSeed } from '../terrain/rng';
import type { AppContext } from './appContext';

function landCoverLegend(): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'legend';
  LAND_COVER_NAMES.forEach((name, landCover) => {
    const [red, green, blue] = LAND_COVER_BASE_RGB[landCover];
    const item = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.className = 'legend-swatch';
    swatch.style.backgroundColor = `rgb(${red}, ${green}, ${blue})`;
    item.append(swatch, name);
    list.append(item);
  });
  return list;
}

/** Choice that leaves the landform or biome to the seed. */
const AUTO = 'auto';

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Adds the "Map" section: contour-lines checkbox (default on), land-cover legend, fit-view button. */
export function addMapSection(context: AppContext): void {
  const section = context.sidebar.addSection('map', 'Map');
  context.mapLayer.contoursVisible = true;
  section.addCheckbox({
    id: 'contours-toggle',
    label: 'Contour lines',
    title: 'Contours every 50 m, heavier every 250 m',
    checked: true,
    onChange: (checked) => {
      context.mapLayer.contoursVisible = checked;
    },
  });
  section.addElement(landCoverLegend());
  section.addButton({
    id: 'fit-view-button',
    label: 'Fit map to view',
    onClick: () => context.camera.fit(),
  });
  section.addNote('Drag to pan, mouse wheel to zoom.');
}

/**
 * Adds the "Terrain" section: seed text box and Regenerate button. Enter in the
 * box does the same as the button. The seed text goes through `parseSeed`
 * (integers are used as is, any other text is hashed).
 */
export function addTerrainSection(context: AppContext): void {
  const section = context.sidebar.addSection('terrain', 'Terrain');
  let busy = false;

  const regenerate = (): void => {
    if (busy) return;
    busy = true;
    const seed = parseSeed(seedBox.value);
    button.setDisabled(true);
    context.statusBar.setMessage('Generating terrain…');
    // Generation blocks the main thread for a few hundred ms; let the browser
    // paint the busy state first.
    requestAnimationFrame(() => {
      setTimeout(() => {
        try {
          const archetype = landformSelect.value;
          const biome = biomeSelect.value;
          context.setTerrain(
            generateTerrain(seed, {
              ...(archetype === AUTO ? {} : { archetype }),
              ...(biome === AUTO ? {} : { biome }),
            }),
          );
        } finally {
          busy = false;
          button.setDisabled(false);
          context.statusBar.setMessage('');
        }
      }, 0);
    });
  };

  const seedBox = section.addText({
    id: 'seed-input',
    label: 'Seed',
    title: 'An integer, or any text (hashed to a seed)',
    value: String(context.terrain.seed),
    onEnter: regenerate,
  });
  const landformSelect = section.addSelect<TerrainArchetype | typeof AUTO>({
    id: 'landform-select',
    label: 'Landform',
    title: 'The large-scale shape of the map. "From seed" lets the seed decide.',
    options: [
      { value: AUTO, label: 'From seed' },
      ...TERRAIN_ARCHETYPES.map((value) => ({ value, label: capitalise(ARCHETYPE_NAMES[value]) })),
    ],
    // A mission laid out on a particular landform starts on it.
    value: (context.data.scenario.terrain?.archetype as TerrainArchetype | undefined) ?? AUTO,
  });
  const biomeSelect = section.addSelect<TerrainBiome | typeof AUTO>({
    id: 'biome-select',
    label: 'Biome',
    title: 'How wooded and how settled the map is. "From seed" lets the seed decide.',
    options: [
      { value: AUTO, label: 'From seed' },
      ...TERRAIN_BIOMES.map((value) => ({ value, label: capitalise(BIOME_NAMES[value]) })),
    ],
    value: (context.data.scenario.terrain?.biome as TerrainBiome | undefined) ?? AUTO,
  });
  const button = section.addButton({
    id: 'regenerate-button',
    label: 'Regenerate',
    variant: 'primary',
    onClick: regenerate,
  });
}
