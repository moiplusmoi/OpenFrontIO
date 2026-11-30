import {
  Difficulty,
  GameType,
  PlayerType,
  Tick,
  UnitInfo,
  UnitType,
  TechBranch,
  TechId,
  TECH_TREE,
  techDef,
  Gold,
  SpyMission,
  ResourceCost,
  ResourceType,
} from "@openfront/engine-api/game/GameTypes";
import { PlayerLike } from "@openfront/engine-api/game/ReadViews";
import { GameConfig } from "@openfront/engine-api/Schemas";
import { pow } from "../DetMath";
import { Season } from "../game/Seasons";
import { WorldEvent } from "../game/WorldEvents";
import { DoomsdayClockSpeed } from "../game/DoomsdayClock";
import { assertNever } from "../Util";

export interface NukeMagnitude {
  inner: number;
  outer: number;
}

const DEFAULT_SPAWN_IMMUNITY_TICKS = 5 * 10;

/** SAM launcher construction duration in ticks (non-instant-build). */
export const SAM_CONSTRUCTION_TICKS = 30 * 10;

// Doomsday Clock tunables (anti-stall). Off unless enabled in GameConfig.
// Times in seconds. The required map share rises in waves (levels + times in
// DoomsdayClock.ts, chosen by `speed`). A side caught below the bar gets a
// warnSeconds cooldown ("Danger, decay in Xs"), then troops bleed DOWN TO A
// FLOOR (drainFloorPercent of max), not to zero: the warn (30s) + the linear
// drain (~90s from full troops, sooner with fewer troops or a shrinking
// territory) make ~2 minutes from caught to the floor. A doomed side is crippled
// to 5% of max, not eliminated, so a brief dip below the bar is recoverable (the
// drain stops the moment it climbs back); the rising bar still guarantees a
// finish by squeezing territory and leaving the doomed side easy to conquer.
const DOOMSDAY_CLOCK_DEFAULTS = {
  enabled: false,
  speed: "normal" as DoomsdayClockSpeed,
  warnSeconds: 30, // cooldown (the flashing danger cue) before decay begins
  drainStartPercent: 2, // starts bleeding at once (already beats troop income)
  drainMaxPercent: 5,
  drainRampSeconds: 90, // ramps LINEARLY to the max over this long
  drainFloorPercent: 5, // drain settles here: crippled to 5% of max, never wiped
  // The floor decays start -> drainFloorPercent over floorDecaySeconds, leaving
  // one comeback window with a usable army. It must not be permanent: maxTroops is
  // sublinear (~100k at one tile), so a fixed 40% is ~40k troops on a single tile.
  floorStartPercent: 40,
  floorDecaySeconds: 90,
  // TERRITORY ROT — the finisher, since the drain never kills. rotDeathSeconds is
  // a DEADLINE, not a rate: the territory is gone this long after the skull
  // appeared, whatever it holds. 0 disables rot. Timeline:
  //
  //   0s    skull blinks, warn countdown
  //   30s   skull steady, troops draining              (warnSeconds)
  //   120s  floor at 5%, territory rotting, skull RED  (warn + floorDecay)
  //   150s  nothing left, eliminated                   (rotDeathSeconds)
  rotDeathSeconds: 150,
  // Grainy opening: pinholes across this share of the territory before the holes
  // grow together. Held to a third of the rot window, so shortening the window
  // shortens this too: at 20s the speckle WAS the death rather than its opening.
  rotGrainSeconds: 10,
  rotSpecklePercent: 15,
  // Warships bleed on their OWN gentler start + a STEEP (convex) ramp to a much
  // higher ceiling. A ship caught when its side is first doomed lasts about as
  // long as troops (the low start + no income ≈ the troop net rate), but the rate
  // curves up sharply (warshipDrainCurveExponent), so once a side has been under
  // the clock the full ramp, ships drop to the same floor in ~2s (50%/s), not
  // sunk. Ships only.
  warshipDrainStartPercent: 1,
  warshipDrainMaxPercent: 50,
  warshipDrainCurveExponent: 8, // >1 = convex: stays gentle early, then spikes
};

