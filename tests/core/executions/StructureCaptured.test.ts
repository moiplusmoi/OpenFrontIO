import {
  MessageType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { SpawnExecution } from "@openfront/engine/execution/SpawnExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { setup } from "../../util/Setup";
import { executeTicks } from "../../util/utils";

// GalloFront: the owner of a structure is told when an enemy captures it. A
// team transfer, or a player already out of territory, says nothing.

async function world(): Promise<{ game: Game; p1: Player; p2: Player }> {
  const g = await setup("plains", { instantBuild: true }, [
    new PlayerInfo("p1", PlayerType.Human, null, "p1"),
    new PlayerInfo("p2", PlayerType.Human, null, "p2"),
  ]);
  executeTicks(g, 50);
  const p1 = g.player("p1");
  const p2 = g.player("p2");
  g.addExecution(new SpawnExecution("game_id", p1.info(), g.ref(5, 5)));
  g.addExecution(new SpawnExecution("game_id", p2.info(), g.ref(55, 55)));
  executeTicks(g, 3);
  for (let x = 0; x <= 30; x++) {
    for (let y = 0; y <= 60; y++) p1.conquer(g.ref(x, y));
  }
  for (let x = 31; x <= 60; x++) {
    for (let y = 0; y <= 60; y++) p2.conquer(g.ref(x, y));
  }
  return { game: g, p1, p2 };
}

// A capture made between two ticks is not part of any tick's updates, so the
// message is checked where it is sent.
function captureMessages(g: Game) {
  return vi
    .mocked(g.displayMessage)
    .mock.calls.filter((c) => c[1] === MessageType.STRUCTURE_CAPTURED);
}

describe("structure captured", () => {
  test("the loser is told when an enemy captures one of its structures", async () => {
    const { game: g, p1, p2 } = await world();
    const city = p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    g.executeNextTick();
    // A capture takes the ground too, or the land's owner gets the city back.
    p2.conquer(g.ref(10, 10));

    const spy = vi.spyOn(g, "displayMessage");
    p2.captureUnit(city);

    expect(captureMessages(g)).toHaveLength(1);
    expect(spy).toHaveBeenCalledWith(
      "events_display.structure_captured",
      MessageType.STRUCTURE_CAPTURED,
      p1.id(),
      undefined,
      { unit: UnitType.City, name: p2.displayName() },
      city.id(),
    );
  });

  test("a team transfer says nothing", async () => {
    const { game: g, p1, p2 } = await world();
    const city = p1.buildUnit(UnitType.City, g.ref(10, 10), {});
    g.executeNextTick();
    p2.conquer(g.ref(10, 10));
    // p1 and p2 share a team: the same ownership rule as a disconnected ally.
    vi.spyOn(p1, "isOnSameTeam").mockReturnValue(true);
    const spy = vi.spyOn(g, "displayMessage");

    p2.captureUnit(city);

    expect(captureMessages(g)).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });
});
