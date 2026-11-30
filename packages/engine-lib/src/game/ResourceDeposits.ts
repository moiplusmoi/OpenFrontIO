import { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import {
  ResourceType,
  RESOURCE_TYPES,
} from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "../PseudoRandom";
import { simpleHash } from "../Util";

/** One vein per this many land tiles, never fewer than MIN_VEINS. */
const LAND_PER_VEIN = 1400;
const MIN_VEINS = 3;
/** A vein is a cluster of this many tiles, all of one resource. */
const VEIN_MIN_TILES = 3;
const VEIN_MAX_TILES = 5;
const SEED_SALT = 0x6e6f6465;

/**
 * Places the resource deposits of a map for one game, as veins: small
 * clusters of land tiles that all hold the same resource (metal, food or oil).
 * Pure and deterministic: the seed is the game ID, so every client, every
 * snapshot restore and every replay of the same game gets the same veins, and
 * another game on the same map gets different ones. Two veins never touch:
 * a tile only joins a vein if each deposit next to it holds the same resource.
 */
export function generateResourceDeposits(
  map: GameMap,
  gameID: string,
): Map<TileRef, ResourceType> {
  const deposits = new Map<TileRef, ResourceType>();
  const land: TileRef[] = [];
  map.forEachTile((tile) => {
    if (map.isLand(tile) && !map.isImpassable(tile)) land.push(tile);
  });
  if (land.length === 0) return deposits;

  const random = new PseudoRandom(
    (simpleHash(gameID) ^ SEED_SALT) +
      map.width() * 7919 +
      map.height() * 104729,
  );
  const wantedVeins = Math.max(
    MIN_VEINS,
    Math.floor(land.length / LAND_PER_VEIN),
  );
  const maxAttempts = wantedVeins * 50;
  let veins = 0;
  for (
    let attempt = 0;
    attempt < maxAttempts && veins < wantedVeins;
    attempt++
  ) {
    const seed = land[random.nextInt(0, land.length)];
    const resource = RESOURCE_TYPES[random.nextInt(0, RESOURCE_TYPES.length)];
    if (!canHold(map, deposits, seed, resource)) continue;
    const size = random.nextInt(VEIN_MIN_TILES, VEIN_MAX_TILES + 1);
    const vein: TileRef[] = [seed];
    deposits.set(seed, resource);
    while (vein.length < size) {
      const from = vein[random.nextInt(0, vein.length)];
      const candidates = map
        .neighbors(from)
        .filter((n) => canHold(map, deposits, n, resource));
      if (candidates.length === 0) break;
      const next = candidates[random.nextInt(0, candidates.length)];
      deposits.set(next, resource);
      vein.push(next);
    }
    veins++;
  }
  return deposits;
}

/** A tile can join a vein of `resource` when it is free land and no neighbour holds another resource. */
function canHold(
  map: GameMap,
  deposits: Map<TileRef, ResourceType>,
  tile: TileRef,
  resource: ResourceType,
): boolean {
  if (deposits.has(tile)) return false;
  if (!map.isLand(tile) || map.isImpassable(tile)) return false;
  return map.neighbors(tile).every((n) => {
    const held = deposits.get(n);
    return held === undefined || held === resource;
  });
}
