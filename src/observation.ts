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
    return `\n\nLikely scene hint: Red's upstairs bedroom in Pallet Town. Immediate route-aligned objective: leave the bedroom, continue downstairs, and exit the house. The useful exit is the upstairs stair opening in the upper-right area of the room; treat the bed/TV/PC furniture area as low-value interaction space. If recent turns probed furniture or drifted left/down without a scene transition, stop testing that and commit back to the upper-right stair route instead.${formatBedroomEscapePolicy(state)}`;
  }

  return "";
}

function formatBedroomEscapePolicy(state: PokemonStateObservation): string {
  const { x, y } = state.position;
  if (x === null || y === null) {
    return " Bedroom escape policy: do not use A here unless the screen visibly changes into dialogue or a transition. Prefer directional movement toward the upper-right stair opening over furniture probing.";
  }

  const nextStep = describeBedroomSearchStep(x, y);
  return ` Bedroom escape policy: obey this deterministic stair-approach routine until mapId changes from 38. First, do not use A, Start, or Select in this room unless a map transition or dialogue has clearly started. Second, prefer directional movement only. Third, bias toward the upper-right stairs instead of room-wide sweeping: move upward until you reach the top reachable row, then move right until you reach the stair opening; if already on the top row, keep moving right; if already on the right side but not yet on the stair tile, move Up to align with the opening. Current position is x=${x}, y=${y}; immediate next-step bias: ${nextStep.bias}. Suggested exact next button: ${nextStep.primary}. If trying ${nextStep.primary} once leaves x,y unchanged on the next observation, treat that edge as blocked and use ${nextStep.fallback} instead. Never repeat the same blocked direction twice from the same x,y, and if both the primary and fallback are blocked from the same tile, choose the remaining direction that gets you closer to the upper-right corner rather than drifting back left/down. Ignore the TV, bed, PC, plants, and other furniture unless the stair route is visibly impossible.`;
}

function describeBedroomSearchStep(
  x: number,
  y: number
): { bias: string; primary: string; fallback: string } {
  if (y > 5) {
    return {
      bias: "move Up toward the top walkway that leads to the stairs",
      primary: "Up",
      fallback: "Right",
    };
  }
  if (y === 5 && x < 7) {
    return {
      bias: "move Right along the top walkway toward the stair opening",
      primary: "Right",
      fallback: "Up",
    };
  }
  if (y === 5 && x >= 7) {
    return {
      bias: "keep moving Right until the stair opening is reached",
      primary: "Right",
      fallback: "Down",
    };
  }
  if (y < 5 && x < 7) {
    return {
      bias: "move Right first, then re-align upward only if needed for the stair opening",
      primary: "Right",
      fallback: "Up",
    };
  }
  return {
    bias: "move Up to re-align with the upper-right stair opening",
    primary: "Up",
    fallback: "Right",
  };
}