// Share of the land a side must hold to win, in every game mode.
const PERCENT_TILES_OWNED_TO_WIN = 80;

// Overtime tunables (anti-stalemate). Off unless enabled in GameConfig.
// After startMinutes the percentage of tiles required to win falls from the
// base by dropPercentPerMinute, with no floor: the bar keeps sinking until the
// leading side crosses it, so a stalled game always ends. Only `enabled` and
// `startMinutes` are wire-configurable.
const OVERTIME_DEFAULTS = {
  enabled: false,
  startMinutes: 30,
  dropPercentPerMinute: 2,
};

export class Config {
  private unitInfoCache = new Map<UnitType, UnitInfo>();
  constructor(
    protected _gameConfig: GameConfig,
    private _isReplay: boolean,
    public readonly listed: boolean = false,
    private _spectator: boolean = false,
  ) {}

  isReplay(): boolean {
    return this._isReplay;
  }

  /** True when the player joined the lobby as a spectator (watch-only). */
  isIntentionalSpectator(): boolean {
    return this._spectator;
  }

  traitorDefenseDebuff(): number {
    return 0.5;
  }
  traitorDuration(): number {
    return 30 * 10; // 30 seconds
  }

  // Doomsday Clock config, resolved against defaults. One read per tick.
  doomsdayClockConfig(): typeof DOOMSDAY_CLOCK_DEFAULTS {
    const c = this._gameConfig.doomsdayClock;
    const d = DOOMSDAY_CLOCK_DEFAULTS;
    return {
      enabled: c?.enabled ?? d.enabled,
      speed: c?.speed ?? d.speed,
      // Drain/warn tuning is internal (not wire-configurable): always defaults.
      warnSeconds: d.warnSeconds,
      drainStartPercent: d.drainStartPercent,
      drainMaxPercent: d.drainMaxPercent,
      drainRampSeconds: d.drainRampSeconds,
      drainFloorPercent: d.drainFloorPercent,
      floorStartPercent: d.floorStartPercent,
      floorDecaySeconds: d.floorDecaySeconds,
      rotDeathSeconds: d.rotDeathSeconds,
      rotGrainSeconds: d.rotGrainSeconds,
      rotSpecklePercent: d.rotSpecklePercent,
      warshipDrainStartPercent: d.warshipDrainStartPercent,
      warshipDrainMaxPercent: d.warshipDrainMaxPercent,
      warshipDrainCurveExponent: d.warshipDrainCurveExponent,
    };
  }
  // Overtime config, resolved against defaults.
  overtimeConfig(): typeof OVERTIME_DEFAULTS {
    const c = this._gameConfig.overtime;
    const d = OVERTIME_DEFAULTS;
    return {
      enabled: c?.enabled ?? d.enabled,
      startMinutes: c?.startMinutes ?? d.startMinutes,
      // The drop rate is internal (not wire-configurable): always the default.
      dropPercentPerMinute: d.dropPercentPerMinute,
    };
  }
  spawnImmunityDuration(): Tick {
    return (
      this._gameConfig.spawnImmunityDuration ?? DEFAULT_SPAWN_IMMUNITY_TICKS
    );
  }
  nationSpawnImmunityDuration(): Tick {
    return DEFAULT_SPAWN_IMMUNITY_TICKS;
  }
  hasExtendedSpawnImmunity(): boolean {
    return this.spawnImmunityDuration() > DEFAULT_SPAWN_IMMUNITY_TICKS;
  }

  gameConfig(): GameConfig {
    return this._gameConfig;
  }

  cityTroopIncrease(): number {
    return 250_000;
  }
  msPerTick(): number {
    return 100;
  }
  SAMCooldown(player?: PlayerLike): number {
    // def_2 Radar: faster reload.
    return player !== undefined &&
      this.techLevelOf(player, TechBranch.Defense) >= 2
      ? 70
      : 90;
  }

