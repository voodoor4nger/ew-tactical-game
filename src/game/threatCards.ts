/**
 * Threat cards (public/data/threatCards.json): what the player is told about the
 * enemy's systems. General terms only: band, signal type, behaviour, never an
 * exact frequency or a location. Pure validation.
 */
export interface ThreatCard {
  /** `ThreatType.id` the card describes. */
  readonly threatId: string;
  readonly name: string;
  readonly role: string;
  readonly band: string;
  readonly signalType: string;
  readonly bandwidth: string;
  readonly hopping: boolean;
  readonly behavior: string;
  readonly equipment: string;
  readonly howToFind: string;
  /** Points a correct, timely fix on this system is worth. */
  readonly priority: number;
}

export const THREAT_CARDS_SCHEMA_VERSION = 1;

function fail(path: string, problem: string): never {
  throw new Error(`threatCards.json: ${path} ${problem}`);
}

/** Validates the parsed content of threatCards.json against the threat catalogue's ids. */
export function validateThreatCards(raw: unknown, threatIds: readonly string[]): ThreatCard[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('(root)', 'must be an object');
  const file = raw as Record<string, unknown>;
  if (file.version !== THREAT_CARDS_SCHEMA_VERSION) {
    fail('version', `must be ${THREAT_CARDS_SCHEMA_VERSION}, got ${String(file.version)}`);
  }
  if (!Array.isArray(file.cards)) fail('cards', 'must be an array');
  const seen = new Set<string>();
  const cards = file.cards.map((entry, index): ThreatCard => {
    const path = `cards[${index}]`;
    if (typeof entry !== 'object' || entry === null) fail(path, 'must be an object');
    const item = entry as Record<string, unknown>;
    const text = (key: string): string => {
      const value = item[key];
      if (typeof value !== 'string' || value.trim() === '') fail(`${path}.${key}`, 'must be a non-empty string');
      return value;
    };
    const threatId = text('threatId');
    if (!threatIds.includes(threatId)) fail(`${path}.threatId`, `"${threatId}" is not in threats.json`);
    if (seen.has(threatId)) fail(`${path}.threatId`, `"${threatId}" has more than one card`);
    seen.add(threatId);
    if (typeof item.hopping !== 'boolean') fail(`${path}.hopping`, 'must be true or false');
    if (typeof item.priority !== 'number' || !(item.priority >= 0)) fail(`${path}.priority`, 'must be a number of at least 0');
    return {
      threatId,
      name: text('name'),
      role: text('role'),
      band: text('band'),
      signalType: text('signalType'),
      bandwidth: text('bandwidth'),
      hopping: item.hopping,
      behavior: text('behavior'),
      equipment: text('equipment'),
      howToFind: text('howToFind'),
      priority: item.priority,
    };
  });
  for (const threatId of threatIds) {
    if (!seen.has(threatId)) fail('cards', `has no card for threat "${threatId}"`);
  }
  return cards;
}

/** Priority points of a threat type (0 when it has no card). */
export function threatPriority(cards: readonly ThreatCard[], threatId: string | null): number {
  return cards.find((card) => card.threatId === threatId)?.priority ?? 0;
}
