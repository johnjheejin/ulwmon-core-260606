import type { UserMessageContentPart } from "@minpeter/pss-runtime";
import type { MgbaHttpClient, MgbaStatus } from "./mgba-http";
import {
  formatPokemonStateObservation,
  type PokemonStateObservation,
  readPokemonStateObservation,
} from "./pokemon-state";
import { readOptimizedGameBoyScreenshotBase64 } from "./screenshot-image";
import { createScreenshotPath } from "./screenshot-path";
import { formatStuckMemory, type StuckMemorySnapshot } from "./stuck-memory";

export type ObservedAgentInput = readonly UserMessageContentPart[];

export interface MgbaObservation {
  screenshot: {
    data: string;
    mediaType: "image/png";
    path: string;
  };
  state?: PokemonStateObservation;
  status: MgbaStatus;
}

export async function captureMgbaObservation(
  client: MgbaHttpClient,
  signal?: AbortSignal
): Promise<MgbaObservation> {
  const screenshotPath = await createScreenshotPath();
  const [status, state] = await Promise.all([
    client.status(signal),
    readPokemonStateObservation(client, signal),
    client.screenshot(screenshotPath, signal),
  ]);
  const data = await readOptimizedGameBoyScreenshotBase64(screenshotPath, {
    overlayGrid: true,
  });

  return {
    screenshot: {
      data,
      mediaType: "image/png",
      path: screenshotPath,
    },
    state,
    status,
  };
}

export function createObservedInput({
  observation,
  recentActions = [],
  stuckMemory,
  text,
}: {
  observation: MgbaObservation;
  recentActions?: readonly string[];
  stuckMemory?: StuckMemorySnapshot;
  text: string;
}): ObservedAgentInput {
  return [
    {
      text: createObservedText({
        observation,
        recentActions,
        stuckMemory,
        text,
      }),
      type: "text",
    },
    {
      image: `data:${observation.screenshot.mediaType};base64,${observation.screenshot.data}`,
      mediaType: observation.screenshot.mediaType,
      type: "image",
    },
  ] satisfies ObservedAgentInput;
}

function createObservedText({
  observation,
  recentActions = [],
  stuckMemory,
  text,
}: Parameters<typeof createObservedInput>[0]): string {
  return `${text}\n\nCurrent mGBA status:\n${formatStatus(observation.status)}${formatState(observation.state)}${formatSceneHint(observation.state)}${formatRecentActions(recentActions)}${formatStuckMemory(stuckMemory)}${formatCurrentBlockedDirections({ state: observation.state, stuckMemory })}\n\nCurrent screenshot: attached image below. Red grid lines are movement guide lines marking 16x16 Game Boy movement-cell boundaries. Treat the red grid as movement guide lines. First distinguish blocked cells, open walkable cells, and interactable-looking objects. In indoor scenes, solid black areas/borders/void, walls, furniture, and counters are blocked; visible floor tiles are walkable unless occupied. However, if a black/dark tile looks like a doorway, carpet, threshold, stairs, mat, path marker, or other movement-guiding feature, approach or test it once as a possible transition/exit. Then either move through open floor to explore unseen areas or face an object and press A to interact. Avoid repeating recent actions that did not visibly change progress. If the recent action list shows the same button repeated without progress, that is a failed hypothesis: choose a different button or movement action now. If the current-tile blocked-direction memory says a direction already failed from this exact tile, do not choose that same direction again until the position changes.`;
}

export function formatStatus(status: MgbaStatus): string {
  const activeButtons = status.activeButtons.join(", ") || "none";
  return [
    `frame: ${status.frame ?? "unknown"}`,
    `game: ${[status.gameTitle, status.gameCode].filter(Boolean).join(" ") || "unknown"}`,
    `active buttons: ${activeButtons}`,
  ].join("\n");
}

function formatRecentActions(recentActions: readonly string[]): string {
  if (recentActions.length === 0) {
    return "";
  }

  return `\nrecent actions to avoid repeating blindly:\n${recentActions.map((action) => `- ${action}`).join("\n")}`;
}

