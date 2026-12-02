import { z } from "zod";

export const Route = z.enum(["trivial", "standard", "hard"]);
export type Route = z.infer<typeof Route>;

export const TaskSpec = z.object({
  goal: z.string().min(1),
  context: z.string().default(""),
  requirements: z.array(z.string()).default([]),
  non_goals: z.array(z.string()).default([]),
  acceptance: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  route: Route.default("standard"),
  route_reason: z.string().default(""),
  clarifications: z.array(z.object({ q: z.string(), a: z.string() })).default([]),
});
export type TaskSpec = z.infer<typeof TaskSpec>;

export const Step = z.object({
  id: z.string(),
  title: z.string(),
  files: z
    .object({
      create: z.array(z.string()).default([]),
      modify: z.array(z.string()).default([]),
      read: z.array(z.string()).default([]),
    })
    .default({ create: [], modify: [], read: [] }),
  instructions: z.string(),
  guidance: z.string().default(""),
  constraints: z.array(z.string()).default([]),
  acceptance: z.array(z.string()).default([]),
  verify: z.array(z.string()).default([]),
  depends_on: z.array(z.string()).default([]),
  difficulty: z.enum(["low", "medium", "high"]).default("low"),
  notes: z.array(z.string()).default([]),
});
export type Step = z.infer<typeof Step>;

export const Plan = z.object({
  summary: z.string(),
  steps: z.array(Step).min(1),
  final_verify: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
});
export type Plan = z.infer<typeof Plan>;

/** Planner may ask for more files before committing to a plan (max one round). */
export const PlannerReply = z.union([
  z.object({ need_files: z.array(z.string()).min(1) }),
  Plan,
]);

export const CheckReply = z.object({
  questions: z.array(z.object({ step: z.string(), question: z.string() })).default([]),
});
export const CheckAnswers = z.object({
  answers: z.array(z.object({ step: z.string(), answer: z.string() })).default([]),
});

export const ReviewReply = z.object({
  verdict: z.enum(["approve", "changes"]),
  summary: z.string().default(""),
  fixes: z.array(Step).default([]),
});
export type ReviewReply = z.infer<typeof ReviewReply>;
