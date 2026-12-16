import { withBlocks } from "@niwa-labs/niwa/harness/options";
import type { ScriptHarnessBlocks } from "@niwa-labs/niwa/script";
import { z } from "zod";

export const Lens = z.enum(["general", "behavior", "contracts", "security", "cross-feature", "duplication"]);
export type Lens = z.infer<typeof Lens>;

const SeatFields = z.object({
  harness: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});

export const Seat = withBlocks(SeatFields);
export type Seat = z.infer<typeof Seat> & ScriptHarnessBlocks;
export type SeatInput = z.input<typeof SeatFields> & ScriptHarnessBlocks;

/** Override a specialist seat when it needs an installation or model of its own. */
export const ReviewRoles = z.strictObject({
  reviewer: Seat,
  verifier: Seat,
  lenses: z.partialRecord(Lens, Seat).optional(),
});
export type ReviewRoles = {
  readonly reviewer: SeatInput;
  readonly verifier: SeatInput;
  readonly lenses?: Partial<Record<Lens, SeatInput>>;
};

/** Read by the workflow from the host and checked against its current harness capabilities. */
export const ReviewEnvironment = z.strictObject({
  roles: ReviewRoles,
  cwd: z.string().nullable(),
});
