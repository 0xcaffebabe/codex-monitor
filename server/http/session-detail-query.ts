import { z } from 'zod';
import { turnIdSchema } from '../turn-waits/protocol.js';

export const sessionDetailQuery = z.strictObject({
  before: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  turnId: turnIdSchema.optional(),
});
