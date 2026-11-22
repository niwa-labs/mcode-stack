import { z } from "zod";

export const Lens = z.enum(["general", "behavior", "contracts", "security", "cross-feature", "duplication"]);
export type Lens = z.infer<typeof Lens>;

const Seat = z.strictObject({
  harness: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});
export type Seat = z.infer<typeof Seat>;

/** Override a specialist seat when it needs an installation or model of its own. */
export const ReviewRoles = z.strictObject({
  reviewer: Seat,
  verifier: Seat,
  lenses: z.partialRecord(Lens, Seat).optional(),
});
export type ReviewRoles = z.input<typeof ReviewRoles>;

/** Read by the workflow from the host and checked against its current harness capabilities. */
export const ReviewEnvironment = z.strictObject({
  roles: ReviewRoles,
  cwd: z.string().nullable(),
});
