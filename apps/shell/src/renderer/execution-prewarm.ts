export function createComposePrewarm(
  prewarm: () => Promise<unknown> | undefined,
) {
  let attemptedGeneration: number | undefined;
  return async (draft: string, generation: number): Promise<void> => {
    if (attemptedGeneration === generation || !draft.trim()) return;
    attemptedGeneration = generation;
    try {
      await prewarm();
    } catch {}
  };
}