  // ---- GalloFront technologies (see GameTypes.TECH_TREE) ----
  // Test doubles and partial views may not implement the GalloFront members;
  // treat them as "no tech / no capital" rather than throwing.
  private techLevelOf(player: PlayerLike, branch: TechBranch): number {
    return typeof player.techLevel === "function"
      ? player.techLevel(branch)
      : 0;
  }
  private hasCapital(player: PlayerLike): boolean {
    return (
      typeof player.capitalTile === "function" && player.capitalTile() !== null
    );
  }
  techCost(id: TechId): Gold {
    const costs: readonly Gold[] = [250_000n, 750_000n, 2_000_000n, 5_000_000n];
    return costs[techDef(id).level - 1];
  }
  techDuration(id: TechId): Tick {
    const durations = [300, 600, 900, 1500];
    return durations[techDef(id).level - 1];
  }
  /** A submarine is seen by an enemy only within this many tiles of a surface ship or port. */
  submarineDetectionRange(): number {
    return 35;
  }

  /**
   * GalloFront: what an airliner carries on the route between two airports.
   * Fixed by the pair, so every flight on a route carries the same cargo and
   * A→B matches B→A. About one route in three carries troops, the rest gold.
   */
  airlinerCargo(fromID: number, toID: number): "gold" | "troops" {
    const lo = Math.min(fromID, toID);
    const hi = Math.max(fromID, toID);
    const mixed = Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca77);
    return (mixed >>> 0) % 3 === 0 ? "troops" : "gold";
  }

  /** Tech required to build a unit type, or null (none of the base units need one). */
  unitRequiredTech(type: UnitType): TechId | null {
    switch (type) {
      // Spies open with Radar (def_2); Intelligence (def_3) and
      // Counter-intelligence (def_4) improve the odds.
      case UnitType.Spy:
        return TechId.Def2;
      // Airports and paradrops open with Offensive Doctrine (mil_2), bombers
      // with Aviation (mil_3), fighters with Air Supremacy (mil_4).
      case UnitType.Airport:
      case UnitType.AirTransport:
        return TechId.Mil2;
      case UnitType.Bomber:
        return TechId.Mil3;
      // Destroyers are the navy's heavy line: Offensive Doctrine (mil_2),
      // which already hardens warships.
      case UnitType.Destroyer:
        return TechId.Mil2;
      // Submarines need no technology: they unlock with the second era.
      // Carriers launch sorties from the air arm: Aviation (mil_3), with the
      // third era (see unitRequiredEra).
      case UnitType.Carrier:
        return TechId.Mil3;
      case UnitType.Fighter:
        return TechId.Mil4;
      default:
        return null;
    }
  }

  // ---- GalloFront resources ----
  /**
   * What a structure starts with, per resource. Cities and ports start with a
   * reserve so they are not short at the first tick.
   */
  startingStock(type: ResourceType): number {
    return 150;
  }

  /** Food a city starts with; a city with none is hungry and earns less gold. */
  cityStartingFood(): number {
    return this.startingStock(ResourceType.Food);
  }

  /**
   * What a city or port burns of a resource every upkeep interval. A city
   * burns all three kinds (food, metal, oil); a port burns metal and oil.
   */
  upkeepPerInterval(unit: UnitType, type: ResourceType): number {
    if (unit === UnitType.City) return 1;
    if (unit === UnitType.Port && type !== ResourceType.Food) return 1;
    return 0;
  }

  /** Ticks between two rounds of upkeep. */
  cityFoodIntervalTicks(): number {
    return 100;
  }

  /** Gold a buyer pays per unit of a resource it buys from another player. */
  resourcePrice(type: ResourceType): bigint {
    switch (type) {
      case ResourceType.Food:
        return 500n;
      default:
        return 1_000n;
    }
  }

  /** How much of each resource one structure can hold. */
  resourceStockCapacity(): number {
    return 200;
  }

  /** Resources a unit costs on top of its gold (missing kinds cost nothing). */
  unitResourceCost(type: UnitType): ResourceCost {
    switch (type) {
      case UnitType.Submarine:
        return { [ResourceType.Oil]: 50 };
      case UnitType.Carrier:
        return { [ResourceType.Oil]: 100, [ResourceType.Metal]: 50 };
      default:
        return {};
    }
  }

  // ---- GalloFront seasons ----
  seasonsEnabled(): boolean {
    return this._gameConfig.seasons ?? true;
  }
  /** Winter slows troop growth. */
  seasonGrowthMult(season: Season | null): number {
    return season === Season.Winter ? 0.7 : 1;
  }
  /** Summer boosts worker gold. */
  seasonGoldMult(season: Season | null): number {
    return season === Season.Summer ? 1.1 : 1;
  }
  /** Autumn harvest boosts trade. */
  seasonTradeMult(season: Season | null): number {
    return season === Season.Autumn ? 1.15 : 1;
  }
  /** Spring speeds up construction. */
  seasonConstructionMult(season: Season | null): number {
    return season === Season.Spring ? 0.8 : 1;
  }

  // ---- GalloFront world events ----
  /** Percent of normal troop growth while an event runs. */
  worldEventGrowthPct(event: WorldEvent | null): number {
    return event === WorldEvent.Drought ? 60 : 100;
  }
  /** Percent of normal worker gold while an event runs. */
  worldEventGoldPct(event: WorldEvent | null): number {
    if (event === WorldEvent.Crisis) return 60;
    if (event === WorldEvent.Boom) return 150;
    return 100;
  }

  // ---- GalloFront fortification ----
  /**
   * Defence a block gains the longer it stays with one owner: +2% of the
   * attacker's losses per full minute held, capped at +40%.
   */
  fortifyBonusPct(heldTicks: number): number {
    const minutes = Math.floor(heldTicks / 600);
    return Math.min(40, minutes * 2);
  }

  // ---- GalloFront eras ----
  /**
   * Era reached: one more for every three technologies owned, up to era 3.
   * Progress comes from research, so the eras are what a player has earned.
   */
  eraOf(player: { hasTech(id: TechId): boolean }): number {
    const owned = TECH_TREE.filter((t) => player.hasTech(t.id)).length;
    return Math.min(3, 1 + Math.floor(owned / 3));
  }

  /** Era a unit needs on top of its technology (1 when it needs none). */
  unitRequiredEra(type: UnitType): number {
    switch (type) {
      case UnitType.Bomber:
      case UnitType.Submarine:
        return 2;
      case UnitType.Fighter:
      case UnitType.Carrier:
        return 3;
      default:
        return 1;
    }
  }

  // ---- GalloFront aviation ----
  airportRange(level: number): number {
    return Math.min(300, 200 + 25 * (level - 1));
  }
  airportSortieCooldown(player: PlayerLike): Tick {
    return this.techLevelOf(player, TechBranch.Military) >= 4 ? 225 : 300;
  }
  bomberSpeed(): number {
    return 5;
  }
  bomberRadius(): number {
    return 15;
  }
  bomberStructureRadius(): number {
    return 8;
  }
  /** Max fraction of the defender's troops one raid can kill (percent). */
  bomberKillCapPct(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Military) >= 4 ? 10 : 8;
  }
  /** Kill fraction per (hit tiles / owned tiles), ×100 for integer math. */
  bomberKillPerTilePct(): number {
    return 150;
  }
  fighterPatrolRange(): number {
    return 60;
  }
  fighterSpeed(): number {
    return 6;
  }
  fighterEngageRange(): number {
    return 3;
  }
  fighterEngageCooldown(): Tick {
    return 50;
  }
  fighterInterceptChance(type: UnitType): number {
    switch (type) {
      case UnitType.Bomber:
      case UnitType.AirTransport:
        return 60;
      case UnitType.AtomBomb:
        return 25;
      case UnitType.HydrogenBomb:
        return 15;
      default:
        return 0;
    }
  }
  samAircraftRangeFactor(): number {
    return 0.8;
  }
  airTransportSpeed(): number {
    return 4;
  }
  paradropMaxTroops(level: number): number {
    return 50_000 * level;
  }
  paradropLandingLossPct(): number {
    return 20;
  }

  // ---- GalloFront espionage ----
  spySpeed(): number {
    return 2;
  }
  maxSpies(): number {
    return 3;
  }
  spyCooldown(): Tick {
    return 200;
  }
  spyIntelDuration(): Tick {
    return 600;
  }
  spySabotageDuration(): Tick {
    return 600;
  }
  spyStealPct(): number {
    return 8;
  }
  spyStealCap(): Gold {
    return 2_000_000n;
  }
  /** Success chance in percent, from the mission and both Defense tech levels. */
  spySuccessChance(
    mission: SpyMission,
    attackerDefenseTech: number,
    defenderDefenseTech: number,
  ): number {
    let pct =
      mission === SpyMission.Reveal
        ? 85
        : mission === SpyMission.Steal
          ? 65
          : 55;
    if (attackerDefenseTech >= 3) pct += 10;
    if (attackerDefenseTech >= 4) pct += 10;
    if (defenderDefenseTech >= 3) pct -= 15;
    if (defenderDefenseTech >= 4) pct -= 35;
    return Math.max(5, Math.min(95, pct));
  }
  techGoldMult(player: PlayerLike): number {
    const lvl = this.techLevelOf(player, TechBranch.Economy);
    return lvl >= 4 ? 1.3 : lvl >= 1 ? 1.15 : 1;
  }
  techTradeMult(player: PlayerLike): number {
    const lvl = this.techLevelOf(player, TechBranch.Economy);
    return lvl >= 4 ? 1.4 : lvl >= 2 ? 1.2 : 1;
  }
  techTroopCapMult(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Economy) >= 3 ? 1.1 : 1;
  }
  techStructureCostMult(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Economy) >= 3 ? 0.85 : 1;
  }
  techConstructionMult(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Economy) >= 3 ? 0.5 : 1;
  }
  techGrowthMult(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Military) >= 1 ? 1.15 : 1;
  }
  techAttackerLossMult(militaryLevel: number): number {
    return militaryLevel >= 2 ? 0.88 : 1;
  }
  techAttackSpeedMult(militaryLevel: number): number {
    return militaryLevel >= 2 ? 0.92 : 1;
  }
  techDefenderLossMult(defenseLevel: number): number {
    return defenseLevel >= 1 ? 0.85 : 1;
  }
  techSamRangeMult(defenseLevel: number): number {
    return defenseLevel >= 2 ? 1.15 : 1;
  }
  techWarshipHealthMult(player: PlayerLike): number {
    return this.techLevelOf(player, TechBranch.Military) >= 2 ? 1.2 : 1;
  }

  // ---- GalloFront capital ----
  /** Troop cap bonus while the player holds a capital. */
  capitalTroopCapMult(player: PlayerLike): number {
    return this.hasCapital(player) ? 1.1 : 1;
  }
  /** Attacker losses are multiplied by this near the defender's capital. */
  capitalDefenseBonus(): number {
    return 1.5;
  }
  /** Tile cost (attack slowness) multiplier near the defender's capital. */
  capitalSpeedBonus(): number {
    return 1.25;
  }
  /** Radius (manhattan) of the capital's defensive influence. */
  capitalRange(): number {
    return this.defensePostRange();
  }
  /** Ticks between two capital moves. */
  capitalMoveCooldown(): Tick {
    return 1800;
  }
  /** Fraction of troops and gold lost when the capital falls (percent). */
  capitalFallLossPct(): number {
    return 25;
  }
  /** Tiles farther than this (manhattan) from any remaining city revolt. */
  capitalRevoltRange(): number {
    // > trainStationMaxRange * 1.4142 / 2: no rail tile is ever farther than
    // this from one of its two stations, so a revolt never cuts a railroad.
    // 120 keeps revolts to genuinely remote colonies.
    return 120;
  }
  /** At most this share of the territory revolts when the capital falls. */
  capitalRevoltMaxPct(): number {
    return 25;
  }
  SiloCooldown(): number {
    return 90;
  }

  defensePostRange(): number {
    return 30;
  }

  isUnitDisabled(unitType: UnitType): boolean {
    return this._gameConfig.disabledUnits?.includes(unitType) ?? false;
  }
  instantBuild(): boolean {
    return this._gameConfig.instantBuild;
  }
  disableAlliances(): boolean {
    // customAllianceDuration === 0 disables alliances (the "custom alliances"
    // control at 0). The legacy boolean is still honored for older configs.
    return (
      this._gameConfig.customAllianceDuration === 0 ||
      (this._gameConfig.disableAlliances ?? false)
    );
  }
  isRandomSpawn(): boolean {
    return this._gameConfig.randomSpawn;
  }
  infiniteTroops(): boolean {
    return this._gameConfig.infiniteTroops;
  }
  donateTroops(): boolean {
    return this._gameConfig.donateTroops;
  }
  trainStationMaxRange(): number {
    return 110;
  }

  unitInfo(type: UnitType): UnitInfo {
    const cached = this.unitInfoCache.get(type);
    if (cached !== undefined) {
      return cached;
    }

    let info: UnitInfo;
    switch (type) {
      case UnitType.Warship:
        info = { maxHealth: 1000 };
        break;
      case UnitType.Frigate:
        info = { maxHealth: 500 };
        break;
      case UnitType.Destroyer:
        info = { maxHealth: 2200 };
        break;
      case UnitType.Submarine:
        info = { maxHealth: 600 };
        break;
      case UnitType.Carrier:
        info = { maxHealth: 1800 };
        break;
      case UnitType.Shell:
        info = { damage: 250 };
        break;
      case UnitType.Port:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 5 * 10,
          upgradable: true,
        };
        break;
      case UnitType.MissileSilo:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 10 * 10,
          upgradable: true,
        };
        break;
      case UnitType.DefensePost:
        info = { constructionDuration: this.instantBuild() ? 0 : 5 * 10 };
        break;
      case UnitType.SAMLauncher:
        info = {
          constructionDuration: this.instantBuild()
            ? 0
            : SAM_CONSTRUCTION_TICKS,
          upgradable: true,
        };
        break;
      case UnitType.City:
      case UnitType.Factory:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 2 * 10,
          upgradable: true,
        };
        break;
      case UnitType.Mine:
        info = { constructionDuration: this.instantBuild() ? 0 : 5 * 10 };
        break;
      case UnitType.TransportShip:
      case UnitType.SAMMissile:
      case UnitType.AtomBomb:
      case UnitType.HydrogenBomb:
      case UnitType.MIRV:
      case UnitType.MIRVWarhead:
      case UnitType.TradeShip:
      case UnitType.Train:
      case UnitType.Spy:
      case UnitType.Bomber:
      case UnitType.Fighter:
      case UnitType.AirTransport:
      case UnitType.CommercialAircraft:
        info = {};
        break;
      case UnitType.Airport:
        info = {
          constructionDuration: this._gameConfig.instantBuild ? 0 : 150,
          upgradable: true,
        };
        break;
      default:
        assertNever(type);
    }

    this.unitInfoCache.set(type, info);
    return info;
  }

  private hasInfiniteTroopsFor(player: PlayerLike): boolean {
    if (this.infiniteTroops()) return true;
    return (
      (this._gameConfig.hostCheats?.infiniteTroops ?? false) &&
      player.isLobbyCreator()
    );
  }
  deletionMarkDuration(): Tick {
    return 30 * 10;
  }

  deleteUnitCooldown(): Tick {
    return 30 * 10;
  }
  allianceRequestDuration(): Tick {
    return 20 * 10;
  }
  allianceDuration(): Tick {
    // Host can set a custom alliance duration in minutes (1-15); 0 disables
    // alliances (see disableAlliances). Falls back to the 5 minute default.
    const m = this._gameConfig.customAllianceDuration;
    if (typeof m === "number" && m > 0) return m * 60 * 10;
    return 300 * 10; // 5 minutes.
  }

  percentageTilesOwnedToWin(elapsedGameSeconds: number): number {
    const base = PERCENT_TILES_OWNED_TO_WIN;
    const sd = this.overtimeConfig();
    if (!sd.enabled) {
      return base;
    }
    // Whole seconds only: elapsedGameSeconds is ticks/10 and can carry a
    // fractional part. The bar moves in WHOLE percentage points (one step
    // every 60/dropPercentPerMinute seconds), so the HUD shows exactly the
    // integer the sim checks — and integer math is trivially deterministic.
    const secondsPastStart =
      Math.floor(elapsedGameSeconds) - sd.startMinutes * 60;
    if (secondsPastStart <= 0) {
      return base;
    }
    return Math.max(
      0,
      base - Math.floor((secondsPastStart * sd.dropPercentPerMinute) / 60),
    );
  }
  armyLimitWarningThreshold(): number {
    return 0.8;
  }
  numSpawnPhaseTurns(): number {
    if (this._gameConfig.gameType === GameType.Singleplayer) {
      return 100;
    }
    if (this.isRandomSpawn()) {
      return 150;
    }
    return 200;
  }

  maxTroops(player: PlayerLike): number {
    return this.troopCap(player, true);
  }

  /** maxTroops without what cities add */
  maxTroopsWithoutCities(player: PlayerLike): number {
    return this.troopCap(player, false);
  }

  private troopCap(player: PlayerLike, withCities: boolean): number {
    const cityTroops = withCities
      ? player
          .units(UnitType.City)
          .filter((u) => !u.isUnderConstruction())
          .map((city) => city.level())
          .reduce((a, b) => a + b, 0) * this.cityTroopIncrease()
      : 0;
    const maxTroops =
      player.type() === PlayerType.Human && this.hasInfiniteTroopsFor(player)
        ? 1_000_000_000
        : (2 * (pow(player.numTilesOwned(), 0.6) * 1000 + 50000) + cityTroops) *
          this.techTroopCapMult(player) *
          this.capitalTroopCapMult(player);

    if (player.type() === PlayerType.Bot) {
      return maxTroops / 3;
    }

    if (player.type() === PlayerType.Human) {
      return maxTroops;
    }

    switch (this._gameConfig.difficulty) {
      case Difficulty.Easy:
        return maxTroops * 0.5;
      case Difficulty.Medium:
        return maxTroops * 0.75;
      case Difficulty.Hard:
        return maxTroops * 1; // Like humans
      case Difficulty.Impossible:
        return maxTroops * 1.25;
      default:
        assertNever(this._gameConfig.difficulty);
    }
  }

  troopIncreaseRate(player: PlayerLike, season: Season | null = null): number {
    const max = this.maxTroops(player);

    let toAdd = 10 + pow(player.troops(), 0.73) / 4;
    toAdd *= this.techGrowthMult(player) * this.seasonGrowthMult(season);

    const ratio = 1 - player.troops() / max;
    toAdd *= ratio;

    if (player.type() === PlayerType.Bot) {
      toAdd *= 0.5;
    }

    if (player.type() === PlayerType.Nation) {
      switch (this._gameConfig.difficulty) {
        case Difficulty.Easy:
          toAdd *= 0.9;
          break;
        case Difficulty.Medium:
          toAdd *= 0.95;
          break;
        case Difficulty.Hard:
          toAdd *= 1; // Like humans
          break;
        case Difficulty.Impossible:
          toAdd *= 1.05;
          break;
        default:
          assertNever(this._gameConfig.difficulty);
      }
    }

    return Math.min(player.troops() + toAdd, max) - player.troops();
  }

  nukeMagnitudes(unitType: UnitType): NukeMagnitude {
    switch (unitType) {
      case UnitType.MIRVWarhead:
        return { inner: 12, outer: 18 };
      case UnitType.AtomBomb:
        return { inner: 12, outer: 30 };
      case UnitType.HydrogenBomb:
        return { inner: 80, outer: 100 };
    }
    throw new Error(`Unknown nuke type: ${unitType}`);
  }

  nukeAllianceBreakThreshold(): number {
    return 100;
  }

  samRange(level: number, defenseTechLevel: number = 0): number {
    // rational growth function (level 1 = 70, level 5 just above hydro range, asymptotically approaches 150)
    return (
      (this.maxSamRange() - 480 / (level + 5)) *
      this.techSamRangeMult(defenseTechLevel)
    );
  }

  maxSamRange(): number {
    return 150;
  }

  structureMinDist(): number {
    return 15;
  }

  /** Max-health boost per veterancy level, as an integer percent of base max
   *  health. Integer-only to keep the engine deterministic (no float constants). */
  warshipVeterancyHealthBonus(): number {
    return 20;
  }

  allianceExtensionPromptOffset(): number {
    return 300; // 30 seconds before expiration
  }
}