function formatCurrentBlockedDirections({
  state,
  stuckMemory,
}: {
  state: PokemonStateObservation | undefined;
  stuckMemory: StuckMemorySnapshot | undefined;
}): string {
  if (!state || state.readStatus !== "available" || !stuckMemory) {
    return "";
  }

  const { mapId, position } = state;
  if (mapId === null || position.x === null || position.y === null) {
    return "";
  }

  const contextPrefix = `map=${mapId} x=${position.x} y=${position.y} `;
  const blockedDirections = stuckMemory.failedMovementEdges
    .filter((edge) => edge.context.startsWith(contextPrefix))
    .map((edge) => edge.action.match(/:(Down|Left|Right|Up)$/)?.[1])
    .filter((direction): direction is string => Boolean(direction));

  if (blockedDirections.length === 0) {
    return "";
  }

  return `\ncurrent-tile blocked-direction memory: from this exact tile, these movement directions already failed without position change: ${blockedDirections.join(", ")}. Do not choose any of those blocked directions again until the tile changes.`;
}

function formatState(state: PokemonStateObservation | undefined): string {
  if (!state) {
    return "";
  }

  return `\n\nCurrent compact Pokémon state:\n${formatPokemonStateObservation(state)}`;
}

function formatSceneHint(state: PokemonStateObservation | undefined): string {
  if (!state || state.readStatus !== "available") {
    return "";
  }

  if (state.mapId === 38) {
    return `\n\nLikely scene hint: Red's upstairs bedroom in Pallet Town. Immediate route-aligned objective: leave the bedroom, continue downstairs, and exit the house. Treat the top-row TV/PC/bed corner as a low-value interaction zone. If recent turns probed that area with A or lateral moves without a scene transition, stop testing it and commit to the stair-exit route instead.${formatBedroomEscapePolicy(state)}`;
  }

  return "";
}

function formatBedroomEscapePolicy(state: PokemonStateObservation): string {
  const { x, y } = state.position;
  if (x === null || y === null) {
    return " Bedroom escape policy: do not use A here unless the screen visibly changes into dialogue or a transition. Prefer systematic movement over furniture probing.";
  }

  const nextStep = describeBedroomSearchStep(x, y);
  return ` Bedroom escape policy: obey this deterministic stairs-search routine until mapId changes from 38. First, do not use A, Start, or Select in this room unless a map transition or dialogue has clearly started. Second, prefer directional movement only. Third, search the room systematically instead of wandering: move downward until the lowest reachable row, then sweep horizontally; when a side blocks further horizontal progress, move up one row and sweep the opposite direction. Current position is x=${x}, y=${y}; immediate next-step bias: ${nextStep.bias}. Suggested exact next button: ${nextStep.primary}. If trying ${nextStep.primary} once leaves x,y unchanged on the next observation, treat that edge as blocked and use ${nextStep.fallback} instead. Never repeat the same blocked direction twice from the same x,y, and do not drift to a different row before finishing the current sweep unless the recommended button is blocked. Ignore the TV, bed, PC, plants, and top wall unless the room transition path is fully exhausted.`;
}

function describeBedroomSearchStep(
  x: number,
  y: number
): { bias: string; primary: string; fallback: string } {
  if (y === 7 && x > 1) {
    return {
      bias: "move Left along the bottom row",
      primary: "Left",
      fallback: "Up",
    };
  }
  if (y === 7 && x <= 1) {
    return {
      bias: "move Up one row, then begin sweeping Right",
      primary: "Up",
      fallback: "Right",
    };
  }
  if (y === 6 && x < 7) {
    return {
      bias: "move Right across this row",
      primary: "Right",
      fallback: "Down",
    };
  }
  if (y === 6 && x >= 7) {
    return {
      bias: "move Up one row, then begin sweeping Left",
      primary: "Up",
      fallback: "Left",
    };
  }
  if (y === 5 && x > 1) {
    return {
      bias: "move Left across this row",
      primary: "Left",
      fallback: "Down",
    };
  }
  if (y === 5 && x <= 1) {
    return {
      bias: "move Up one row, then begin sweeping Right",
      primary: "Up",
      fallback: "Right",
    };
  }
  if (y < 5) {
    return {
      bias: "move Down to rejoin the lower-row stair search first",
      primary: "Down",
      fallback: x <= 4 ? "Right" : "Left",
    };
  }
  return {
    bias: "continue a one-row-at-a-time serpentine sweep and avoid repeating failed probes",
    primary: "Down",
    fallback: "Left",
  };
}
