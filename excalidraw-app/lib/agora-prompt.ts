export type SelectionPromptSource = {
  prompt?: string;
};

export function buildSelectionPrompt(summary: SelectionPromptSource | null) {
  return summary?.prompt ?? "";
}
