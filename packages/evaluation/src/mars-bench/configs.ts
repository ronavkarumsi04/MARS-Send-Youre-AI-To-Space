import { z } from "zod";

export const MarsBenchExperimentIdSchema = z.enum([
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
]);
export type MarsBenchExperimentId = z.infer<typeof MarsBenchExperimentIdSchema>;

export const MARS_BENCH_EXPERIMENT_IDS: readonly MarsBenchExperimentId[] = [
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
] as const;

export const OvalSubsystemFlagsSchema = z
  .object({
    persistent_memory: z.boolean(),
    preference_learning: z.boolean(),
    learned_skills: z.boolean(),
    evaluated_skills: z.boolean(),
    adaptive_routing: z.boolean(),
    failure_learning: z.boolean(),
    context_engineering: z.boolean(),
  })
  .strict();
export type OvalSubsystemFlags = z.infer<typeof OvalSubsystemFlagsSchema>;

export interface MarsBenchExperimentConfig {
  id: MarsBenchExperimentId;
  label: string;
  description: string;
  agent_kind: "baseline" | "mars" | "competing";
  subsystems: OvalSubsystemFlags;
}

const ALL_OFF: OvalSubsystemFlags = {
  persistent_memory: false,
  preference_learning: false,
  learned_skills: false,
  evaluated_skills: false,
  adaptive_routing: false,
  failure_learning: false,
  context_engineering: false,
};

/**
 * Canonical controlled experiments A–I measuring the contribution of each major
 * OVAL subsystem under matched underlying models and execution budgets.
 */
export const MARS_BENCH_EXPERIMENTS: Readonly<
  Record<MarsBenchExperimentId, MarsBenchExperimentConfig>
> = Object.freeze({
  A: {
    id: "A",
    label: "Standard agent baseline",
    description:
      "Standard coding agent without MARS orchestration or OVAL learning.",
    agent_kind: "baseline",
    subsystems: { ...ALL_OFF },
  },
  B: {
    id: "B",
    label: "MARS without learning",
    description:
      "MARS runtime and verification harness with all learning subsystems disabled.",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF },
  },
  C: {
    id: "C",
    label: "MARS with persistent memory",
    description: "MARS with persistent cross-session memory retrieval enabled.",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF, persistent_memory: true },
  },
  D: {
    id: "D",
    label: "MARS with preference learning",
    description:
      "MARS with implicit developer preference inference and application enabled.",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF, preference_learning: true },
  },
  E: {
    id: "E",
    label: "MARS with learned skills",
    description:
      "MARS with learned procedural skills enabled (without held-out evaluation gate).",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF, learned_skills: true },
  },
  F: {
    id: "F",
    label: "MARS with evaluated skills",
    description:
      "MARS with statistically gated and promoted procedural skills enabled.",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF, learned_skills: true, evaluated_skills: true },
  },
  G: {
    id: "G",
    label: "MARS with adaptive routing",
    description:
      "MARS with performance-driven tool selection and model routing enabled.",
    agent_kind: "mars",
    subsystems: { ...ALL_OFF, adaptive_routing: true },
  },
  H: {
    id: "H",
    label: "Complete OVAL system",
    description:
      "Full MARS + OVAL system with memory, preferences, evaluated skills, failure learning, routing, and adaptive context.",
    agent_kind: "mars",
    subsystems: {
      persistent_memory: true,
      preference_learning: true,
      learned_skills: true,
      evaluated_skills: true,
      adaptive_routing: true,
      failure_learning: true,
      context_engineering: true,
    },
  },
  I: {
    id: "I",
    label: "Comparable competing agent",
    description:
      "External comparable coding agent evaluated under the same model, tasks, and budget.",
    agent_kind: "competing",
    subsystems: { ...ALL_OFF },
  },
});

/** Default paired comparisons isolating each OVAL subsystem's incremental effect. */
export const MARS_BENCH_DEFAULT_COMPARISONS: ReadonlyArray<{
  candidate: MarsBenchExperimentId;
  baseline: MarsBenchExperimentId;
  hypothesis: string;
}> = [
  {
    candidate: "B",
    baseline: "A",
    hypothesis: "MARS runtime over standard agent baseline",
  },
  {
    candidate: "C",
    baseline: "B",
    hypothesis: "Persistent memory contribution",
  },
  {
    candidate: "D",
    baseline: "B",
    hypothesis: "Preference learning contribution",
  },
  {
    candidate: "E",
    baseline: "B",
    hypothesis: "Unfiltered learned skills contribution",
  },
  {
    candidate: "F",
    baseline: "E",
    hypothesis: "Statistical skill evaluation gate contribution",
  },
  {
    candidate: "F",
    baseline: "B",
    hypothesis: "Evaluated skills over no-learning MARS",
  },
  {
    candidate: "G",
    baseline: "B",
    hypothesis: "Adaptive routing contribution",
  },
  {
    candidate: "H",
    baseline: "B",
    hypothesis: "Complete OVAL over no-learning MARS",
  },
  {
    candidate: "H",
    baseline: "A",
    hypothesis: "Complete OVAL over standard agent baseline",
  },
  {
    candidate: "H",
    baseline: "I",
    hypothesis: "Complete OVAL over competing agent",
  },
];
