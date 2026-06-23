import { getCommonBounds } from "@excalidraw/element";
import { getSelectedElements } from "../../packages/excalidraw/scene";

import type { AppState } from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/element/types";

export type SelectionItem = {
  id: string;
  type: string;
  position: string;
  size: string;
  text?: string;
  description: string;
};

export type SelectionSummary = {
  count: number;
  title: string;
  subtitle: string;
  items: SelectionItem[];
  prompt: string;
  focus: "general" | "math";
  primaryText?: string;
};

function formatNumber(value: number | undefined) {
  return typeof value === "number" ? Math.round(value) : 0;
}

function getElementText(element: ExcalidrawElement) {
  const text = (element as { text?: unknown }).text;
  return typeof text === "string" ? text.trim() : "";
}

function getElementLabelText(element: ExcalidrawElement) {
  const label = (element as { label?: unknown }).label;
  if (!label || typeof label !== "object") {
    return "";
  }

  const text = (label as { text?: unknown }).text;
  return typeof text === "string" ? text.trim() : "";
}

function getReadableText(element: ExcalidrawElement) {
  return getElementText(element) || getElementLabelText(element);
}

function normalizeMathText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function looksLikeEquation(text: string) {
  const normalized = normalizeMathText(text);
  if (!normalized) {
    return false;
  }

  const hasMathSymbol = /[=+\-*/^÷×√()]/.test(normalized);
  const looksMathish = /^[\d\s+\-*/^=().,÷×√π∞%a-zA-Z]+$/.test(normalized);

  return hasMathSymbol && looksMathish && /\d/.test(normalized);
}

function getMathSelectionText(elements: readonly ExcalidrawElement[]) {
  for (const element of elements) {
    const text = getReadableText(element);
    if (looksLikeEquation(text)) {
      return text;
    }
  }

  return "";
}

function describeElement(element: ExcalidrawElement): SelectionItem {
  const text = getElementText(element);
  const position = `${formatNumber(element.x)}, ${formatNumber(element.y)}`;
  const size = `${formatNumber(element.width)} x ${formatNumber(
    element.height,
  )}`;

  let description = `${element.type}`;
  if (text) {
    description = `${description}: "${text}"`;
  }

  if (element.type === "arrow" || element.type === "line") {
    description = `${description} with ${element.points.length} points`;
  }

  return {
    id: element.id,
    type: `${element.type}`,
    position,
    size,
    text: text || undefined,
    description,
  };
}

function summarizeSelectionKind(elements: readonly ExcalidrawElement[]) {
  const typeCounts = new Map<string, number>();
  for (const element of elements) {
    const key = `${element.type}`;
    typeCounts.set(key, (typeCounts.get(key) ?? 0) + 1);
  }

  return Array.from(typeCounts.entries())
    .map(([type, count]) => `${count} ${type}${count === 1 ? "" : "s"}`)
    .join(", ");
}

export function buildSelectionSummary(
  elements: readonly ExcalidrawElement[],
  appState: Pick<AppState, "selectedElementIds">,
): SelectionSummary | null {
  const selectedElements = getSelectedElements(elements, appState, {
    includeBoundTextElement: true,
    includeElementsInFrames: true,
  });

  if (!selectedElements.length) {
    return null;
  }

  const [minX, minY, maxX, maxY] = getCommonBounds(selectedElements);
  const mathText = getMathSelectionText(selectedElements);
  const isMathSelection = Boolean(mathText);
  const items = [
    {
      id: "selection-section",
      type: "section",
      position: `${formatNumber(minX)}, ${formatNumber(minY)}`,
      size: `${formatNumber(maxX - minX)} x ${formatNumber(maxY - minY)}`,
      description: isMathSelection
        ? `equation: "${mathText}"`
        : `section containing ${summarizeSelectionKind(selectedElements)}`,
    },
  ];
  const count = 1;
  const title = isMathSelection ? "1 equation selected" : "1 captured section";
  const subtitle = isMathSelection
    ? "Ask Agora to solve the equation or explain the steps."
    : selectedElements.length === 1
      ? "Ask Agora to explain the selected image or object."
      : "Ask Agora to explain the selected section as one area.";

  const promptLines = selectedElements.map((element, index) => {
    const item = describeElement(element);
    const textPart = item.text ? ` Text: ${item.text}.` : "";
    return `${index + 1}. ${item.description}. Position: ${
      item.position
    }. Size: ${item.size}.${textPart}`;
  });

  const prompt = [
    "The user selected content inside Excalidraw.",
    "Treat the selected content as one section, even if it contains multiple elements.",
    "Use the selected items below as the context for the answer.",
    isMathSelection
      ? `The selection appears to contain a math equation or expression. The readable expression is: "${mathText}".`
      : "",
    `Section bounds: x=${formatNumber(minX)}, y=${formatNumber(
      minY,
    )}, width=${formatNumber(maxX - minX)}, height=${formatNumber(
      maxY - minY,
    )}.`,
    "",
    ...promptLines,
    "",
    isMathSelection
      ? "If the selection is a math equation or expression, solve it directly and clearly."
      : 'If the user asks "tell me about it", explain what the selection likely represents in clear, plain language.',
    isMathSelection
      ? "Show the result first, then a short step if useful."
      : "",
    isMathSelection
      ? "If the expression is ambiguous or hard to read, say exactly what you can read and why you are unsure."
      : "",
    "If the selection is ambiguous, say so and describe the visible clues.",
    "Stay focused on the selected items unless the user explicitly asks for broader context.",
  ].join("\n");

  return {
    count,
    title,
    subtitle,
    items,
    prompt,
    focus: isMathSelection ? "math" : "general",
    primaryText: mathText || undefined,
  };
}

export function buildSelectionPrompt(summary: SelectionSummary) {
  return summary.prompt;
}
