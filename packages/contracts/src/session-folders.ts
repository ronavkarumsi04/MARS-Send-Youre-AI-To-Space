import { z } from "zod";

export const CURATED_FOLDER_ICONS = [
  "folder",
  "rocket",
  "bug",
  "sparkles",
  "code",
  "terminal",
  "database",
  "shield",
  "globe",
  "flask",
  "bolt",
  "layers",
  "book",
  "star",
  "flame",
  "compass",
] as const;

export const SessionMetadataIdSchema = z.string().trim().min(1).max(256);
export const SessionSkillIdsSchema = z
  .array(SessionMetadataIdSchema)
  .max(32)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "Duplicate skill selection",
  );
export const SessionFolderNameSchema = z.string().trim().min(1).max(100);
export const SessionFolderIconSchema = z.union([
  z.enum(CURATED_FOLDER_ICONS),
  z
    .string()
    .trim()
    .refine(
      (icon) =>
        [...icon].length <= 8 &&
        /^[\p{P}\p{S}\p{M}\u200d]+$/u.test(icon) &&
        /[\p{P}\p{S}]/u.test(icon) &&
        !/[<>&]/u.test(icon),
      "Expected a curated icon or a short glyph",
    ),
]);
export const SessionFolderOrderSchema = z.number().int().nonnegative();
export const CreateSessionFolderSchema = z
  .object({
    bot_id: SessionMetadataIdSchema,
    name: SessionFolderNameSchema,
    icon: SessionFolderIconSchema.optional(),
    sort_order: SessionFolderOrderSchema.optional(),
  })
  .strict();
export const UpdateSessionFolderSchema = CreateSessionFolderSchema.omit({
  bot_id: true,
}).partial();
export const SessionFolderSchema = CreateSessionFolderSchema.extend({
  folder_id: SessionMetadataIdSchema,
  icon: SessionFolderIconSchema,
  sort_order: SessionFolderOrderSchema,
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type SessionFolder = z.infer<typeof SessionFolderSchema>;
export type CreateSessionFolder = z.infer<typeof CreateSessionFolderSchema>;
export type UpdateSessionFolder = z.infer<typeof UpdateSessionFolderSchema>;
export const TaskSessionMetadataFields = {
  created_by_kind: z.enum(["user", "bot"]).optional(),
  created_by_bot_id: SessionMetadataIdSchema.optional(),
  folder_id: SessionMetadataIdSchema.nullable().optional(),
  requested_model_id: SessionMetadataIdSchema.optional(),
  requested_skill_ids: SessionSkillIdsSchema.optional(),
  title: z.string().trim().min(1).max(100).optional(),
  updated_at: z.string().datetime().optional(),
};
