import { z } from "zod";

export const ErrorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

export const IdParams = z.object({ id: z.uuid() });

export const Pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const PageMeta = z.object({ page: z.number(), pageSize: z.number(), total: z.number() });

export const bearer = [{ bearerAuth: [] }];
