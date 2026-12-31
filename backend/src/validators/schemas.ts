import { z } from 'zod';

/** Slug: lowercase letters, numbers, hyphens only */
const slugSchema = z
  .string()
  .min(1, 'Slug is required')
  .max(100)
  .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens only');

/** Optional hex color (#xxx or #xxxxxx) */
const hexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/, 'Color must be a hex code (e.g. #f00 or #ff0000)')
  .optional()
  .nullable();

export const createTagSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  slug: slugSchema,
  description: z.string().max(500).optional().nullable(),
  color: hexColorSchema,
});

export type CreateTagInput = z.infer<typeof createTagSchema>;

export const updateTagSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).optional(),
  slug: slugSchema.optional(),
  description: z.string().max(500).optional().nullable(),
  color: hexColorSchema,
});

export type UpdateTagInput = z.infer<typeof updateTagSchema>;

export const bookmarkMediaInputSchema = z.object({
  kind: z.enum(['photo', 'gif', 'video']),
  remoteUrl: z.string().url().nullable().optional(),
  posterUrl: z.string().url().nullable().optional(),
});

export const bookmarkMediaListSchema = z.array(bookmarkMediaInputSchema).max(20);

export const bookmarkReferenceInputSchema = z.object({
  kind: z.enum(['quote', 'link']),
  url: z.string().url(),
});

export const bookmarkReferenceListSchema = z.array(bookmarkReferenceInputSchema).max(8);

export const bookmarkMediaReadingSchema = z.object({
  text: z.string().trim().min(1, 'Reading text is required').max(50_000, 'Reading text is too long'),
});

export const longTextFetchSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export type BookmarkMediaInput = z.infer<typeof bookmarkMediaInputSchema>;
export type BookmarkMediaReadingInput = z.infer<typeof bookmarkMediaReadingSchema>;
