import {
  MessageType,
  PlayerInfo,
  PlayerType,
  ResourceType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { SpawnExecution } from "@openfront/engine/execution/SpawnExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { setup } from "../../util/Setup";
import { executeTicks } from "../../util/utils";

// Cities burn food, metal and oil from their own stock; ports burn metal and
// oil. A city short of any of them earns no workers' gold.

async function game(): Promise<{ game: Game; p1: Player }> {
  const g = await setup("plains", { instantBuild: true }, [
    new PlayerInfo("p1", PlayerType.Human, null, "p1"),
  ]);
  executeTicks(g, 50);
  const p1 = g.player("p1");
  g.addExecution(new SpawnExecution("game_id", p1.info(), g.ref(5, 5)));
  executeTicks(g, 3);
  for (let x = 0; x <= 60; x++) {
    for (let y = 0; y <= 60; y++) p1.conquer(g.ref(x, y));
  }
  return { game: g, p1 };
}

describe("city and port upkeep", () => {
  test("a new city and a new port start with a reserve of every resource", async () => {
    const { game: g, p1 } = await game();
    const city = p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    const port = p1.buildUnit(UnitType.Port, g.ref(12, 12), {});
    for (const t of [ResourceType.Food, ResourceType.Metal, ResourceType.Oil]) {
      expect(city.stock(t)).toBe(g.config().startingStock(t));
      expect(port.stock(t)).toBe(g.config().startingStock(t));
    }
  });

  test("a city burns its metal and oil over time", async () => {
    const { game: g, p1 } = await game();
    const city = p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    const metal = city.stock(ResourceType.Metal);
    const oil = city.stock(ResourceType.Oil);
    executeTicks(g, 300);
    expect(city.stock(ResourceType.Metal)).toBeLessThan(metal);
    expect(city.stock(ResourceType.Oil)).toBeLessThan(oil);
  });

  test("a port burns metal and oil but never food", async () => {
    const { game: g, p1 } = await game();
    const port = p1.buildUnit(UnitType.Port, g.ref(10, 10), {});
    const food = port.stock(ResourceType.Food);
    const metal = port.stock(ResourceType.Metal);
    executeTicks(g, 300);
    expect(port.stock(ResourceType.Food)).toBe(food);
    expect(port.stock(ResourceType.Metal)).toBeLessThan(metal);
  });

  test("a city with no oil earns less workers' gold, even when fed", async () => {
    const { game: g, p1 } = await game();
    p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    const start = p1.gold();
    executeTicks(g, 200);
    const fullySupplied = p1.gold() - start;

    const dry = p1.buildUnit(UnitType.City, g.ref(40, 40), {});
    dry.takeStock(ResourceType.Oil, dry.stock(ResourceType.Oil));
    expect(dry.stock(ResourceType.Food)).toBeGreaterThan(0);
    const start2 = p1.gold();
    executeTicks(g, 200);
    const halfSupplied = p1.gold() - start2;

    expect(fullySupplied).toBeGreaterThan(0n);
    expect(halfSupplied).toBeLessThan(fullySupplied);
  });

  test("a city that runs out of oil tells its owner, once", async () => {
    const { game: g, p1 } = await game();
    const city = p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    city.takeStock(ResourceType.Oil, city.stock(ResourceType.Oil) - 1);

    const shorts: string[] = [];
    for (let i = 0; i < 300; i++) {
      const updates = g.executeNextTick();
      for (const e of updates[GameUpdateType.DisplayEvent] ?? []) {
        if (e.messageType === MessageType.RESOURCE_SHORT)
          shorts.push(e.message);
      }
    }
    expect(shorts).toEqual(["events_display.oil_short"]);
    expect(city.stock(ResourceType.Oil)).toBe(0);
  });
});
